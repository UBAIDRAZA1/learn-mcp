-- Migration 0011: Extend public.sales_reports for MCP Tasks progress, cancellation, and multi-year input_required confirmations.

ALTER TABLE public.sales_reports
  ADD COLUMN IF NOT EXISTS date_from DATE,
  ADD COLUMN IF NOT EXISTS date_to DATE,
  ADD COLUMN IF NOT EXISTS months_requested INTEGER NOT NULL DEFAULT 12 CHECK (months_requested BETWEEN 1 AND 120),
  ADD COLUMN IF NOT EXISTS progress_percent INTEGER NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS progress_message TEXT NOT NULL DEFAULT 'Queued',
  ADD COLUMN IF NOT EXISTS ttl_ms BIGINT DEFAULT 604800000,
  ADD COLUMN IF NOT EXISTS poll_interval_ms INTEGER NOT NULL DEFAULT 2000 CHECK (poll_interval_ms >= 250),
  ADD COLUMN IF NOT EXISTS confirmation_request_json JSONB,
  ADD COLUMN IF NOT EXISTS confirmed_by TEXT,
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

UPDATE public.sales_reports
SET date_from = coalesce(date_from, make_date(report_year, 1, 1)),
    date_to = coalesce(date_to, make_date(report_year, 12, 31)),
    progress_percent = CASE
      WHEN status IN ('published', 'refused', 'failed') THEN 100
      WHEN status = 'waiting_approval' THEN 80
      WHEN status = 'reading_orders' THEN 25
      ELSE progress_percent
    END
WHERE date_from IS NULL OR date_to IS NULL;

DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  SELECT c.conname INTO constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'public'
    AND t.relname = 'sales_reports'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%waiting_approval%';

  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.sales_reports DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE public.sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (
    status IN (
      'queued',
      'input_required',
      'reading_orders',
      'computing_summaries',
      'waiting_approval',
      'published',
      'refused',
      'cancelled',
      'failed'
    )
  );

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.sales_reports TO stockroom_app;
    REVOKE TRUNCATE ON public.sales_reports FROM stockroom_app;
  END IF;
END $$;
