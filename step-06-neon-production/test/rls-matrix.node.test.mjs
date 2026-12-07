import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { loadEnvVar } from "../scripts/load-env.mjs";
import { createTenantRunner } from "../src/db.ts";
import {
  answerBusinessQuestion,
  compareDesigns,
  createOrder,
  describeSchema,
  getSalesSummary,
  listOrders,
} from "../src/sales-queries.ts";

const { Client } = pg;
const connectorUrl = await loadEnvVar("CONNECTOR_DATABASE_URL");
const skipReason = connectorUrl
  ? false
  : "CONNECTOR_DATABASE_URL is not set; skipping live Neon RLS data matrix.";

const ORG_A = "684287e4-ccc4-4e78-96b1-fd5fa52d73dd";
const ORG_B = "ccee3054-93dc-40d8-9a34-0ef5d028189e";
const BUSINESS_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
];

test("data matrix: connector role cannot bypass RLS and fails closed when unset", { skip: skipReason }, async () => {
  const client = new Client({ connectionString: connectorUrl });
  await client.connect();
  try {
    const roleCheck = await client.query(
      `SELECT rolname, rolsuper, rolbypassrls,
              has_table_privilege(current_user, 'public.orders', 'TRUNCATE') AS can_truncate,
              has_schema_privilege(current_user, 'public', 'CREATE') AS can_create
       FROM pg_roles WHERE rolname = current_user`,
    );
    const role = roleCheck.rows[0];
    assert.equal(role.rolsuper, false);
    assert.equal(role.rolbypassrls, false);
    assert.equal(role.can_truncate, false);
    assert.equal(role.can_create, false);

    // Querying outside forTenant (no app.tenant_id set) must see 0 rows on every table.
    for (const table of BUSINESS_TABLES) {
      const res = await client.query(`SELECT count(*)::int AS c FROM ${table}`);
      assert.equal(res.rows[0].c, 0, `Expected 0 rows on ${table} without tenant context`);
    }
  } finally {
    await client.end();
  }
});

test("data matrix: Org A sees only Org A rows across all tables and tools, even without WHERE", { skip: skipReason }, async () => {
  const forOrgA = createTenantRunner(connectorUrl, ORG_A);

  await forOrgA(async (tx) => {
    for (const table of BUSINESS_TABLES) {
      const rows = await tx.query(`SELECT DISTINCT org_id FROM ${table}`);
      assert.deepEqual(
        rows.map((r) => r.org_id),
        [ORG_A],
        `Unexpected org_id leakage on ${table}`,
      );
    }

    const schema = await describeSchema(tx, ORG_A, true);
    assert.equal(schema.tables.length, 6);

    const orders = await listOrders(tx, ORG_A, { limit: 5 });
    assert.ok(orders.orders.length > 0);

    const summary = await getSalesSummary(tx, ORG_A, { groupBy: "month", limit: 12 });
    assert.ok(summary.totals.completedOrders > 0);

    const q = await answerBusinessQuestion(tx, ORG_A, "top_products", 5);
    assert.ok(q.rowCount > 0);

    const cmp = await compareDesigns(tx, ORG_A, "customer_city_conflicts");
    assert.equal(cmp.flatResult.length, 1);

    // Attempting to write a row for Org B while inside Org A's transaction must fail WITH CHECK.
    await assert.rejects(
      () =>
        tx.query(
          `INSERT INTO public.orders (org_id, order_id, order_date, order_status, customer_id)
           VALUES ($1, 'ORD-CROSS-TEST', DATE '2026-12-03', 'completed', 'CUST-01')`,
          [ORG_B],
        ),
      (err) => err?.code === "42501",
    );
  });
});

test("data matrix: createOrder rolls back cleanly and rejects cross-tenant writes", { skip: skipReason }, async () => {
  const client = new Client({ connectionString: connectorUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
    const tx = {
      async query(sql, params = []) {
        const res = await client.query(sql, [...params]);
        return res.rows;
      },
    };

    const created = await createOrder(tx, ORG_A, {
      customerId: "CUST-01",
      orderDate: "2026-12-03",
      items: [{ productId: "SKU-POS-01", quantity: 2 }],
    });
    assert.equal(created.orderTotal, 498);

    // Cross-tenant lookup returns identical not-found error.
    await assert.rejects(
      () =>
        createOrder(tx, ORG_A, {
          customerId: "NON-EXISTENT-OR-OTHER-ORG",
          items: [{ productId: "SKU-POS-01", quantity: 1 }],
        }),
      /was not found/,
    );

    // Roll back so the matrix leaves no test order behind.
    await client.query("ROLLBACK");
  } finally {
    await client.end();
  }
});
