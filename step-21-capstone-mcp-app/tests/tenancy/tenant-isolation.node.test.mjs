import assert from "node:assert/strict";
import test from "node:test";
import { resolveConnectionStringForTenant } from "../../src/db.ts";
import {
  createPurchaseOrder,
  listInventory,
} from "../../src/inventory-queries.ts";
import {
  resetTenantsTableCacheForTests,
  resolveTenantContext,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant.ts";

test("tenant keys and Durable Object names are isolated and reject unsafe segments", () => {
  const tenantA = { orgId: "org-a", userId: "user-1" };
  const tenantB = { orgId: "org-b", userId: "user-1" };
  assert.notEqual(tenantKey(tenantA, "settings"), tenantKey(tenantB, "settings"));
  assert.notEqual(tenantObjectName(tenantA), tenantObjectName(tenantB));
  assert.throws(() => tenantKey("org-a:org-b", "settings"), /Invalid orgId/);
});

test("tenant router uses distinct connector bindings and fails closed for enterprise", () => {
  const bindings = {
    HYPERDRIVE: { connectionString: "postgres://shared-connector" },
    ENTERPRISE_CONNECTOR_DATABASE_URL: "postgres://enterprise-connector",
    DATABASE_URL: "postgres://owner-only",
  };
  assert.equal(
    resolveConnectionStringForTenant(bindings, { tier: "shared", databaseBinding: "HYPERDRIVE" }),
    "postgres://shared-connector",
  );
  assert.equal(
    resolveConnectionStringForTenant(bindings, { tier: "enterprise", databaseBinding: "ENTERPRISE_HYPERDRIVE" }),
    "postgres://enterprise-connector",
  );
  assert.throws(
    () => resolveConnectionStringForTenant({ DATABASE_URL: "postgres://owner-only" }, { tier: "enterprise", databaseBinding: "ENTERPRISE_HYPERDRIVE" }),
    /not configured for enterprise tenant/,
  );
});

test("tenant resolution rechecks membership and selects only the verified company tier", async () => {
  resetTenantsTableCacheForTests();
  const calls = [];
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async first() {
              calls.push({ sql, values });
              if (sql.includes("FROM member")) {
                return values[1] === "org-a" ? { role: "admin", email: "a@example.test" } : null;
              }
              if (sql.includes("FROM tenants")) {
                return { tier: "enterprise", database_binding: "ENTERPRISE_HYPERDRIVE" };
              }
              return null;
            },
            async all() {
              return { results: [] };
            },
            async run() {
              return {};
            },
          };
        },
      };
    },
  };

  const resolved = await resolveTenantContext({ sub: "user-a", org_id: "org-a" }, db);
  assert.equal(resolved.orgId, "org-a");
  assert.equal(resolved.tier, "enterprise");
  assert.equal(resolved.role, "admin");
  await assert.rejects(
    resolveTenantContext({ sub: "user-a", org_id: "org-removed" }, db),
    /no longer a member/,
  );
  assert.equal(calls.filter((call) => call.sql.includes("FROM member")).length, 2);
});

test("inventory reads remain scoped to the requested company", async () => {
  const tenantRows = {
    "org-a": [{
      product_id: "A-1",
      sku: "A-1",
      name: "Company A stock",
      category: "hardware",
      supplier_id: "SUP-A",
      supplier_name: "Supplier A",
      unit_cost: 10,
      on_hand: 2,
      reorder_point: 5,
      reorder_qty: 10,
    }],
    "org-b": [{
      product_id: "B-1",
      sku: "B-1",
      name: "Company B stock",
      category: "hardware",
      supplier_id: "SUP-B",
      supplier_name: "Supplier B",
      unit_cost: 20,
      on_hand: 8,
      reorder_point: 5,
      reorder_qty: 10,
    }],
  };
  const queries = [];
  const db = {
    async query(sql, params) {
      queries.push({ sql, params });
      return tenantRows[params[0]];
    },
  };

  const [a, b] = await Promise.all([
    listInventory(db, "org-a"),
    listInventory(db, "org-b"),
  ]);
  assert.deepEqual(a.items.map((item) => item.productId), ["A-1"]);
  assert.deepEqual(b.items.map((item) => item.productId), ["B-1"]);
  assert.ok(queries.every(({ sql }) => sql.includes("p.org_id = $1")));
});

test("purchase-order creation stops when prices change after confirmation", async () => {
  const statements = [];
  const db = {
    async query(sql) {
      statements.push(sql);
      if (sql.includes("FROM public.inv_suppliers")) {
        return [{ supplier_id: "SUP-A", name: "Supplier A" }];
      }
      if (sql.includes("FROM public.inv_products")) {
        return [{
          product_id: "SKU-1",
          sku: "SKU-1",
          unit_cost: 10,
          supplier_id: "SUP-A",
        }];
      }
      return [];
    },
  };

  await assert.rejects(
    createPurchaseOrder(db, "org-a", {
      supplierId: "SUP-A",
      createdByUserId: "user-a",
      autoApproveThreshold: 500,
      expectedTotal: 19.99,
      items: [{ productId: "SKU-1", quantity: 2 }],
    }),
    /prices changed after confirmation/,
  );
  assert.equal(statements.filter((sql) => sql.includes("INSERT INTO")).length, 0);
});
