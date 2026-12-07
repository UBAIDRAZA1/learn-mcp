import pg from "pg";
import { loadDatabaseUrl } from "./load-env.mjs";

const { Pool } = pg;
const DEMO_ORG_ID = "demo-stockroom";

function parseOrgId(argv) {
  const flagIndex = argv.indexOf("--org-id");
  if (flagIndex !== -1 && argv[flagIndex + 1]) {
    return argv[flagIndex + 1].trim();
  }
  const eqArg = argv.find((arg) => arg.startsWith("--org-id="));
  if (eqArg) {
    return eqArg.slice("--org-id=".length).trim();
  }
  return process.env.TARGET_ORG_ID?.trim() ?? "";
}

const targetOrgId = parseOrgId(process.argv.slice(2));
if (!targetOrgId) {
  throw new Error(
    "Pass --org-id <your-company-id> (or set TARGET_ORG_ID) to copy the demo Stockroom sales data into your signed-in company.",
  );
}

if (targetOrgId === DEMO_ORG_ID) {
  console.log(`Target org ${targetOrgId} already owns the demo dataset.`);
  process.exit(0);
}

const isEnterprise = process.argv.includes("--enterprise");
const databaseUrl = await loadDatabaseUrl(
  isEnterprise ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL",
);
const pool = new Pool({ connectionString: databaseUrl });

const client = await pool.connect();
try {
  await client.query("BEGIN");

  // Note: neondb_owner has BYPASSRLS for admin/seeding, and we still set app.tenant_id
  // per target table or run cleanly as owner.
  await client.query(
    `INSERT INTO staging.flat_sales (
       org_id, row_number, order_id, order_date, order_status,
       customer_code, customer_name, customer_email, customer_city,
       product_sku, product_name, category_code, category_name, category_description,
       quantity_raw, unit_price_raw, catalog_price_raw, line_total
     )
     SELECT
       $1, row_number, order_id, order_date, order_status,
       customer_code, customer_name, customer_email, customer_city,
       product_sku, product_name, category_code, category_name, category_description,
       quantity_raw, unit_price_raw, catalog_price_raw, line_total
     FROM staging.flat_sales src
     WHERE src.org_id = $2
       AND NOT EXISTS (
         SELECT 1
         FROM staging.flat_sales dst
         WHERE dst.org_id = $1 AND dst.row_number = src.row_number
       )`,
    [targetOrgId, DEMO_ORG_ID],
  );

  await client.query(
    `INSERT INTO public.customers (org_id, customer_id, name, email, city)
     SELECT $1, customer_id, name, email, city
     FROM public.customers
     WHERE org_id = $2
     ON CONFLICT (org_id, customer_id) DO NOTHING`,
    [targetOrgId, DEMO_ORG_ID],
  );

  await client.query(
    `INSERT INTO public.categories (org_id, category_id, name, description)
     SELECT $1, category_id, name, description
     FROM public.categories
     WHERE org_id = $2
     ON CONFLICT (org_id, category_id) DO NOTHING`,
    [targetOrgId, DEMO_ORG_ID],
  );

  await client.query(
    `INSERT INTO public.products (org_id, product_id, category_id, sku, name, unit_price)
     SELECT $1, product_id, category_id, sku, name, unit_price
     FROM public.products
     WHERE org_id = $2
     ON CONFLICT (org_id, product_id) DO NOTHING`,
    [targetOrgId, DEMO_ORG_ID],
  );

  await client.query(
    `INSERT INTO public.orders (org_id, order_id, order_date, order_status, customer_id)
     SELECT $1, order_id, order_date, order_status, customer_id
     FROM public.orders
     WHERE org_id = $2
     ON CONFLICT (org_id, order_id) DO NOTHING`,
    [targetOrgId, DEMO_ORG_ID],
  );

  await client.query(
    `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
     SELECT $1, order_id, line_number, product_id, quantity, unit_price
     FROM public.order_items
     WHERE org_id = $2
     ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
    [targetOrgId, DEMO_ORG_ID],
  );

  await client.query("COMMIT");

  const summary = await client.query(
    `SELECT
       (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
       (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
       (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
       (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
       (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items,
       (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_rows`,
    [targetOrgId],
  );

  console.log(`Seeded company ${targetOrgId}:`, summary.rows[0]);
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
  await pool.end();
}
