import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import pg from "pg";
import { loadEnvVar } from "../../scripts/load-env.mjs";
import {
  getCompanySettings,
  inviteCompanyMember,
  listCompanyMembers,
  listUserCompanies,
  removeCompanyMember,
  updateCompanySettings,
} from "../../src/company-tools.ts";
import {
  createTenantRouter,
  resolveConnectionStringForTenant,
} from "../../src/db.ts";
import {
  RecoverableToolError,
  getOrderById,
} from "../../src/sales-queries.ts";
import {
  createTenantEnvelope,
  resetTenantsTableCacheForTests,
  resolveTenantContext,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant.ts";

const { Client } = pg;

function createInMemoryD1(state) {
  return {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...values) {
          args = values;
          return stmt;
        },
        async first() {
          const { results } = await stmt.all();
          return results[0] ?? null;
        },
        async all() {
          if (/FROM member\s+INNER JOIN user/i.test(sql) && /WHERE member\."userId" = \? AND member\."organizationId" = \?/i.test(sql)) {
            const [userId, orgId] = args;
            const m = state.members.find((x) => x.userId === userId && x.organizationId === orgId);
            const u = state.users.find((x) => x.id === userId);
            return { results: m && u ? [{ role: m.role, email: u.email }] : [] };
          }
          if (/SELECT "organizationId" AS organizationId\s+FROM member/i.test(sql)) {
            const [userId] = args;
            const m = state.members.find((x) => x.userId === userId);
            return { results: m ? [{ organizationId: m.organizationId }] : [] };
          }
          if (/SELECT tier, database_binding\s+FROM tenants/i.test(sql)) {
            const [orgId] = args;
            const t = state.tenants.find((x) => x.org_id === orgId);
            return { results: t ? [t] : [] };
          }
          if (/FROM member\s+INNER JOIN organization/i.test(sql)) {
            const [userId] = args;
            const rows = state.members
              .filter((m) => m.userId === userId)
              .map((m) => {
                const org = state.organizations.find((o) => o.id === m.organizationId);
                const t = state.tenants.find((x) => x.org_id === m.organizationId);
                return {
                  orgId: m.organizationId,
                  name: org?.name ?? m.organizationId,
                  slug: org?.slug ?? m.organizationId,
                  role: m.role,
                  tier: t?.tier ?? "shared",
                };
              });
            return { results: rows };
          }
          if (/SELECT member\."userId" AS userId, user\.name, user\.email, member\.role/i.test(sql)) {
            const [orgId] = args;
            const rows = state.members
              .filter((m) => m.organizationId === orgId)
              .map((m) => {
                const u = state.users.find((x) => x.id === m.userId);
                return {
                  userId: m.userId,
                  name: u?.name ?? "",
                  email: u?.email ?? "",
                  role: m.role,
                };
              });
            return { results: rows };
          }
          if (/SELECT member\.id\s+FROM member\s+INNER JOIN user/i.test(sql)) {
            const [orgId, email] = args;
            const u = state.users.find((x) => x.email.toLowerCase() === email);
            const m = u && state.members.find((x) => x.organizationId === orgId && x.userId === u.id);
            return { results: m ? [{ id: m.id }] : [] };
          }
          if (/SELECT id\s+FROM invitation/i.test(sql)) {
            const [orgId, email] = args;
            const inv = state.invitations.find(
              (x) => x.organizationId === orgId && x.email.toLowerCase() === email && x.status === "pending",
            );
            return { results: inv ? [{ id: inv.id }] : [] };
          }
          if (/SELECT member\.id AS memberId/i.test(sql)) {
            const [orgId, email] = args;
            const u = state.users.find((x) => x.email.toLowerCase() === email);
            const m = u && state.members.find((x) => x.organizationId === orgId && x.userId === u.id);
            return {
              results: m && u
                ? [{ memberId: m.id, userId: m.userId, role: m.role, email: u.email }]
                : [],
            };
          }
          return { results: [] };
        },
        async run() {
          if (/INSERT INTO invitation/i.test(sql)) {
            const [id, organizationId, email, role, expiresAt, createdAt, inviterId] = args;
            state.invitations.push({
              id,
              organizationId,
              email,
              role,
              status: "pending",
              expiresAt,
              createdAt,
              inviterId,
            });
          } else if (/DELETE FROM member/i.test(sql)) {
            const [memberId, orgId] = args;
            state.members = state.members.filter(
              (m) => !(m.id === memberId && m.organizationId === orgId),
            );
          }
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

function createMemoryKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      const value = store.get(key);
      return value === undefined ? null : JSON.parse(value);
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

test("tenant helpers build isolated keys, DO names, and envelopes and reject unsafe segments", () => {
  const ctx = {
    orgId: "org-shared-a",
    userId: "user-1",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  assert.equal(tenantKey(ctx, "settings"), "org:org-shared-a:settings");
  assert.equal(tenantKey(ctx, "cache", "orders"), "org:org-shared-a:cache:orders");
  assert.equal(tenantObjectName(ctx), "org:org-shared-a:user:user-1");
  assert.equal(tenantObjectName(ctx, "company", "limits"), "org:org-shared-a:company:limits");

  const env = createTenantEnvelope(ctx, "req-123");
  assert.deepEqual(env, {
    orgId: "org-shared-a",
    userId: "user-1",
    requestId: "req-123",
  });

  assert.throws(() => tenantKey("", "settings"));
  assert.throws(() => tenantKey(ctx, "bad:segment"));
  assert.throws(() => tenantKey(ctx));
});

test("resolveTenantContext locks out removed members, demoted admins, and unauthorized org switches on next call", async () => {
  resetTenantsTableCacheForTests();
  const state = {
    users: [
      { id: "u-alice", name: "Alice", email: "alice@companya.example" },
      { id: "u-bob", name: "Bob", email: "bob@companyb.example" },
    ],
    organizations: [
      { id: "org-a", name: "Company A (Shared)", slug: "company-a" },
      { id: "org-b", name: "Company B (Enterprise)", slug: "company-b" },
    ],
    members: [
      { id: "m-1", organizationId: "org-a", userId: "u-alice", role: "admin" },
      { id: "m-2", organizationId: "org-b", userId: "u-bob", role: "admin" },
    ],
    tenants: [
      { org_id: "org-a", tier: "shared", database_binding: "HYPERDRIVE" },
      { org_id: "org-b", tier: "enterprise", database_binding: "ENTERPRISE_HYPERDRIVE" },
    ],
    invitations: [],
  };
  const d1 = createInMemoryD1(state);

  const ctxA = await resolveTenantContext({ sub: "u-alice", org_id: "org-a" }, d1);
  assert.equal(ctxA.tier, "shared");
  assert.equal(ctxA.role, "admin");
  assert.equal(ctxA.databaseBinding, "HYPERDRIVE");

  const ctxB = await resolveTenantContext({ sub: "u-bob", org_id: "org-b" }, d1);
  assert.equal(ctxB.tier, "enterprise");
  assert.equal(ctxB.databaseBinding, "ENTERPRISE_HYPERDRIVE");

  // Switching to a company the user does not belong to fails.
  await assert.rejects(
    () => resolveTenantContext({ sub: "u-alice", org_id: "org-b" }, d1),
    /no longer a member/i,
  );

  // Demote Alice to member -> next call immediately sees role = 'member'.
  state.members[0].role = "member";
  const demoted = await resolveTenantContext({ sub: "u-alice", org_id: "org-a" }, d1);
  assert.equal(demoted.role, "member");

  // Remove Alice -> valid token fails immediately on next call.
  state.members = state.members.filter((m) => m.userId !== "u-alice");
  await assert.rejects(
    () => resolveTenantContext({ sub: "u-alice", org_id: "org-a" }, d1),
    /no longer a member/i,
  );
});

test("tenant router routes shared and enterprise tenants to separate pools and fails closed when enterprise binding is missing", () => {
  const bindings = {
    HYPERDRIVE: { connectionString: "postgresql://shared-hyperdrive" },
    ENTERPRISE_HYPERDRIVE: { connectionString: "postgresql://enterprise-hyperdrive" },
  };

  assert.equal(
    resolveConnectionStringForTenant(bindings, {
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    }),
    "postgresql://shared-hyperdrive",
  );
  assert.equal(
    resolveConnectionStringForTenant(bindings, {
      tier: "enterprise",
      databaseBinding: "ENTERPRISE_HYPERDRIVE",
    }),
    "postgresql://enterprise-hyperdrive",
  );

  // Must fail closed instead of falling back to shared DB when enterprise binding is missing.
  assert.throws(() =>
    resolveConnectionStringForTenant(
      { HYPERDRIVE: { connectionString: "postgresql://shared-hyperdrive" } },
      { tier: "enterprise", databaseBinding: "ENTERPRISE_HYPERDRIVE" },
    ),
  );

  const router = createTenantRouter(bindings);
  assert.equal(typeof router({
    orgId: "org-a",
    userId: "u-1",
    role: "member",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  }), "function");
});

test("company settings KV cache, role enforcement, member invite/removal, and order URI isolation", async () => {
  resetTenantsTableCacheForTests();
  const state = {
    users: [
      { id: "u-admin", name: "Admin A", email: "admin@companya.example" },
      { id: "u-member", name: "Member A", email: "member@companya.example" },
    ],
    organizations: [
      { id: "org-a", name: "Company A", slug: "company-a" },
      { id: "org-b", name: "Company B", slug: "company-b" },
    ],
    members: [
      { id: "m-1", organizationId: "org-a", userId: "u-admin", role: "admin" },
      { id: "m-2", organizationId: "org-a", userId: "u-member", role: "member" },
    ],
    tenants: [
      { org_id: "org-a", tier: "shared", database_binding: "HYPERDRIVE" },
      { org_id: "org-b", tier: "enterprise", database_binding: "ENTERPRISE_HYPERDRIVE" },
    ],
    invitations: [],
  };
  const d1 = createInMemoryD1(state);
  const kv = createMemoryKv();

  const adminCtx = {
    orgId: "org-a",
    userId: "u-admin",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
  const memberCtx = { ...adminCtx, userId: "u-member", role: "member" };
  const companyBCtx = {
    orgId: "org-b",
    userId: "u-other",
    role: "admin",
    tier: "enterprise",
    databaseBinding: "ENTERPRISE_HYPERDRIVE",
  };

  // Seed company B KV entry to confirm Company A never reads it.
  await kv.put(
    tenantKey(companyBCtx, "settings"),
    JSON.stringify({ currency: "GBP", fiscalYearStartMonth: 4, salesAlertThreshold: 9999 }),
  );

  let dbSettings = {
    currency: "USD",
    fiscal_year_start_month: 1,
    sales_alert_threshold: 500,
    updated_at: "2026-12-03T00:00:00Z",
  };
  const runnerA = (fn) =>
    fn({
      async query(sql) {
        if (/INSERT INTO public\.company_settings/i.test(sql)) {
          dbSettings = {
            currency: "PKR",
            fiscal_year_start_month: 7,
            sales_alert_threshold: 1200,
            updated_at: "2026-12-03T12:00:00Z",
          };
          return [dbSettings];
        }
        if (/FROM public\.company_settings/i.test(sql)) {
          return [dbSettings];
        }
        // Guessed order ID belonging to Company B returns 0 rows under Company A.
        return [];
      },
    });

  const firstRead = await getCompanySettings(runnerA, kv, memberCtx);
  assert.equal(firstRead.cacheHit, false);
  assert.equal(firstRead.settings.currency, "USD");

  const secondRead = await getCompanySettings(runnerA, kv, memberCtx);
  assert.equal(secondRead.cacheHit, true);
  assert.equal(secondRead.settings.currency, "USD");

  // Member cannot mutate settings, invite, remove, or list members.
  await assert.rejects(
    () =>
      updateCompanySettings(runnerA, kv, memberCtx, {
        currency: "PKR",
        fiscalYearStartMonth: 7,
        salesAlertThreshold: 1200,
      }),
    /Forbidden/,
  );
  await assert.rejects(
    () => inviteCompanyMember(d1, memberCtx, { email: "new@companya.example", role: "member" }),
    /Forbidden/,
  );
  await assert.rejects(
    () => removeCompanyMember(d1, memberCtx, { email: "admin@companya.example" }),
    /Forbidden/,
  );
  await assert.rejects(() => listCompanyMembers(d1, memberCtx), /Forbidden/);

  // Admin updates settings and clears only org-a's KV key.
  const updated = await updateCompanySettings(runnerA, kv, adminCtx, {
    currency: "PKR",
    fiscalYearStartMonth: 7,
    salesAlertThreshold: 1200,
  });
  assert.equal(updated.currency, "PKR");
  assert.equal(kv.store.has(tenantKey(adminCtx, "settings")), false);
  assert.equal(kv.store.has(tenantKey(companyBCtx, "settings")), true);

  // Admin invites and removes member; removed member fails resolveTenantContext on next call.
  const invite = await inviteCompanyMember(d1, adminCtx, {
    email: "staff@companya.example",
    role: "member",
  });
  assert.equal(invite.status, "pending");

  const removed = await removeCompanyMember(d1, adminCtx, {
    email: "member@companya.example",
  });
  assert.equal(removed.removed, true);
  await assert.rejects(
    () => resolveTenantContext({ sub: "u-member", org_id: "org-a" }, d1),
    /no longer a member/i,
  );

  // list_my_companies explains reconnect-only switching.
  const companies = await listUserCompanies(d1, adminCtx);
  assert.equal(companies.activeOrgId, "org-a");
  assert.match(companies.switchingGuidance, /reconnect/i);

  // Guessed order URI returns null cleanly.
  const guessedOrder = await runnerA((tx) =>
    getOrderById(tx, adminCtx.orgId, "ORD-COMPANY-B-999"),
  );
  assert.equal(guessedOrder, null);
});

test("no registered MCP tool inputSchema accepts org_id, orgId, user_id, or userId", async () => {
  const indexSource = await readFile(
    new URL("../../src/index.ts", import.meta.url),
    "utf8",
  );
  const inputSchemaBlocks = indexSource.match(/inputSchema:\s*z\.object\(\{[\s\S]*?\}\)/g) ?? [];
  assert.ok(inputSchemaBlocks.length >= 10);
  for (const block of inputSchemaBlocks) {
    assert.doesNotMatch(block, /\b(org_id|orgId|user_id|userId)\s*:/);
  }
});

const sharedConnectorUrl = await loadEnvVar("CONNECTOR_DATABASE_URL");
const enterpriseConnectorUrl = await loadEnvVar("ENTERPRISE_CONNECTOR_DATABASE_URL");

async function seedLiveTenantOrder(connectorUrl, orgId) {
  const client = new Client({ connectionString: connectorUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, 'Step 07 RLS test', $3, 'Test City')
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [orgId, `${orgId}-customer`, `${orgId}@step07.test`],
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, order_date, order_status, customer_id)
       VALUES ($1, $2, CURRENT_DATE, 'completed', $3)
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [orgId, `${orgId}-order`, `${orgId}-customer`],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function cleanupLiveTenant(connectorUrl, orgId) {
  const client = new Client({ connectionString: connectorUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query("DELETE FROM public.order_items WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function readVisibleOrgs(connectorUrl, tenantId) {
  const client = new Client({ connectionString: connectorUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const rows = await client.query("SELECT DISTINCT org_id FROM public.orders");
    await client.query("ROLLBACK");
    return rows.rows.map((r) => r.org_id);
  } finally {
    await client.end();
  }
}

test(
  "live cross-tenant test: shared and dedicated Neon databases isolate seeded companies even without WHERE",
  { skip: sharedConnectorUrl ? false : "CONNECTOR_DATABASE_URL not set." },
  async () => {
    const ORG_A = "step07-live-org-a";
    const ORG_B = "step07-live-org-b";

    await seedLiveTenantOrder(sharedConnectorUrl, ORG_A);
    await seedLiveTenantOrder(sharedConnectorUrl, ORG_B);
    try {
      // Queries intentionally omit WHERE; RLS must return only the active tenant.
      assert.deepEqual(await readVisibleOrgs(sharedConnectorUrl, ORG_A), [ORG_A]);
      assert.deepEqual(await readVisibleOrgs(sharedConnectorUrl, ORG_B), [ORG_B]);
      assert.deepEqual(await readVisibleOrgs(sharedConnectorUrl, "step07-live-org-none"), []);
    } finally {
      await cleanupLiveTenant(sharedConnectorUrl, ORG_A);
      await cleanupLiveTenant(sharedConnectorUrl, ORG_B);
    }

    if (enterpriseConnectorUrl && !enterpriseConnectorUrl.includes("ep-enterprise.us-east-2")) {
      const ENT_ORG_A = "step07-live-ent-a";
      const ENT_ORG_B = "step07-live-ent-b";
      await seedLiveTenantOrder(enterpriseConnectorUrl, ENT_ORG_A);
      await seedLiveTenantOrder(enterpriseConnectorUrl, ENT_ORG_B);
      try {
        assert.deepEqual(await readVisibleOrgs(enterpriseConnectorUrl, ENT_ORG_A), [ENT_ORG_A]);
        assert.deepEqual(await readVisibleOrgs(enterpriseConnectorUrl, ENT_ORG_B), [ENT_ORG_B]);
      } finally {
        await cleanupLiveTenant(enterpriseConnectorUrl, ENT_ORG_A);
        await cleanupLiveTenant(enterpriseConnectorUrl, ENT_ORG_B);
      }
    }
  },
);
