-- Migration: 20261218000000_interest_system_fix.sql
-- Interest system fix (18 Dec 2026), verified against slice statement
-- 1 Oct–18 Dec 2026: Oct ₹47.43, Nov ₹46.29, Dec 1–18 ₹22.43.
-- Safe to run more than once.

-- 1. Tombstones: deleting an auto interest entry must stick.
CREATE TABLE IF NOT EXISTS public.interest_optouts (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID NOT NULL,
  month TEXT NOT NULL, -- 'YYYY-MM'
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  CONSTRAINT unique_user_month_optout UNIQUE (user_id, month)
);

ALTER TABLE public.interest_optouts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can manage own interest optouts" ON public.interest_optouts;
CREATE POLICY "Users can manage own interest optouts"
ON public.interest_optouts
FOR ALL
TO authenticated
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);

-- 2. Correct the rate history (statement-proven):
--    5.25% to interest-day 6 Oct 2026, 5.50% from 7 Oct (seeded as 8 Oct),
--    6.00% from interest-day 4 Dec 2026 (100% RBI repo rate).
DELETE FROM public.interest_rates
WHERE account = 'Slice' AND annual_rate_percent = 5.50 AND effective_from_date = '2026-10-08';

INSERT INTO public.interest_rates (annual_rate_percent, effective_from_date, account)
SELECT 5.50, '2026-10-07', 'Slice'
WHERE NOT EXISTS (
  SELECT 1 FROM public.interest_rates
  WHERE account = 'Slice' AND effective_from_date = '2026-10-07'
);

INSERT INTO public.interest_rates (annual_rate_percent, effective_from_date, account)
SELECT 6.00, '2026-12-04', 'Slice'
WHERE NOT EXISTS (
  SELECT 1 FROM public.interest_rates
  WHERE account = 'Slice' AND effective_from_date = '2026-12-04'
);
