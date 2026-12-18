/**
 * React Hook for Auto Monthly Interest System
 */

import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '@/components/AuthProvider';
import {
  InterestService,
  ReconciliationReport,
  PendingCorrection,
  JobRunInfo,
} from '@/services/interestService';
import { InterestRate, InterestDayRecord, getKolkataDateString } from '@/utils/interestEngine';
import { toast } from 'sonner';

export const useInterest = () => {
  const { user, loading: authLoading } = useAuth();
  const [rates, setRates] = useState<InterestRate[]>([]);
  const [lastJobRun, setLastJobRun] = useState<JobRunInfo | null>(null);
  const [reconciliationReport, setReconciliationReport] = useState<ReconciliationReport | null>(null);
  const [pendingCorrections, setPendingCorrections] = useState<PendingCorrection[]>([]);
  const [verifiedMonths, setVerifiedMonths] = useState<string[]>([]);
  const [optOutMonths, setOptOutMonths] = useState<string[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [isRecalculating, setIsRecalculating] = useState<boolean>(false);

  const refreshData = useCallback(async () => {
    try {
      const [fetchedRates, runInfo] = await Promise.all([
        InterestService.getInterestRates('Slice'),
        InterestService.getLastJobRun(),
      ]);

      setRates(fetchedRates);
      setLastJobRun(runInfo);
      setReconciliationReport(InterestService.getReconciliationReport());
      setVerifiedMonths(InterestService.getVerifiedMonths());
      setOptOutMonths(await InterestService.getOptOutMonths(user?.id));
    } catch (e) {
      console.warn('Error refreshing interest data:', e);
    } finally {
      setLoading(false);
    }
  }, [user?.id]);

  // Run on mount or user change: check first-run migration & catch-up
  useEffect(() => {
    const initialize = async () => {
      // Do not attempt user-scoped first-run or catch-up while auth is still loading
      if (authLoading) return;

      if (!user) {
        setLoading(false);
        return;
      }

      setLoading(true);

      // Clean up false-positive legacy skipped reconciliation reports from localStorage (zero wallets)
      try {
        const cachedRecon = InterestService.getReconciliationReport();
        if (
          cachedRecon &&
          cachedRecon.status === 'skipped' &&
          cachedRecon.currentBalances &&
          cachedRecon.currentBalances.savingMain === 0 &&
          cachedRecon.currentBalances.needs === 0 &&
          cachedRecon.currentBalances.wants === 0
        ) {
          localStorage.removeItem('interest_reconciliation_report');
        }

        const cachedRunsRaw = localStorage.getItem('interest_job_runs_cache');
        if (cachedRunsRaw) {
          const list = JSON.parse(cachedRunsRaw);
          const filtered = list.filter((r: any) => r.status === 'ok');
          localStorage.setItem('interest_job_runs_cache', JSON.stringify(filtered));
        }
      } catch (e) {
        // ignore
      }

      const hasRunFirstRun = localStorage.getItem('interest_first_run_completed');
      if (!hasRunFirstRun) {
        try {
          const result = await InterestService.runFirstRunMigration(user.id);
          setReconciliationReport(result.reconciliationReport);
          if (result.warnings && result.warnings.length > 0) {
            console.warn('First run migration warnings:', result.warnings);
          }
          console.log('Interest first run migration completed:', result);
        } catch (e: any) {
          console.error('First run migration error:', e);
        }
      } else {
        // App-open catch up (Spec §4 Backup 1)
        try {
          await InterestService.checkAndRunCatchUp(user.id);
        } catch (e: any) {
          console.error('Catch-up check error:', e);
        }
      }

      await refreshData();

      // AUTO-HEAL IN BACKGROUND: If last job is overdue or failed, recalculate automatically
      try {
        const runInfo = await InterestService.getLastJobRun();
        if (runInfo.isOverdue || runInfo.status === 'failed') {
          console.log('Auto-healing interest calculations in background...');
          await InterestService.recalculateInterest('app-open', user.id);
          await refreshData();
        }
      } catch (e) {
        console.warn('Background auto-heal attempt note:', e);
      }
    };

    initialize();
  }, [user, authLoading, refreshData]);

  // Periodic and tab visibility background auto-catchup
  useEffect(() => {
    if (!user || authLoading) return;

    const runBackgroundCatchUp = async () => {
      try {
        const updated = await InterestService.checkAndRunCatchUp(user.id);
        if (updated) {
          await refreshData();
        }
      } catch (e) {
        // silent background check
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        runBackgroundCatchUp();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    // Hourly background interval
    const interval = setInterval(runBackgroundCatchUp, 60 * 60 * 1000);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      clearInterval(interval);
    };
  }, [user, authLoading, refreshData]);

  const recalculateNow = async (fromDate?: string) => {
    setIsRecalculating(true);
    try {
      const result = await InterestService.recalculateInterest('manual', user?.id, fromDate);
      setPendingCorrections(result.pendingCorrections);
      await refreshData();
      toast.success(`Recalculated interest for ${result.daysProcessed} days`);
      return result;
    } catch (e: any) {
      console.error('Recalculation error:', e);
      toast.error('Failed to recalculate interest');
      throw e;
    } finally {
      setIsRecalculating(false);
    }
  };

  const addNewRate = async (percent: number, effectiveDate: string) => {
    try {
      await InterestService.addInterestRate(percent, effectiveDate, 'Slice');
      await refreshData();
      toast.success(`Rate ${percent}% effective from ${effectiveDate} added`);
      return true;
    } catch (e) {
      toast.error('Failed to add interest rate');
      return false;
    }
  };

  const handleApplyCorrection = async (correction: PendingCorrection) => {
    await InterestService.applyCorrection(correction, user?.id);
    setPendingCorrections(prev => prev.filter(c => c.month !== correction.month));
    await refreshData();
  };

  const handleDismissCorrection = async (month: string) => {
    await InterestService.dismissCorrection(month, user?.id);
    setPendingCorrections(prev => prev.filter(c => c.month !== month));
    toast.info('Correction dismissed');
  };

  const handleVerifyMonth = async (month: string, computed: number, verified: number) => {
    const res = await InterestService.verifyMonth(month, computed, verified, user?.id);
    setVerifiedMonths(prev => [...prev, month]);
    if (res.needsAdjustment) {
      toast.warning(
        `Interest adjustment entry created for ₹${res.adjustmentAmount.toFixed(2)}. Rate may have changed — check Interest rate settings.`
      );
    } else {
      toast.success(`${month} interest verified successfully`);
    }
    await refreshData();
    return res;
  };

  const resumeOptOut = async (month: string) => {
    await InterestService.resumeAutoInterest(month, user?.id);
    setOptOutMonths(prev => prev.filter(m => m !== month));
    toast.success(`Auto interest resumed for ${month}`);
    await refreshData();
  };

  const getDailyBreakdown = async (yearMonth: string): Promise<InterestDayRecord[]> => {
    return InterestService.getDailyBreakdown(yearMonth, user?.id);
  };

  return {
    rates,
    lastJobRun,
    reconciliationReport,
    pendingCorrections,
    verifiedMonths,
    loading,
    isRecalculating,
    recalculateNow,
    addNewRate,
    applyCorrection: handleApplyCorrection,
    dismissCorrection: handleDismissCorrection,
    verifyMonth: handleVerifyMonth,
    getDailyBreakdown,
    optOutMonths,
    resumeOptOut,
    refreshData,
  };
};
