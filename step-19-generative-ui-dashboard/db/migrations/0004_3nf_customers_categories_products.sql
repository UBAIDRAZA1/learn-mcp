-- Migration 0004: Third Normal Form (3NF).
-- Rule: No non-key column may depend on another non-key column (no transitive
-- dependencies). Each fact lives once, in the table whose key identifies it.
-- Columns breaking 3NF:
--   On public.orders: customer_name, customer_email, customer_city depend on customer_id.
--   On staging.order_items_2nf: product_name, catalog_price, category_code depend on
--   product_sku; category_name and category_description depend on category_code.
--
-- Deliberate copy on purpose:
--   public.order_items.unit_price stays on each order line because it records the
--   historical price at the time of sale, independent of later catalog price updates
--   on public.products.unit_price.

CREATE TABLE IF NOT EXISTS public.customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
);

-- Deduplicate customers by picking their most recent order's city/name/email
-- so conflicting spreadsheet cities (e.g. Amina Tariq: Lahore vs Karachi)
-- resolve to one canonical customer row.
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_id)
  org_id,
  customer_id,
  customer_name,
  customer_email,
  customer_city
FROM public.orders
ORDER BY org_id, customer_id, order_date DESC, order_id DESC
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO public.categories (org_id, category_id, name, description)
SELECT DISTINCT ON (org_id, category_code)
  org_id,
  category_code,
  category_name,
  category_description
FROM staging.order_items_2nf
ORDER BY org_id, category_code, order_id DESC
ON CONFLICT (org_id, category_id) DO NOTHING;

-- Current catalog price comes from the most recent order line for each SKU.
INSERT INTO public.products (org_id, product_id, category_id, sku, name, unit_price)
SELECT DISTINCT ON (i.org_id, i.product_sku)
  i.org_id,
  i.product_sku,
  i.category_code,
  i.product_sku,
  i.product_name,
  i.catalog_price
FROM staging.order_items_2nf i
INNER JOIN public.orders o
  ON o.org_id = i.org_id AND o.order_id = i.order_id
ORDER BY i.org_id, i.product_sku, o.order_date DESC, i.order_id DESC
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO public.order_items (
  org_id, order_id, line_number, product_id, quantity, unit_price
)
SELECT
  org_id,
  order_id,
  line_number,
  product_sku,
  quantity,
  unit_price
FROM staging.order_items_2nf
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;

-- Link public.orders to public.customers with a tenant-scoped composite FK,
-- then drop the transitive customer columns from public.orders.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'orders_customer_fkey'
      AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_customer_fkey
      FOREIGN KEY (org_id, customer_id)
      REFERENCES public.customers (org_id, customer_id);
  END IF;
END $$;

ALTER TABLE public.orders
  DROP COLUMN IF EXISTS customer_name,
  DROP COLUMN IF EXISTS customer_email,
  DROP COLUMN IF EXISTS customer_city;

CREATE INDEX IF NOT EXISTS orders_org_date_idx
  ON public.orders (org_id, order_date DESC);

CREATE INDEX IF NOT EXISTS orders_org_customer_idx
  ON public.orders (org_id, customer_id);

CREATE INDEX IF NOT EXISTS order_items_org_product_idx
  ON public.order_items (org_id, product_id);
