-- Migration 0002: First Normal Form (1NF).
-- Rule: Every cell holds one atomic value, there are no repeating groups, and
-- every row is uniquely identified by a primary key.
-- Columns in staging.flat_sales that broke 1NF: product_sku, product_name,
-- category_code, category_name, category_description, quantity_raw,
-- unit_price_raw, and catalog_price_raw (comma-separated items in single cells),
-- plus the lack of a primary key.

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL CHECK (order_status IN ('completed', 'cancelled', 'refunded')),
  customer_code TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_code TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_description TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number)
);

WITH expanded AS (
  SELECT
    f.org_id,
    f.order_id,
    f.row_number,
    item.pos,
    f.order_date,
    f.order_status,
    f.customer_code,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    btrim(item.product_sku) AS product_sku,
    btrim(item.product_name) AS product_name,
    btrim(item.category_code) AS category_code,
    btrim(item.category_name) AS category_name,
    btrim(item.category_description) AS category_description,
    btrim(item.quantity_raw)::INTEGER AS quantity,
    btrim(item.unit_price_raw)::NUMERIC(10, 2) AS unit_price,
    btrim(item.catalog_price_raw)::NUMERIC(10, 2) AS catalog_price
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(
    string_to_array(f.product_sku, ','),
    string_to_array(f.product_name, ','),
    string_to_array(f.category_code, ','),
    string_to_array(f.category_name, ','),
    string_to_array(f.category_description, ','),
    string_to_array(f.quantity_raw, ','),
    string_to_array(f.unit_price_raw, ','),
    string_to_array(f.catalog_price_raw, ',')
  ) WITH ORDINALITY AS item(
    product_sku,
    product_name,
    category_code,
    category_name,
    category_description,
    quantity_raw,
    unit_price_raw,
    catalog_price_raw,
    pos
  )
)
INSERT INTO staging.sales_1nf (
  org_id, order_id, line_number, order_date, order_status,
  customer_code, customer_name, customer_email, customer_city,
  product_sku, product_name, category_code, category_name, category_description,
  quantity, unit_price, catalog_price
)
SELECT
  org_id,
  order_id,
  row_number() OVER (PARTITION BY org_id, order_id ORDER BY row_number, pos) AS line_number,
  order_date,
  order_status,
  customer_code,
  customer_name,
  customer_email,
  customer_city,
  product_sku,
  product_name,
  category_code,
  category_name,
  category_description,
  quantity,
  unit_price,
  catalog_price
FROM expanded
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
