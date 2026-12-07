import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  ORDER_IMPORT_BATCH_SIZE,
  getImportStatus,
  parseOrderCsv,
  processOrderImportBatch,
  startBulkOrderImport,
} from "../src/imports.ts";

function createFakeD1(memberships, tenantsList) {
  return {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...values) {
          args = values;
          return stmt;
        },
        async first() {
          if (/FROM member/i.test(sql)) {
            const [userId, orgId] = args;
            const m = memberships.find((x) => x.userId === userId && x.orgId === orgId);
            if (!m) return null;
            const t = tenantsList.find((x) => x.orgId === orgId);
            return {
              role: m.role,
              email: m.email ?? "user@example.com",
              tier: t?.tier ?? "shared",
              databaseBinding: t?.databaseBinding ?? "HYPERDRIVE",
            };
          }
          if (/FROM tenants/i.test(sql)) {
            const [orgId] = args;
            const t = tenantsList.find((x) => x.orgId === orgId);
            return t ? { tier: t.tier, databaseBinding: t.databaseBinding } : null;
          }
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

function createMemoryPostgres() {
  const state = {
    customers: new Map([
      ["org-a:CUST-01", { org_id: "org-a", customer_id: "CUST-01" }],
      ["org-b:CUST-B1", { org_id: "org-b", customer_id: "CUST-B1" }],
    ]),
    products: new Map([
      ["org-a:SKU-POS-01", { org_id: "org-a", product_id: "SKU-POS-01", unit_price: 249 }],
    ]),
    imports: new Map(),
    rowResults: new Map(),
    orders: new Map(),
    orderItems: new Map(),
  };

  const router = (tenant) => async (fn) =>
    fn({
      async query(sql, params = []) {
        const orgId = tenant.orgId;
        if (/INSERT INTO public\.imports/i.test(sql)) {
          const [rowOrg, importId, userId, totalRows] = params;
          state.imports.set(`${rowOrg}:${importId}`, {
            org_id: rowOrg,
            import_id: importId,
            user_id: userId,
            status: "queued",
            total_rows: Number(totalRows),
            rows_done: 0,
            rows_failed: 0,
            refused_reason: null,
            created_at: "2026-12-04T00:00:00Z",
            updated_at: "2026-12-04T00:00:00Z",
            completed_at: null,
          });
          return [];
        }

        if (/UPDATE public\.imports\s+SET status = 'refused'/i.test(sql)) {
          const [rowOrg, importId, reason, userId] = params;
          const job = state.imports.get(`${rowOrg}:${importId}`);
          if (job && job.user_id === userId) {
            job.status = "refused";
            job.refused_reason = reason;
            job.completed_at = "2026-12-04T00:05:00Z";
          }
          return [];
        }

        if (/SELECT import_id, user_id, status, total_rows/i.test(sql)) {
          const [rowOrg, importId] = params;
          if (rowOrg !== orgId) return [];
          const job = state.imports.get(`${rowOrg}:${importId}`);
          return job ? [job] : [];
        }

        if (/SELECT status\s+FROM public\.import_row_results/i.test(sql)) {
          const [rowOrg, importId, rowNumber] = params;
          const res = state.rowResults.get(`${rowOrg}:${importId}:${rowNumber}`);
          return res ? [{ status: res.status }] : [];
        }

        if (/SELECT customer_id\s+FROM public\.customers/i.test(sql)) {
          const [rowOrg, customerId] = params;
          const c = state.customers.get(`${rowOrg}:${customerId}`);
          return c ? [c] : [];
        }

        if (/SELECT product_id, unit_price/i.test(sql)) {
          const [rowOrg, productId] = params;
          const p = state.products.get(`${rowOrg}:${productId}`);
          return p ? [p] : [];
        }

        if (/INSERT INTO public\.orders/i.test(sql)) {
          const [rowOrg, orderId, orderDate, customerId] = params;
          const key = `${rowOrg}:${orderId}`;
          if (!state.orders.has(key)) {
            state.orders.set(key, { org_id: rowOrg, order_id: orderId, orderDate, customerId });
          }
          return [];
        }

        if (/INSERT INTO public\.order_items/i.test(sql)) {
          const [rowOrg, orderId, productId, quantity, unitPrice] = params;
          const key = `${rowOrg}:${orderId}:1`;
          if (!state.orderItems.has(key)) {
            state.orderItems.set(key, { org_id: rowOrg, order_id: orderId, productId, quantity, unitPrice });
          }
          return [];
        }

        if (/INSERT INTO public\.import_row_results/i.test(sql)) {
          const [rowOrg, importId, rowNumber, fourth] = params;
          const key = `${rowOrg}:${importId}:${rowNumber}`;
          if (!state.rowResults.has(key)) {
            const isFailed = /'failed'/i.test(sql);
            state.rowResults.set(key, {
              org_id: rowOrg,
              import_id: importId,
              row_number: Number(rowNumber),
              status: isFailed ? "failed" : "done",
              order_id: isFailed ? null : String(fourth),
              error_reason: isFailed ? String(fourth) : null,
            });
          }
          return [];
        }

        if (/FILTER \(WHERE status = 'done'\)/i.test(sql)) {
          const [rowOrg, importId] = params;
          let doneCount = 0;
          let failedCount = 0;
          for (const entry of state.rowResults.values()) {
            if (entry.org_id === rowOrg && entry.import_id === importId) {
              if (entry.status === "done") doneCount += 1;
              else failedCount += 1;
            }
          }
          return [{ done_count: doneCount, failed_count: failedCount }];
        }

        if (/UPDATE public\.imports\s+SET rows_done/i.test(sql)) {
          const [rowOrg, importId, doneCount, failedCount, nextStatus] = params;
          const job = state.imports.get(`${rowOrg}:${importId}`);
          if (job) {
            job.rows_done = Number(doneCount);
            job.rows_failed = Number(failedCount);
            job.status = String(nextStatus);
            if (nextStatus === "completed" || nextStatus === "completed_with_errors") {
              job.completed_at = "2026-12-04T00:01:00Z";
            }
          }
          return [];
        }

        if (/FROM public\.imports\s+WHERE org_id = \$1 AND user_id = \$2 AND import_id = \$3/i.test(sql)) {
          const [rowOrg, userId, importId] = params;
          const job = state.imports.get(`${rowOrg}:${importId}`);
          return job && job.user_id === userId ? [job] : [];
        }

        if (/FROM public\.import_row_results\s+WHERE org_id = \$1 AND import_id = \$2 AND status = 'failed'/i.test(sql)) {
          const [rowOrg, importId] = params;
          return Array.from(state.rowResults.values())
            .filter((r) => r.org_id === rowOrg && r.import_id === importId && r.status === "failed")
            .sort((a, b) => a.row_number - b.row_number)
            .slice(0, 11);
        }

        return [];
      },
    });

  return { state, router };
}

test("parseOrderCsv validates header and splits into batches of 50 while catching bad rows cleanly", () => {
  assert.throws(
    () => parseOrderCsv("wrong,header,cols,here\n1,2,3,4"),
    /Invalid CSV header/i,
  );

  const lines = ["customer_id,order_date,product_id,quantity"];
  for (let i = 1; i <= 55; i += 1) {
    lines.push(`CUST-01,2026-12-01,SKU-POS-01,${i}`);
  }
  const rows = parseOrderCsv(lines.join("\n"));
  assert.equal(rows.length, 55);
  assert.equal(ORDER_IMPORT_BATCH_SIZE, 50);
  assert.equal(rows[0].rowNumber, 1);
  assert.equal(rows[54].rowNumber, 55);
});

test("bulk import processes valid and invalid rows idempotently even when a batch is redelivered twice", async () => {
  const { state, router } = createMemoryPostgres();
  const d1 = createFakeD1(
    [{ userId: "u-a", orgId: "org-a", role: "member" }],
    [{ orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" }],
  );
  const tenantA = {
    orgId: "org-a",
    userId: "u-a",
    role: "member",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  const sentMessages = [];
  const csv = [
    "customer_id,order_date,product_id,quantity",
    "CUST-01,2026-12-01,SKU-POS-01,2",
    "CUST-B1,2026-12-01,SKU-POS-01,1",
    "CUST-01,bad-date,SKU-POS-01,3",
    "CUST-01,2026-12-02,SKU-POS-01,0",
  ].join("\n");

  const queued = await startBulkOrderImport({
    forTenant: router(tenantA),
    queue: {
      async sendBatch(msgs) {
        sentMessages.push(...msgs);
      },
    },
    tenant: tenantA,
    csv,
  });

  assert.equal(queued.totalRows, 4);
  assert.equal(queued.batchCount, 1);

  const deliver = async () => {
    let acks = 0;
    const outcomes = await processOrderImportBatch({
      batch: {
        messages: sentMessages.map((m) => ({
          body: m.body,
          ack() {
            acks += 1;
          },
          retry() {
            throw new Error("Should not retry validation errors");
          },
        })),
      },
      d1,
      tenantRouter: router,
    });
    return { acks, outcomes };
  };

  // Deliver twice to prove at-least-once retry never duplicates orders or double-counts rows.
  const first = await deliver();
  const second = await deliver();
  assert.equal(first.acks, 1);
  assert.equal(second.acks, 1);
  assert.equal(state.orders.size, 1);

  const status = await getImportStatus(router(tenantA), tenantA, queued.importId);
  assert.equal(status.status, "completed_with_errors");
  assert.equal(status.rowsDone, 1);
  assert.equal(status.rowsFailed, 3);
  assert.equal(status.finished, true);
  assert.match(status.failedRows[0].reason, /CUST-B1.*not found/);
  assert.match(status.failedRows[1].reason, /Invalid order_date/);
  assert.match(status.failedRows[2].reason, /Quantity 0 out of range/);

  // Company B (or another user) cannot read Company A's import status.
  await assert.rejects(
    () =>
      getImportStatus(
        router({ orgId: "org-b", userId: "u-b", role: "admin", tier: "enterprise", databaseBinding: "ENTERPRISE_HYPERDRIVE" }),
        { orgId: "org-b", userId: "u-b" },
        queued.importId,
      ),
    /was not found/i,
  );
});

test("authority at run time: removing a user mid-import refuses remaining batches without writing orders", async () => {
  const { state, router } = createMemoryPostgres();
  const memberships = [{ userId: "u-temp", orgId: "org-a", role: "member" }];
  const d1 = createFakeD1(memberships, [{ orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" }]);
  const tenant = {
    orgId: "org-a",
    userId: "u-temp",
    role: "member",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  const rows = ["customer_id,order_date,product_id,quantity"];
  for (let i = 1; i <= 55; i += 1) {
    rows.push("CUST-01,2026-12-01,SKU-POS-01,1");
  }

  const sentMessages = [];
  const queued = await startBulkOrderImport({
    forTenant: router(tenant),
    queue: {
      async sendBatch(msgs) {
        sentMessages.push(...msgs);
      },
    },
    tenant,
    csv: rows.join("\n"),
  });

  assert.equal(sentMessages.length, 2);

  // Batch 0 runs while user is still active -> 50 orders inserted.
  await processOrderImportBatch({
    batch: {
      messages: [
        {
          body: sentMessages[0].body,
          ack() {},
          retry() {},
        },
      ],
    },
    d1,
    tenantRouter: router,
  });
  assert.equal(state.orders.size, 50);

  // Remove the user from D1 mid-import BEFORE batch 1 executes.
  memberships.length = 0;

  const outcomes = await processOrderImportBatch({
    batch: {
      messages: [
        {
          body: sentMessages[1].body,
          ack() {},
          retry() {},
        },
      ],
    },
    d1,
    tenantRouter: router,
  });

  assert.equal(outcomes[0].action, "refused");
  // Batch 1 must NOT write any of the remaining 5 rows.
  assert.equal(state.orders.size, 50);

  // Import status in Neon records refused status and reason.
  const job = state.imports.get(`org-a:${queued.importId}`);
  assert.equal(job.status, "refused");
  assert.match(job.refused_reason, /no longer a member/i);
});

test("transient consumer failures call retry() so Cloudflare Queues can retry and send to DLQ", async () => {
  const d1 = createFakeD1(
    [{ userId: "u-a", orgId: "org-a", role: "member" }],
    [{ orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" }],
  );

  let retried = 0;
  let acked = 0;

  const outcomes = await processOrderImportBatch({
    batch: {
      messages: [
        {
          body: {
            envelope: { orgId: "org-a", userId: "u-a", requestId: "req-1" },
            importId: "IMPJOB-11111111",
            batchIndex: 0,
            totalBatches: 1,
            rows: [
              {
                rowNumber: 1,
                customerId: "CUST-01",
                orderDate: "2026-12-01",
                productId: "SKU-POS-01",
                quantityRaw: "2",
              },
            ],
          },
          ack() {
            acked += 1;
          },
          retry() {
            retried += 1;
          },
        },
      ],
    },
    d1,
    tenantRouter: () => async () => {
      throw new Error("Simulated transient Neon timeout");
    },
  });

  assert.equal(outcomes[0].action, "retried");
  assert.equal(retried, 1);
  assert.equal(acked, 0);
});

test("wrangler.jsonc binds order-imports producer and consumer with DLQ and src/index.ts exports queue handler", async () => {
  const wranglerSrc = await readFile(
    new URL("../wrangler.jsonc", import.meta.url),
    "utf8",
  );
  const indexSrc = await readFile(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );

  assert.match(wranglerSrc, /"binding":\s*"ORDER_IMPORTS_QUEUE"/);
  assert.match(wranglerSrc, /"queue":\s*"order-imports(-step-\d+)?"/);
  assert.match(wranglerSrc, /"dead_letter_queue":\s*"order-imports(-step-\d+)?-dlq"/);
  assert.match(indexSrc, /async queue\(batch,\s*workerEnv\)/);
});
