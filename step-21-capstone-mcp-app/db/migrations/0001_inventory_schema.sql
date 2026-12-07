-- Step 21 Capstone: Stockroom Inventory 3NF Schema + pgvector + Forced Row-Level Security
-- Every business table carries org_id and enforces org_id = current_setting('app.tenant_id', true).

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.inv_company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL CHECK (currency IN ('USD', 'PKR', 'EUR', 'GBP')) DEFAULT 'USD',
  auto_approve_po_under integer NOT NULL CHECK (auto_approve_po_under >= 0) DEFAULT 500,
  default_lead_days integer NOT NULL CHECK (default_lead_days BETWEEN 1 AND 90) DEFAULT 7,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.inv_company_playbooks (
  org_id text PRIMARY KEY,
  reorder_rules text NOT NULL,
  receiving_rules text NOT NULL,
  approver_notes text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.inv_suppliers (
  org_id text NOT NULL,
  supplier_id text NOT NULL,
  name text NOT NULL,
  city text NOT NULL,
  lead_time_days integer NOT NULL CHECK (lead_time_days BETWEEN 1 AND 90) DEFAULT 5,
  payment_terms text NOT NULL DEFAULT 'Net 30',
  supplier_note text,
  PRIMARY KEY (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.inv_products (
  org_id text NOT NULL,
  product_id text NOT NULL,
  sku text NOT NULL,
  name text NOT NULL,
  category text NOT NULL,
  supplier_id text NOT NULL,
  unit_cost numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  on_hand integer NOT NULL CHECK (on_hand >= 0) DEFAULT 0,
  reorder_point integer NOT NULL CHECK (reorder_point >= 0) DEFAULT 10,
  reorder_qty integer NOT NULL CHECK (reorder_qty >= 1) DEFAULT 25,
  active boolean NOT NULL DEFAULT true,
  description text NOT NULL DEFAULT '',
  embedding vector(1024),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id)
    REFERENCES public.inv_suppliers (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.inv_purchase_orders (
  org_id text NOT NULL,
  po_id text NOT NULL,
  supplier_id text NOT NULL,
  po_date date NOT NULL,
  status text NOT NULL CHECK (
    status IN ('pending_approval', 'approved', 'ordered', 'received', 'cancelled', 'refused')
  ),
  workflow_run_id text,
  created_by_user_id text NOT NULL,
  approved_by_user_id text,
  po_note text,
  total_cost numeric(12, 2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id)
    REFERENCES public.inv_suppliers (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.inv_po_items (
  org_id text NOT NULL,
  po_id text NOT NULL,
  line_number integer NOT NULL CHECK (line_number >= 1),
  product_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_cost numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_number),
  FOREIGN KEY (org_id, po_id)
    REFERENCES public.inv_purchase_orders (org_id, po_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.inv_products (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS public.inv_stock_movements (
  org_id text NOT NULL,
  movement_id text NOT NULL,
  product_id text NOT NULL,
  movement_type text NOT NULL CHECK (movement_type IN ('receipt', 'sale_issue', 'adjustment')),
  quantity_delta integer NOT NULL CHECK (quantity_delta <> 0),
  reference_id text,
  note text,
  recorded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.inv_products (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS public.inv_policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL,
  title text NOT NULL,
  source_text text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.inv_policy_passages (
  org_id text NOT NULL,
  passage_id text NOT NULL,
  document_id text NOT NULL,
  line_number integer NOT NULL CHECK (line_number >= 1),
  content text NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, passage_id),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.inv_policy_documents (org_id, document_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.inv_audit_logs (
  org_id text NOT NULL,
  audit_id text NOT NULL,
  user_id text NOT NULL,
  role text NOT NULL,
  tool_name text NOT NULL,
  action text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('allowed', 'confirmation_required', 'confirmed', 'denied', 'error')),
  detail_summary text NOT NULL,
  request_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS inv_policy_passages_hnsw_idx
  ON public.inv_policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS inv_products_hnsw_idx
  ON public.inv_products USING hnsw (embedding vector_cosine_ops)
  WHERE embedding IS NOT NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'inv_company_settings',
    'inv_company_playbooks',
    'inv_suppliers',
    'inv_products',
    'inv_purchase_orders',
    'inv_po_items',
    'inv_stock_movements',
    'inv_policy_documents',
    'inv_policy_passages',
    'inv_audit_logs'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t || '_tenant_isolation',
      t
    );
    EXECUTE format('REVOKE TRUNCATE ON public.%I FROM PUBLIC', t);
  END LOOP;
END $$;
