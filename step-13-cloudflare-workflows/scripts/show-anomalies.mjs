import pg from "pg";
import { loadDatabaseUrl } from "./load-env.mjs";

const { Pool } = pg;
const orgId = process.argv[2]?.trim() || "demo-stockroom";
const databaseUrl = await loadDatabaseUrl("DATABASE_URL");
const pool = new Pool({ connectionString: databaseUrl });

try {
  console.log(`=== Anomalies in staging.flat_sales for org_id=${orgId} ===\n`);

  const updateAnomaly = await pool.query(
    `SELECT customer_code, customer_name, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities, count(*)::int AS row_count
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY customer_code, customer_name
     HAVING count(DISTINCT customer_city) > 1`,
    [orgId],
  );
  console.log("1. Update anomaly (same customer stored with conflicting cities):");
  console.table(updateAnomaly.rows);

  const nonAtomic = await pool.query(
    `SELECT row_number, order_id, product_sku, product_name, quantity_raw, unit_price_raw
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_sku LIKE '%,%'`,
    [orgId],
  );
  console.log("2. 1NF violation (multiple products packed in one cell):");
  console.table(nonAtomic.rows);

  const deleteAnomaly = await pool.query(
    `SELECT order_id, customer_code, customer_name, product_sku, product_name, category_code, category_name
     FROM staging.flat_sales f
     WHERE org_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM staging.flat_sales other
         WHERE other.org_id = f.org_id
           AND other.order_id <> f.order_id
           AND other.category_code = f.category_code
       )`,
    [orgId],
  );
  console.log("3. Delete anomaly (deleting one order erases an entire category/product/customer):");
  console.table(deleteAnomaly.rows);

  console.log("4. Insert anomaly: staging.flat_sales has NOT NULL columns for order_id, customer_email, and product_sku, so adding a new product or customer without an order fails.");
} finally {
  await pool.end();
}
