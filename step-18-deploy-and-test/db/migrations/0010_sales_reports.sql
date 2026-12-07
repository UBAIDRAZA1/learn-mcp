-- Migration 0010: Durable sales report runs for Cloudflare Workflows with forced RLS.

CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  report_year INTEGER NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN (
      'queued',
      'reading_orders',
      'computing_summaries',
      'waiting_approval',
      'published',
      'refused',
      'failed'
    )
  ),
  current_step TEXT NOT NULL DEFAULT 'queued',
  orders_scanned INTEGER NOT NULL DEFAULT 0 CHECK (orders_scanned >= 0),
  total_revenue DOUBLE PRECISION NOT NULL DEFAULT 0,
  total_units INTEGER NOT NULL DEFAULT 0,
  summary_json JSONB,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  refused_reason TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id)
);

CREATE INDEX IF NOT EXISTS idx_sales_reports_org_user_created
  ON public.sales_reports (org_id, user_id, created_at DESC);

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.sales_reports;
CREATE POLICY tenant_isolation ON public.sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON public.sales_reports FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.sales_reports TO stockroom_app;
    REVOKE TRUNCATE ON public.sales_reports FROM stockroom_app;
  END IF;
END $$;
