-- Migration 0003: Second Normal Form (2NF).
-- Rule: In a table with a composite key (org_id, order_id, line_number), every
-- non-key column must depend on the ENTIRE key, not just part of it.
-- Columns in staging.sales_1nf that broke 2NF (depended only on org_id, order_id):
-- order_date, order_status, customer_code, customer_name, customer_email, customer_city.

CREATE TABLE IF NOT EXISTS public.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL CHECK (order_status IN ('completed', 'cancelled', 'refunded')),
  customer_id TEXT NOT NULL,
  -- Temporarily retained from 1NF so migration 0004 can demonstrate removing
  -- transitive 3NF dependencies into public.customers.
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS staging.order_items_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_code TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_description TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE CASCADE
);

INSERT INTO public.orders (
  org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id,
  order_id,
  order_date,
  order_status,
  customer_code,
  customer_name,
  customer_email,
  customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_number ASC
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO staging.order_items_2nf (
  org_id, order_id, line_number,
  product_sku, product_name,
  category_code, category_name, category_description,
  quantity, unit_price, catalog_price
)
SELECT
  org_id,
  order_id,
  line_number,
  product_sku,
  product_name,
  category_code,
  category_name,
  category_description,
  quantity,
  unit_price,
  catalog_price
FROM staging.sales_1nf
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
