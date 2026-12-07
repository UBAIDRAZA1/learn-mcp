import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { resolveConnectionStringForTenant } from "../src/db.ts";
import {
  RecoverableToolError,
  createOrder,
  decodeOrderCursor,
  encodeOrderCursor,
  getSalesSummary,
  listOrders,
} from "../src/sales-queries.ts";

function createMockExecutor(handler) {
  const calls = [];
  const executor = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      return handler(sql, params, calls.length - 1);
    },
  };
  return { executor, calls };
}

test("resolveConnectionStringForTenant prefers Hyperdrive over direct env vars", () => {
  assert.equal(
    resolveConnectionStringForTenant(
      {
        HYPERDRIVE: { connectionString: "postgresql://hyperdrive" },
        CONNECTOR_DATABASE_URL: "postgresql://connector",
        DATABASE_URL: "postgresql://owner",
      },
      { tier: "shared", databaseBinding: "HYPERDRIVE" },
    ),
    "postgresql://hyperdrive",
  );
  assert.equal(
    resolveConnectionStringForTenant(
      {
        CONNECTOR_DATABASE_URL: "postgresql://connector",
        DATABASE_URL: "postgresql://owner",
      },
      { tier: "shared", databaseBinding: "HYPERDRIVE" },
    ),
    "postgresql://connector",
  );
  assert.throws(() =>
    resolveConnectionStringForTenant({}, { tier: "shared", databaseBinding: "HYPERDRIVE" }),
  );
});

test("listOrders supports filters and cursor pagination", async () => {
  const { executor, calls } = createMockExecutor(() => [
    {
      order_id: "ORD-1022",
      order_date: "2026-11-12",
      order_status: "completed",
      customer_id: "CUST-01",
      customer_name: "Bilal Hardware",
      customer_city: "Karachi",
      item_count: 2,
      order_total: 1784,
    },
    {
      order_id: "ORD-1021",
      order_date: "2026-10-21",
      order_status: "completed",
      customer_id: "CUST-05",
      customer_name: "Nadia Grocers",
      customer_city: "Lahore",
      item_count: 1,
      order_total: 336,
    },
    {
      order_id: "ORD-1020",
      order_date: "2026-10-07",
      order_status: "completed",
      customer_id: "CUST-04",
      customer_name: "Omar Pharmacy",
      customer_city: "Islamabad",
      item_count: 1,
      order_total: 270,
    },
  ]);

  const page1 = await listOrders(executor, "org-1", {
    dateFrom: "2026-01-01",
    dateTo: "2026-12-31",
    customerId: "CUST-01",
    status: "completed",
    limit: 2,
  });

  assert.equal(page1.orders.length, 2);
  assert.equal(page1.hasMore, true);
  assert.ok(page1.nextCursor);
  assert.ok(
    page1.summary.includes(
      `Next-page cursor (pass as cursor to list_orders): ${page1.nextCursor}`,
    ),
  );
  assert.deepEqual(decodeOrderCursor(page1.nextCursor), {
    orderDate: "2026-10-21",
    orderId: "ORD-1021",
  });
  assert.equal(calls[0].params[0], "org-1");
  assert.equal(calls[0].params[calls[0].params.length - 1], 3);
});

test("listOrders rejects invalid cursor or inverted date range cleanly", async () => {
  const { executor } = createMockExecutor(() => []);
  await assert.rejects(
    () =>
      listOrders(executor, "org-1", {
        dateFrom: "2026-12-01",
        dateTo: "2026-01-01",
        limit: 10,
      }),
    RecoverableToolError,
  );
  await assert.rejects(
    () =>
      listOrders(executor, "org-1", {
        cursor: "not-valid-base64!",
        limit: 10,
      }),
    RecoverableToolError,
  );
  const validCursor = encodeOrderCursor("2026-11-12", "ORD-1022");
  assert.deepEqual(decodeOrderCursor(validCursor), {
    orderDate: "2026-11-12",
    orderId: "ORD-1022",
  });
});

test("getSalesSummary computes totals and breakdown scoped to orgId", async () => {
  const { executor, calls } = createMockExecutor((sql) => {
    if (/completed_orders/i.test(sql)) {
      return [{ completed_orders: 20, total_units: 97, total_revenue: 9292 }];
    }
    return [
      {
        key: "SKU-POS-01",
        label: "Wireless POS Terminal",
        order_count: 6,
        units_sold: 22,
        revenue: 5333,
      },
    ];
  });

  const summary = await getSalesSummary(executor, "org-1", {
    groupBy: "product",
    limit: 5,
  });

  assert.equal(summary.totals.completedOrders, 20);
  assert.equal(summary.breakdown.length, 1);
  assert.equal(calls[0].params[0], "org-1");
  assert.equal(calls[1].params[0], "org-1");
});

test("createOrder copies current catalog price into order_items and enforces identical not-found errors", async () => {
  const { executor, calls } = createMockExecutor((sql) => {
    if (/FROM public\.customers/i.test(sql)) {
      return [{ customer_id: "CUST-01", name: "Bilal Hardware", city: "Karachi" }];
    }
    if (/FROM public\.products/i.test(sql)) {
      return [
        {
          product_id: "SKU-POS-01",
          sku: "SKU-POS-01",
          name: "Wireless POS Terminal",
          unit_price: 249,
        },
      ];
    }
    return [];
  });

  const created = await createOrder(executor, "org-1", {
    customerId: "CUST-01",
    orderDate: "2026-12-03",
    items: [{ productId: "SKU-POS-01", quantity: 2 }],
  });

  assert.match(created.orderId, /^ORD-[A-F0-9]{8}$/);
  assert.equal(created.orderTotal, 498);
  assert.equal(created.items[0].unitPrice, 249);
  assert.equal(calls.length, 4);

  // Missing or cross-tenant customer produces identical RecoverableToolError
  const { executor: missingCustomerExec } = createMockExecutor(() => []);
  await assert.rejects(
    () =>
      createOrder(missingCustomerExec, "org-1", {
        customerId: "OTHER-CUST",
        items: [{ productId: "SKU-POS-01", quantity: 1 }],
      }),
    (err) =>
      err instanceof RecoverableToolError &&
      err.message === "Customer 'OTHER-CUST' was not found.",
  );

  // Duplicate productId rejected recoverably
  await assert.rejects(
    () =>
      createOrder(executor, "org-1", {
        customerId: "CUST-01",
        items: [
          { productId: "SKU-POS-01", quantity: 1 },
          { productId: "SKU-POS-01", quantity: 2 },
        ],
      }),
    RecoverableToolError,
  );
});

test("migration 0005 enables and forces RLS with USING and WITH CHECK and revokes TRUNCATE", async () => {
  const m5 = await readFile(
    new URL("../db/migrations/0005_rls_and_least_privilege.sql", import.meta.url),
    "utf8",
  );

  for (const table of [
    "public.customers",
    "public.categories",
    "public.products",
    "public.orders",
    "public.order_items",
    "staging.flat_sales",
  ]) {
    assert.match(m5, new RegExp(`ALTER TABLE ${table.replace(".", "\\.")} ENABLE ROW LEVEL SECURITY`, "i"));
    assert.match(m5, new RegExp(`ALTER TABLE ${table.replace(".", "\\.")} FORCE ROW LEVEL SECURITY`, "i"));
  }

  assert.match(m5, /USING \(org_id = current_setting\(''app\.tenant_id'', true\)\)/i);
  assert.match(m5, /WITH CHECK \(org_id = current_setting\(''app\.tenant_id'', true\)\)/i);
  assert.match(m5, /REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC/i);
});
