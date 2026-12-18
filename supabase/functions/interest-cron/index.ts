import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Interest cron — mirrors src/services/interestService.ts exactly:
// - Daily interest = closing balance × rate ÷ 365, interest-days up to
//   YESTERDAY only (slice credits yesterday's interest today).
// - Month entry = sum CREDITED in that month (credit-date attribution),
//   credited-so-far dated today for the current month; locks at final
//   total dated month-end on the 1st of the next month.
// - ONE interest entry per month: a manual interest entry makes the auto
//   system back off and remove its own entry for that month.
// - Months in interest_optouts (user deleted the auto entry) are never
//   recreated.
// - Full recompute from 2026-08-01 so missing days backfill.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Statement-verified rates (slice, 1 Oct–18 Dec 2026). Merged over DB rows
// so a stale DB cannot undershoot.
const DEFAULT_RATES = [
  { annual_rate_percent: 5.25, effective_from_date: '2026-08-01' },
  { annual_rate_percent: 5.50, effective_from_date: '2026-10-07' },
  { annual_rate_percent: 6.00, effective_from_date: '2026-12-04' },
];

function roundToTwo(num: number): number {
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function getKolkataDateString(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function shiftDay(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function getDateRange(startDate: string, endDate: string): string[] {
  if (startDate > endDate) return [];
  const dates: string[] = [];
  let curr = startDate;
  while (curr <= endDate) {
    dates.push(curr);
    curr = shiftDay(curr, 1);
  }
  return dates;
}

function getLastDayOfMonth(yearMonth: string): string {
  const [year, month] = yearMonth.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
}

function getInterestDescription(yearMonth: string): string {
  const [year, month] = yearMonth.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, 1));
  const monthName = date.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  return `${monthName} savings interest`;
}

function isInterestIncomeEntry(inc: any): boolean {
  if (inc.is_auto_interest) return true;
  const text = `${inc.notes || ''} ${inc.description || ''}`.toLowerCase();
  if (/adjustment/.test(text)) return false;
  if ((inc.category || '').trim().toLowerCase() === 'interest') return true;
  return /savings interest|bank interest/.test(text);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  const startTime = new Date();
  let trigger = 'cron';
  try {
    if (req.headers.get('content-type')?.includes('application/json')) {
      const body = await req.json().catch(() => ({}));
      if (body.trigger) trigger = body.trigger;
    }
  } catch { /* default to cron */ }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || 'https://vobkfalffhihixfmaezo.supabase.co';
  const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const supabase = createClient(supabaseUrl, supabaseKey);

  try {
    const todayKolkata = getKolkataDateString();
    const yesterdayKolkata = shiftDay(todayKolkata, -1);
    const startDate = '2026-08-01';
    const currentMonth = todayKolkata.slice(0, 7);

    // Rates: DB rows merged over verified defaults
    const { data: dbRates } = await supabase
      .from('interest_rates')
      .select('*')
      .order('effective_from_date', { ascending: false });
    const byDate = new Map<string, any>();
    for (const r of DEFAULT_RATES) byDate.set(r.effective_from_date, r);
    for (const r of dbRates || []) {
      if (!byDate.has(r.effective_from_date)) byDate.set(r.effective_from_date, r);
    }
    const oct8 = byDate.get('2026-10-08');
    if (oct8 && Number(oct8.annual_rate_percent) === 5.5) byDate.delete('2026-10-08');
    const rates = Array.from(byDate.values()).sort((a, b) =>
      b.effective_from_date.localeCompare(a.effective_from_date)
    );
    const rateFor = (d: string) =>
      Number((rates.find(r => r.effective_from_date <= d) || rates[rates.length - 1]).annual_rate_percent);

    const { data: users, error: usersError } = await supabase.from('profiles').select('id');
    if (usersError || !users) throw new Error(`Failed to fetch users: ${usersError?.message}`);

    let totalDaysProcessed = 0;

    for (const user of users) {
      const userId = user.id;

      const [incomesRes, expensesRes, bankDataRes, optOutsRes] = await Promise.all([
        supabase.from('user_income').select('*').eq('user_id', userId),
        supabase.from('user_expenses').select('*').eq('user_id', userId),
        supabase.from('user_bank_accounts').select('id').eq('user_id', userId)
          .order('is_primary', { ascending: false }).limit(1),
        supabase.from('interest_optouts').select('month').eq('user_id', userId),
      ]);
      const allIncomes = incomesRes.data || [];
      const allExpenses = expensesRes.data || [];
      const primaryBankId = bankDataRes.data?.[0]?.id || null;
      const optOutMonths = new Set((optOutsRes.data || []).map((r: any) => r.month));
      const onPrimary = (row: any) =>
        !primaryBankId || !row.bank_account_id || row.bank_account_id === primaryBankId;

      const baseIncomes = allIncomes.filter(
        (inc: any) => onPrimary(inc) && !(isInterestIncomeEntry(inc) && inc.date >= startDate)
      );
      const baseExpenses = allExpenses.filter(onPrimary);

      const dates = getDateRange(startDate, yesterdayKolkata);
      const dayRecords: any[] = [];
      let creditedSoFar = 0;
      for (const d of dates) {
        const totalIncome = baseIncomes
          .filter((inc: any) => inc.date <= d)
          .reduce((sum: number, inc: any) => sum + Number(inc.amount), 0);
        const totalExpense = baseExpenses
          .filter((exp: any) => exp.date <= d)
          .reduce((sum: number, exp: any) => sum + Number(exp.amount), 0);
        const closingBalance = roundToTwo(totalIncome - totalExpense + creditedSoFar);
        const ratePercent = rateFor(d);
        const interestAmount = closingBalance > 0 && ratePercent > 0
          ? roundToTwo((closingBalance * (ratePercent / 100)) / 365)
          : 0;
        dayRecords.push({
          user_id: userId,
          interest_date: d,
          closing_balance: closingBalance,
          annual_rate_percent: ratePercent,
          interest_amount: interestAmount,
          account: 'Slice',
          updated_at: new Date().toISOString(),
        });
        creditedSoFar = roundToTwo(creditedSoFar + interestAmount);
      }

      if (dayRecords.length > 0) {
        const { error } = await supabase
          .from('interest_days')
          .upsert(dayRecords, { onConflict: 'user_id,interest_date,account' });
        if (error) throw new Error(`Failed to persist interest_days: ${error.message}`);
        totalDaysProcessed += dayRecords.length;
      }

      // Month totals by credit date, credited-so-far only
      const monthlySums: Record<string, number> = {};
      for (const r of dayRecords) {
        const creditDate = shiftDay(r.interest_date, 1);
        if (creditDate > todayKolkata) continue;
        const m = creditDate.slice(0, 7);
        monthlySums[m] = roundToTwo((monthlySums[m] || 0) + r.interest_amount);
      }

      const months: string[] = [];
      for (let m = startDate.slice(0, 7); m <= currentMonth;) {
        months.push(m);
        const [y, mo] = m.split('-').map(Number);
        m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
      }

      for (const month of months) {
        const recomputedSum = monthlySums[month] ?? 0;
        const isLocked = month < currentMonth;
        const lastDay = getLastDayOfMonth(month);
        const autoEntries = allIncomes.filter(
          (inc: any) => inc.is_auto_interest && inc.date.startsWith(month)
        );
        const existingEntry = autoEntries[0];
        const manualEntry = allIncomes.find(
          (inc: any) => !inc.is_auto_interest && isInterestIncomeEntry(inc) && inc.date.startsWith(month)
        );

        if (manualEntry) {
          if (autoEntries.length > 0) {
            await supabase.from('user_income').delete().in('id', autoEntries.map((e: any) => e.id));
          }
          continue;
        }
        if (optOutMonths.has(month)) continue;

        if (existingEntry) {
          if (existingEntry.is_manually_edited) continue;
          const wasEstimated = existingEntry.auto_interest_status !== 'locked';
          if (isLocked && !wasEstimated) continue; // locked: correction card only, in-app
          const targetDate = isLocked ? lastDay : todayKolkata;
          const targetStatus = isLocked ? 'locked' : 'estimated';
          if (
            Number(existingEntry.amount) !== recomputedSum ||
            existingEntry.date !== targetDate ||
            existingEntry.auto_interest_status !== targetStatus
          ) {
            await supabase.from('user_income').update({
              amount: recomputedSum,
              date: targetDate,
              auto_interest_status: targetStatus,
              bank_account_id: primaryBankId || existingEntry.bank_account_id,
              updated_at: new Date().toISOString(),
            }).eq('id', existingEntry.id);
          }
          if (autoEntries.length > 1) {
            await supabase.from('user_income').delete().in('id', autoEntries.slice(1).map((e: any) => e.id));
          }
        } else {
          if (recomputedSum <= 0 && month !== currentMonth) continue;
          await supabase.from('user_income').insert({
            user_id: userId,
            source: 'Slice',
            category: 'Interest',
            notes: getInterestDescription(month),
            amount: recomputedSum,
            date: isLocked ? lastDay : todayKolkata,
            payment_method: 'UPI',
            is_auto_interest: true,
            auto_interest_status: isLocked ? 'locked' : 'estimated',
            wallet_target: 'saving',
            bank_account_id: primaryBankId,
          });
        }
      }
    }

    await supabase.from('interest_job_runs').insert({
      run_at: startTime.toISOString(),
      trigger,
      days_processed: totalDaysProcessed,
      status: 'ok',
      error_message: null,
    });

    return new Response(
      JSON.stringify({
        success: true,
        trigger,
        yesterdayProcessed: yesterdayKolkata,
        daysProcessed: totalDaysProcessed,
        timestamp: new Date().toISOString(),
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    console.error('Interest cron job failed:', err);
    try {
      await supabase.from('interest_job_runs').insert({
        run_at: startTime.toISOString(),
        trigger,
        days_processed: 0,
        status: 'failed',
        error_message: err?.message || String(err),
      });
    } catch { /* ignore */ }
    return new Response(
      JSON.stringify({ success: false, error: err?.message || String(err), timestamp: new Date().toISOString() }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
