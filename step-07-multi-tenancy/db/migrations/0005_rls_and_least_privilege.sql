-- Migration 0005: Force Row-Level Security (RLS) on every business table and
-- close RLS gaps (book lessons 19.8, 19.9, 19.10).

-- 1. Enable and FORCE RLS on every business and staging table.
--    Because current_setting('app.tenant_id', true) returns NULL when unset,
--    every query fails closed (0 rows visible, 0 rows writable) outside forTenant().
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;

ALTER TABLE staging.sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_1nf FORCE ROW LEVEL SECURITY;

ALTER TABLE staging.order_items_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_items_2nf FORCE ROW LEVEL SECURITY;

-- 2. Create tenant isolation policies (idempotent drop + create) with BOTH
--    USING (reads/updates/deletes) and WITH CHECK (inserts/updates).
DO $$
DECLARE
  tbl RECORD;
BEGIN
  FOR tbl IN
    SELECT * FROM (VALUES
      ('public', 'customers'),
      ('public', 'categories'),
      ('public', 'products'),
      ('public', 'orders'),
      ('public', 'order_items'),
      ('staging', 'flat_sales'),
      ('staging', 'sales_1nf'),
      ('staging', 'order_items_2nf')
    ) AS t(schema_name, table_name)
  LOOP
    EXECUTE format(
      'DROP POLICY IF EXISTS tenant_isolation ON %I.%I',
      tbl.schema_name,
      tbl.table_name
    );
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I.%I
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tbl.schema_name,
      tbl.table_name
    );
  END LOOP;
END $$;

-- 3. Close lesson 19.10 gaps:
--    - Revoke TRUNCATE (RLS does not apply to TRUNCATE).
--    - Revoke schema CREATE from PUBLIC so non-owner roles cannot create objects.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC;
