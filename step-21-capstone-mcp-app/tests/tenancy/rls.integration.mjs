import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { loadDatabaseUrl, loadEnvVar } from "../../scripts/load-env.mjs";

const { Client } = pg;
const businessTables = [
  "inv_company_settings",
  "inv_company_playbooks",
  "inv_suppliers",
  "inv_products",
  "inv_purchase_orders",
  "inv_po_items",
  "inv_stock_movements",
  "inv_policy_documents",
  "inv_policy_passages",
  "inv_audit_logs",
];

async function assertTenantRls(connectionString) {
  const client = new Client({
    connectionString,
  });
  const suffix = crypto.randomUUID();
  const orgA = `rls-test-a-${suffix}`;
  const orgB = `rls-test-b-${suffix}`;
  let connected = false;

  try {
    await client.connect();
    connected = true;
    const role = await client.query(
      "SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user",
    );
    assert.equal(role.rows[0]?.rolbypassrls, false);

    const tablePolicies = await client.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity
       FROM pg_class
       WHERE relnamespace = 'public'::regnamespace
         AND relname = ANY($1::text[])`,
      [businessTables],
    );
    assert.equal(tablePolicies.rows.length, businessTables.length);
    assert.ok(
      tablePolicies.rows.every(
        (row) => row.relrowsecurity === true && row.relforcerowsecurity === true,
      ),
    );
    const policies = await client.query(
      `SELECT tablename, qual, with_check
       FROM pg_policies
       WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
      [businessTables],
    );
    assert.equal(policies.rows.length, businessTables.length);
    assert.ok(
      policies.rows.every(
        (row) =>
          /current_setting.*app\.tenant_id/i.test(row.qual) &&
          /current_setting.*app\.tenant_id/i.test(row.with_check),
      ),
    );

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
    await client.query(
      `INSERT INTO public.inv_company_settings (
         org_id, currency, auto_approve_po_under, default_lead_days
       ) VALUES ($1, 'USD', 101, 5)`,
      [orgA],
    );
    await client.query("COMMIT");

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgB]);
    await client.query(
      `INSERT INTO public.inv_company_settings (
         org_id, currency, auto_approve_po_under, default_lead_days
       ) VALUES ($1, 'EUR', 202, 7)`,
      [orgB],
    );
    await client.query("COMMIT");

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
    const visibleToA = await client.query(
      `SELECT org_id, auto_approve_po_under
       FROM public.inv_company_settings
       WHERE org_id = ANY($1::text[])
       ORDER BY org_id`,
      [[orgA, orgB]],
    );
    assert.deepEqual(visibleToA.rows, [{ org_id: orgA, auto_approve_po_under: 101 }]);
    const crossTenantUpdate = await client.query(
      `UPDATE public.inv_company_settings
       SET auto_approve_po_under = 999
       WHERE org_id = $1`,
      [orgB],
    );
    assert.equal(crossTenantUpdate.rowCount, 0);
    await client.query("COMMIT");
  } finally {
    if (connected) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // A completed or aborted transaction needs no further rollback.
      }
      try {
        for (const orgId of [orgA, orgB]) {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
          await client.query(
            "DELETE FROM public.inv_company_settings WHERE org_id = $1",
            [orgId],
          );
          await client.query("COMMIT");
        }
      } finally {
        await client.end();
      }
    }
  }
}

test("shared connector enforces forced row-level security across tenants", async () => {
  await assertTenantRls(await loadDatabaseUrl("CONNECTOR_DATABASE_URL"));
});

const enterpriseUrl = await loadEnvVar("ENTERPRISE_CONNECTOR_DATABASE_URL");
test(
  "enterprise connector enforces forced row-level security across tenants",
  { skip: !enterpriseUrl },
  async () => assertTenantRls(enterpriseUrl),
);
