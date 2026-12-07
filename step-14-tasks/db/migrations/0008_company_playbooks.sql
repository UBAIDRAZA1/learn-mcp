-- Migration 0008: Per-company playbooks for Skills over MCP with forced RLS.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_targets TEXT NOT NULL DEFAULT 'Grow recurring B2B orders while protecting gross margin.',
  product_terms TEXT NOT NULL DEFAULT 'Sell active catalog SKUs only and preserve unit_price at time of sale.',
  sign_off_steps TEXT NOT NULL DEFAULT '1. Manager approval required above standard discount cap. 2. Confirm customer city before dispatch.',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_playbooks;
CREATE POLICY tenant_isolation ON public.company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON public.company_playbooks FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_playbooks TO stockroom_app;
    REVOKE TRUNCATE ON public.company_playbooks FROM stockroom_app;
  END IF;
END $$;
