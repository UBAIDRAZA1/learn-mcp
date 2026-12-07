import assert from "node:assert/strict";
import pg from "pg";
import { loadDatabaseUrl } from "./load-env.mjs";

const { Client } = pg;
const connectorUrl = await loadDatabaseUrl("CONNECTOR_DATABASE_URL");
const ORG_A = "684287e4-ccc4-4e78-96b1-fd5fa52d73dd";
const ORG_B = "ccee3054-93dc-40d8-9a34-0ef5d028189e";

const client = new Client({ connectionString: connectorUrl });
await client.connect();

try {
  // Planted bug 1: query omits WHERE org_id = $1 inside forTenant(ORG_A).
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
  const bug1 = await client.query("SELECT DISTINCT org_id FROM public.orders");
  assert.deepEqual(
    bug1.rows.map((r) => r.org_id),
    [ORG_A],
    "Planted bug 1 failed: missing WHERE leaked another org",
  );
  await client.query("ROLLBACK");
  console.log("PASS Planted bug 1 caught: SELECT without WHERE still returned only Org A.");

  // Planted bug 2: attempt to write Org B's org_id while app.tenant_id is Org A.
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
  let rejected = false;
  try {
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, order_date, order_status, customer_id)
       VALUES ($1, 'ORD-PLANTED-BUG', DATE '2026-12-03', 'completed', 'CUST-01')`,
      [ORG_B],
    );
  } catch (error) {
    if (error?.code === "42501") {
      rejected = true;
    } else {
      throw error;
    }
  }
  await client.query("ROLLBACK");
  assert.equal(rejected, true, "Planted bug 2 failed: WITH CHECK did not block cross-tenant write");
  console.log("PASS Planted bug 2 caught: RLS WITH CHECK blocked cross-tenant INSERT (42501).");

  // Planted bug 3: query executed outside forTenant (no app.tenant_id set).
  const bug3 = await client.query("SELECT count(*)::int AS row_count FROM public.orders");
  assert.equal(bug3.rows[0].row_count, 0, "Planted bug 3 failed: unset tenant did not fail closed");
  console.log("PASS Planted bug 3 caught: query outside forTenant failed closed with 0 rows.");
} finally {
  await client.end();
}
