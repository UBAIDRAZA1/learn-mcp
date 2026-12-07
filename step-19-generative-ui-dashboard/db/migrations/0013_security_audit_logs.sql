-- Migration 0013: Tenant-isolated security audit log & optional non-instructing order note column with forced RLS.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS order_note TEXT;

CREATE TABLE IF NOT EXISTS public.audit_logs (
  org_id TEXT NOT NULL,
  audit_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (
    outcome IN ('allowed', 'confirmation_required', 'confirmed', 'denied', 'error')
  ),
  detail_summary TEXT NOT NULL DEFAULT '',
  request_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created
  ON public.audit_logs (org_id, created_at DESC);

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.audit_logs;
CREATE POLICY tenant_isolation ON public.audit_logs
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON public.audit_logs FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT ON public.audit_logs TO stockroom_app;
    REVOKE TRUNCATE ON public.audit_logs FROM stockroom_app;
  END IF;
END $$;
