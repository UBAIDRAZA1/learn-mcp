-- Migration 0009: Bulk order imports and per-row idempotency tracking with forced RLS.

CREATE TABLE IF NOT EXISTS public.imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')
  ),
  total_rows INTEGER NOT NULL CHECK (total_rows > 0),
  rows_done INTEGER NOT NULL DEFAULT 0 CHECK (rows_done >= 0),
  rows_failed INTEGER NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  refused_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.import_row_results (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  order_id TEXT,
  error_reason TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_imports_org_user_created
  ON public.imports (org_id, user_id, created_at DESC);

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.import_row_results;
CREATE POLICY tenant_isolation ON public.import_row_results
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON public.imports, public.import_row_results FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.imports,
      public.import_row_results
    TO stockroom_app;
    REVOKE TRUNCATE ON public.imports, public.import_row_results FROM stockroom_app;
  END IF;
END $$;
