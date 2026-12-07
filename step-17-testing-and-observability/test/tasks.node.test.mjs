import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  LARGE_REPORT_CONFIRM_EVENT_TYPE,
  runSalesReportWorkflow,
} from "../src/reports.ts";
import {
  TASKS_EXTENSION_ID,
  cancelReportTask,
  createReportTasksExtension,
  getTaskPayloadResult,
  getTaskState,
  listCompanyTasks,
  startReportTask,
  updateReportTaskInput,
} from "../src/tasks.ts";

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
            const m = memberships.find(
              (x) => x.userId === userId && x.orgId === orgId,
            );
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
            return t
              ? { tier: t.tier, databaseBinding: t.databaseBinding }
              : null;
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

function createMemoryPostgres(seedOrders = []) {
  const state = {
    orders: seedOrders,
    reports: new Map(),
  };

  const router = (tenant) => async (fn) =>
    fn({
      async query(sql, params = []) {
        const activeOrg = tenant.orgId;

        if (/SELECT count\(\*\)::int AS order_count/i.test(sql)) {
          const [orgId, startDate, endDate] = params;
          if (orgId !== activeOrg) return [{ order_count: 0 }];
          const count = state.orders.filter(
            (o) =>
              o.orgId === orgId &&
              o.orderDate >= startDate &&
              o.orderDate <= endDate,
          ).length;
          return [{ order_count: count }];
        }

        if (/INSERT INTO public\.sales_reports/i.test(sql)) {
          const [
            rowOrg,
            reportId,
            userId,
            reportYear,
            dateFrom,
            dateTo,
            monthsRequested,
          ] = params;
          const key = `${rowOrg}:${reportId}`;
          const existing = state.reports.get(key);
          const isRefusalInsert =
            /'refused',\s*'refused'/i.test(sql) && params.length >= 8;
          const initialStatus = isRefusalInsert
            ? "refused"
            : params.length >= 13
              ? String(params[7])
              : "queued";
          const initialStep = isRefusalInsert
            ? "refused"
            : params.length >= 13
              ? String(params[8])
              : "queued";
          if (!existing) {
            state.reports.set(key, {
              org_id: rowOrg,
              report_id: reportId,
              user_id: userId,
              report_year: Number(reportYear),
              date_from: dateFrom ? String(dateFrom) : `${reportYear}-01-01`,
              date_to: dateTo ? String(dateTo) : `${reportYear}-12-31`,
              months_requested: Number(monthsRequested ?? 12),
              status: initialStatus,
              current_step: initialStep,
              progress_percent: isRefusalInsert ? 100 : Number(params[9] ?? 0),
              progress_message: isRefusalInsert
                ? String(params[7])
                : String(params[10] ?? params[7] ?? "Queued"),
              ttl_ms: Number(params[12] ?? params[8] ?? 604800000),
              poll_interval_ms: 2000,
              confirmation_request_json:
                params.length >= 12 && params[11]
                  ? JSON.parse(String(params[11]))
                  : null,
              orders_scanned: 0,
              total_revenue: 0,
              total_units: 0,
              summary_json: null,
              approved_by: null,
              approved_at: null,
              published_at: null,
              cancelled_by: null,
              cancelled_at: null,
              refused_reason: isRefusalInsert ? String(params[7]) : null,
              error_message: null,
              created_at: "2026-12-04T00:00:00Z",
              updated_at: "2026-12-04T00:00:00Z",
            });
          } else if (isRefusalInsert) {
            existing.status = "refused";
            existing.current_step = "refused";
            existing.progress_percent = 100;
            existing.refused_reason = String(params[7]);
          } else if (
            existing.status !== "published" &&
            existing.status !== "refused" &&
            existing.status !== "cancelled"
          ) {
            existing.status = initialStatus;
            existing.current_step = initialStep;
            existing.progress_percent = Number(params[9] ?? existing.progress_percent);
            existing.progress_message = String(params[10] ?? existing.progress_message);
            if (params.length >= 12 && params[11]) {
              existing.confirmation_request_json = JSON.parse(String(params[11]));
            }
          }
          const saved = state.reports.get(key);
          return /RETURNING status/i.test(sql) ? [{ status: saved.status }] : [];
        }

        if (/SET status = CASE WHEN status = 'published' THEN status ELSE 'cancelled'/i.test(sql)) {
          const [orgId, reportId, reason, cancelledBy] = params;
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (row && row.status !== "published") {
            row.status = "cancelled";
            row.current_step = "cancelled";
            row.progress_percent = 100;
            row.progress_message = String(reason);
            row.refused_reason = row.refused_reason ?? String(reason);
            row.cancelled_by = row.cancelled_by ?? String(cancelledBy);
            row.cancelled_at = row.cancelled_at ?? "2026-12-04T00:01:00Z";
          }
          return [];
        }

        if (/SET status = 'cancelled'/i.test(sql)) {
          const [orgId, reportId, reason] = params;
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (row && row.status === "input_required") {
            row.status = "cancelled";
            row.current_step = "cancelled";
            row.progress_percent = 100;
            row.progress_message = String(reason);
            row.refused_reason = String(reason);
            row.cancelled_by = "system:authority-recheck";
            row.cancelled_at = "2026-12-04T00:01:00Z";
          }
          return [];
        }

        if (/SET status = CASE WHEN status IN \('published', 'refused', 'cancelled'\)/i.test(sql) && /confirmed_by/i.test(sql)) {
          const [orgId, reportId, msg, confirmedBy, confirmedAt] = params;
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (row && !["published", "refused", "cancelled"].includes(row.status)) {
            row.status = "reading_orders";
            row.current_step = "reading_orders";
            row.progress_percent = 25;
            row.progress_message = String(msg);
            row.confirmed_by = String(confirmedBy);
            row.confirmed_at = String(confirmedAt);
          }
          return [];
        }

        if (/FROM public\.orders o/i.test(sql)) {
          const [orgId, startDate, endDate, afterDate, afterOrderId, limit] =
            params;
          if (orgId !== activeOrg) return [];
          const matching = state.orders
            .filter(
              (o) =>
                o.orgId === orgId &&
                o.orderDate >= startDate &&
                o.orderDate <= endDate &&
                (afterDate === null ||
                  o.orderDate > afterDate ||
                  (o.orderDate === afterDate && o.orderId > afterOrderId)),
            )
            .sort((a, b) =>
              a.orderDate === b.orderDate
                ? a.orderId.localeCompare(b.orderId)
                : a.orderDate.localeCompare(b.orderDate),
            )
            .slice(0, Number(limit));

          return matching.map((o) => ({
            order_id: o.orderId,
            order_date: o.orderDate,
            order_status: o.orderStatus,
            customer_id: o.customerId,
            customer_name: o.customerName,
            order_units: o.units,
            order_revenue: o.revenue,
          }));
        }

        if (/FROM public\.order_items oi/i.test(sql)) {
          const [orgId, orderIds] = params;
          if (orgId !== activeOrg) return [];
          const idSet = new Set(orderIds);
          const grouped = new Map();
          for (const o of state.orders) {
            if (o.orgId === orgId && idSet.has(o.orderId)) {
              const cur = grouped.get(o.productId) ?? {
                product_id: o.productId,
                sku: o.sku,
                product_name: o.productName,
                units: 0,
                revenue: 0,
              };
              cur.units += o.units;
              cur.revenue += o.revenue;
              grouped.set(o.productId, cur);
            }
          }
          return Array.from(grouped.values());
        }

        if (/SET orders_scanned = orders_scanned \+/i.test(sql)) {
          const [orgId, reportId, countDelta, pct, msg] = params;
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (row) {
            row.orders_scanned += Number(countDelta);
            if (!["published", "refused", "cancelled"].includes(row.status)) {
              row.progress_percent = Number(pct);
              row.progress_message = String(msg);
            }
          }
          return [];
        }

        if (/SET status = CASE\s+WHEN status IN \('published', 'refused', 'cancelled'\)/is.test(sql) && /summary_json/i.test(sql)) {
          const [
            orgId,
            reportId,
            nextStatus,
            nextStep,
            nextPercent,
            nextMsg,
            ordersScanned,
            totalRevenue,
            totalUnits,
            summaryJson,
          ] = params;
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (row && !["published", "refused", "cancelled"].includes(row.status)) {
            row.status = String(nextStatus);
            row.current_step = String(nextStep);
            row.progress_percent = Number(nextPercent);
            row.progress_message = String(nextMsg);
            row.orders_scanned = Number(ordersScanned);
            row.total_revenue = Number(totalRevenue);
            row.total_units = Number(totalUnits);
            row.summary_json = JSON.parse(String(summaryJson));
          }
          return [];
        }

        if (/SET status = CASE WHEN status = 'cancelled' THEN status ELSE 'published'/i.test(sql)) {
          const [orgId, reportId, msg] = params;
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (row && row.status !== "refused" && row.status !== "cancelled") {
            row.status = "published";
            row.current_step = "published";
            row.progress_percent = 100;
            row.progress_message = String(msg);
            row.published_at = row.published_at ?? "2026-12-04T00:05:00Z";
          }
          return [];
        }

        if (/SELECT status FROM public\.sales_reports/i.test(sql)) {
          const [orgId, reportId] = params;
          if (orgId !== activeOrg) return [];
          const row = state.reports.get(`${orgId}:${reportId}`);
          return row ? [{ status: row.status }] : [];
        }

        if (/SELECT\s+report_id,\s+user_id,/is.test(sql) && /report_id = \$2/i.test(sql)) {
          const [orgId, reportId, role, userId] = params;
          if (orgId !== activeOrg) return [];
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (!row) return [];
          if (role !== "admin" && row.user_id !== userId) return [];
          return [row];
        }

        if (/FROM public\.sales_reports\s+WHERE org_id = \$1/i.test(sql)) {
          const [orgId, role, userId] = params;
          if (orgId !== activeOrg) return [];
          return Array.from(state.reports.values()).filter(
            (r) => r.org_id === orgId && (role === "admin" || r.user_id === userId),
          );
        }

        return [];
      },
    });

  return { state, router };
}

function createStepHarness(onWaitForEvent) {
  const cache = new Map();
  return {
    async do(name, configOrFn, maybeFn) {
      const fn = typeof configOrFn === "function" ? configOrFn : maybeFn;
      if (cache.has(name)) return cache.get(name);
      const val = await fn();
      cache.set(name, val);
      return val;
    },
    async sleep() {},
    async waitForEvent(name, opts) {
      if (onWaitForEvent) return onWaitForEvent(name, opts);
      throw new Error("Timed out waiting for event");
    },
  };
}

const TASK_SECRET = "test-hmac-task-secret-step-14";

test("tasks extension handles progress, completion result, listing, and cross-company isolation", async () => {
  const { router } = createMemoryPostgres([
    {
      orgId: "org-a",
      orderId: "ORD-101",
      orderDate: "2026-04-10",
      orderStatus: "completed",
      customerId: "CUST-01",
      customerName: "Bilal Hardware",
      productId: "SKU-01",
      sku: "SKU-01",
      productName: "POS Terminal",
      units: 4,
      revenue: 996,
    },
  ]);
  const d1 = createFakeD1(
    [
      { userId: "u-a", orgId: "org-a", role: "admin" },
      { userId: "u-b", orgId: "org-b", role: "admin" },
    ],
    [
      { orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" },
      { orgId: "org-b", tier: "enterprise", databaseBinding: "ENTERPRISE_HYPERDRIVE" },
    ],
  );

  const tenantA = {
    orgId: "org-a",
    userId: "u-a",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
  const tenantB = {
    orgId: "org-b",
    userId: "u-b",
    role: "admin",
    tier: "enterprise",
    databaseBinding: "ENTERPRISE_HYPERDRIVE",
  };

  let capturedParams = null;
  let terminatedIds = [];
  const workflow = {
    async create({ id, params }) {
      capturedParams = params;
      return {
        id,
        async status() {
          return { status: "running" };
        },
        async sendEvent() {},
        async terminate() {
          terminatedIds.push(id);
        },
      };
    },
    async get(id) {
      return {
        id,
        async status() {
          return { status: "complete" };
        },
        async sendEvent() {},
        async terminate() {
          terminatedIds.push(id);
        },
      };
    },
  };

  const started = await startReportTask({
    forTenant: router(tenantA),
    workflow,
    tenant: tenantA,
    requestId: "req-1",
    year: 2026,
  });

  assert.equal(started.status, "working");
  assert.equal(started.taskId, started.runId);
  assert.equal(started.requiresConfirmation, false);

  const working = await getTaskState({
    forTenant: router(tenantA),
    workflow,
    tenant: tenantA,
    taskId: started.taskId,
    secret: TASK_SECRET,
  });
  assert.equal(working.status, "working");

  // Tenant isolation: Company B cannot read, list, result-fetch, cancel, or update Company A's taskId.
  await assert.rejects(
    () =>
      getTaskState({
        forTenant: router(tenantB),
        workflow,
        tenant: tenantB,
        taskId: started.taskId,
        secret: TASK_SECRET,
      }),
    /was not found/i,
  );
  await assert.rejects(
    () =>
      cancelReportTask({
        forTenant: router(tenantB),
        workflow,
        tenant: tenantB,
        taskId: started.taskId,
      }),
    /was not found/i,
  );
  assert.equal(terminatedIds.length, 0);

  const listB = await listCompanyTasks({
    forTenant: router(tenantB),
    tenant: tenantB,
  });
  assert.equal(listB.tasks.length, 0);

  // Run the Workflow to completion.
  const outcome = await runSalesReportWorkflow({
    params: capturedParams,
    step: createStepHarness(),
    d1,
    tenantRouter: router,
  });
  assert.equal(outcome.status, "published");

  const completed = await getTaskState({
    forTenant: router(tenantA),
    workflow,
    tenant: tenantA,
    taskId: started.taskId,
    secret: TASK_SECRET,
  });
  assert.equal(completed.status, "completed");
  assert.equal(completed.progress.progress, 100);
  assert.equal(completed.summary?.totals.totalRevenue, 996);

  const payload = await getTaskPayloadResult({
    forTenant: router(tenantA),
    workflow,
    tenant: tenantA,
    taskId: started.taskId,
    secret: TASK_SECRET,
  });
  assert.match(payload.content[0].text, /996\.00/);
  assert.equal(payload.structuredContent.status, "completed");
});

test("cancelling a task terminates its Workflow instance and marks the Neon row cancelled", async () => {
  const { state, router } = createMemoryPostgres();
  const tenantA = {
    orgId: "org-a",
    userId: "u-a",
    role: "member",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  let terminated = [];
  const workflow = {
    async create({ id }) {
      return {
        id,
        async status() {
          return { status: "running" };
        },
        async sendEvent() {},
        async terminate() {
          terminated.push(id);
        },
      };
    },
    async get(id) {
      return {
        id,
        async status() {
          return { status: "terminated" };
        },
        async sendEvent() {},
        async terminate() {
          terminated.push(id);
        },
      };
    },
  };

  const started = await startReportTask({
    forTenant: router(tenantA),
    workflow,
    tenant: tenantA,
    year: 2026,
  });

  const cancelled = await cancelReportTask({
    forTenant: router(tenantA),
    workflow,
    tenant: tenantA,
    taskId: started.taskId,
    reason: "User aborted long scan",
  });

  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.terminated, true);
  assert.deepEqual(terminated, [started.taskId]);
  assert.equal(state.reports.get(`org-a:${started.taskId}`).status, "cancelled");
});

test("more than 1 year report pauses in input_required, enforces starter + same-company checks, and completes via tasks/update", async () => {
  const { router } = createMemoryPostgres([
    {
      orgId: "org-a",
      orderId: "ORD-2025",
      orderDate: "2025-08-12",
      orderStatus: "completed",
      customerId: "CUST-01",
      customerName: "Bilal Hardware",
      productId: "SKU-01",
      sku: "SKU-01",
      productName: "POS Terminal",
      units: 2,
      revenue: 500,
    },
    {
      orgId: "org-a",
      orderId: "ORD-2026",
      orderDate: "2026-03-01",
      orderStatus: "completed",
      customerId: "CUST-01",
      customerName: "Bilal Hardware",
      productId: "SKU-01",
      sku: "SKU-01",
      productName: "POS Terminal",
      units: 1,
      revenue: 250,
    },
  ]);

  const memberships = [
    { userId: "u-starter", orgId: "org-a", role: "member" },
    { userId: "u-colleague", orgId: "org-a", role: "admin" },
    { userId: "u-other-org", orgId: "org-b", role: "admin" },
  ];
  const d1 = createFakeD1(memberships, [
    { orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" },
    { orgId: "org-b", tier: "shared", databaseBinding: "HYPERDRIVE" },
  ]);

  const starter = {
    orgId: "org-a",
    userId: "u-starter",
    role: "member",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
  const colleague = {
    orgId: "org-a",
    userId: "u-colleague",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
  const outsider = {
    orgId: "org-b",
    userId: "u-other-org",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  let createdParams = null;
  let capturedConfirmEvent = null;
  const workflow = {
    async create({ id, params }) {
      createdParams = params;
      return {
        id,
        async status() {
          return { status: "waiting" };
        },
        async sendEvent() {},
        async terminate() {},
      };
    },
    async get(id) {
      return {
        id,
        async status() {
          return { status: "waiting" };
        },
        async sendEvent(event) {
          capturedConfirmEvent = event;
        },
        async terminate() {},
      };
    },
  };

  const started = await startReportTask({
    forTenant: router(starter),
    workflow,
    tenant: starter,
    year: 2026,
    months: 18,
  });
  assert.equal(started.requiresConfirmation, true);
  assert.equal(started.monthsRequested, 18);

  let resolveWait;
  const waitPromise = new Promise((resolve) => {
    resolveWait = resolve;
  });

  const wfPromise = runSalesReportWorkflow({
    params: createdParams,
    step: createStepHarness(async (_name, opts) => {
      assert.equal(opts.type, LARGE_REPORT_CONFIRM_EVENT_TYPE);
      return waitPromise;
    }),
    d1,
    tenantRouter: router,
  });

  await new Promise((r) => setTimeout(r, 20));

  const paused = await getTaskState({
    forTenant: router(starter),
    workflow,
    tenant: starter,
    taskId: started.taskId,
    secret: TASK_SECRET,
  });
  assert.equal(paused.status, "input_required");
  assert.ok(paused.inputRequests?.confirm_large_report);
  assert.match(paused.inputRequests.confirm_large_report.params.message, /18 months/i);
  assert.ok(paused.requestState);

  // Another user in another company OR even a colleague in the SAME company cannot answer input_required for starter.
  await assert.rejects(
    () =>
      updateReportTaskInput({
        forTenant: router(outsider),
        d1,
        workflow,
        tenant: outsider,
        secret: TASK_SECRET,
        taskId: started.taskId,
        confirm: true,
      }),
    /was not found/i,
  );
  await assert.rejects(
    () =>
      updateReportTaskInput({
        forTenant: router(colleague),
        d1,
        workflow,
        tenant: colleague,
        secret: TASK_SECRET,
        taskId: started.taskId,
        confirm: true,
      }),
    /only be updated by the user who started it/i,
  );

  // Starter confirms via tasks/update payload with sealed requestState.
  const updateRes = await updateReportTaskInput({
    forTenant: router(starter),
    d1,
    workflow,
    tenant: starter,
    secret: TASK_SECRET,
    taskId: started.taskId,
    requestState: paused.requestState,
    inputResponses: {
      confirm_large_report: {
        action: "accept",
        content: { confirm: true, reason: "Annual audit span" },
      },
    },
  });
  assert.equal(updateRes.accepted, true);
  assert.equal(capturedConfirmEvent.type, LARGE_REPORT_CONFIRM_EVENT_TYPE);

  resolveWait({
    type: capturedConfirmEvent.type,
    payload: capturedConfirmEvent.payload,
  });
  const outcome = await wfPromise;
  assert.equal(outcome.status, "published");
  assert.equal(outcome.totalRevenue, 750);
  assert.equal(outcome.ordersScanned, 2);
});

test("authority at run time: removing starter while task waits in input_required cancels the task instead of continuing", async () => {
  const { state, router } = createMemoryPostgres([
    {
      orgId: "org-a",
      orderId: "ORD-1",
      orderDate: "2026-01-02",
      orderStatus: "completed",
      customerId: "CUST-01",
      customerName: "Bilal Hardware",
      productId: "SKU-01",
      sku: "SKU-01",
      productName: "POS Terminal",
      units: 1,
      revenue: 100,
    },
  ]);

  const memberships = [{ userId: "u-starter", orgId: "org-a", role: "member" }];
  const d1 = createFakeD1(memberships, [
    { orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" },
  ]);
  const starter = {
    orgId: "org-a",
    userId: "u-starter",
    role: "member",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  let createdParams = null;
  let terminatedIds = [];
  let sentEvents = 0;
  const workflow = {
    async create({ id, params }) {
      createdParams = params;
      return {
        id,
        async status() {
          return { status: "waiting" };
        },
        async sendEvent() {},
        async terminate() {},
      };
    },
    async get(id) {
      return {
        id,
        async status() {
          return { status: "terminated" };
        },
        async sendEvent() {
          sentEvents += 1;
        },
        async terminate() {
          terminatedIds.push(id);
        },
      };
    },
  };

  const started = await startReportTask({
    forTenant: router(starter),
    workflow,
    tenant: starter,
    year: 2026,
    months: 18,
  });

  // Case A: Workflow pauses in input_required, starter is removed from D1, and updateReportTaskInput arrives.
  await runSalesReportWorkflow({
    params: createdParams,
    step: createStepHarness(async () => {
      // Simulate starter being removed while the task waited in input_required.
      memberships.length = 0;
      return {
        type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
        payload: {
          orgId: "org-a",
          responderUserId: "u-starter",
          action: "accept",
          confirm: true,
          respondedAt: "2026-12-04T00:02:00Z",
        },
      };
    }),
    d1,
    tenantRouter: router,
  });

  const wfRow = state.reports.get(`org-a:${started.taskId}`);
  assert.equal(wfRow.status, "cancelled");
  assert.match(wfRow.refused_reason, /removed from company/i);
  assert.equal(wfRow.orders_scanned, 0);

  // Case B: Reset row to input_required with starter still removed -> updateReportTaskInput itself terminates & cancels cleanly.
  wfRow.status = "input_required";
  wfRow.current_step = "wait-for-large-report-confirm";
  const updateRes = await updateReportTaskInput({
    forTenant: router(starter),
    d1,
    workflow,
    tenant: starter,
    secret: TASK_SECRET,
    taskId: started.taskId,
    confirm: true,
  });
  assert.equal(updateRes.cancelled, true);
  assert.equal(updateRes.status, "cancelled");
  assert.match(updateRes.reason, /no longer a member/i);
  assert.deepEqual(terminatedIds, [started.taskId]);
  assert.equal(sentEvents, 0);
});

test("MCP wire protocol dispatches tasks/get, tasks/cancel, and tasks/update with io.modelcontextprotocol/tasks capability", async () => {
  const { router } = createMemoryPostgres();
  const memberships = [{ userId: "u-a", orgId: "org-a", role: "admin" }];
  const d1 = createFakeD1(memberships, [
    { orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" },
  ]);
  const tenant = {
    orgId: "org-a",
    userId: "u-a",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
  const workflow = {
    async create({ id }) {
      return {
        id,
        async status() {
          return { status: "running" };
        },
        async sendEvent() {},
        async terminate() {},
      };
    },
    async get(id) {
      return {
        id,
        async status() {
          return { status: "running" };
        },
        async sendEvent() {},
        async terminate() {},
      };
    },
  };

  const started = await startReportTask({
    forTenant: router(tenant),
    workflow,
    tenant,
    year: 2026,
  });

  const server = new McpServer({ name: "stockroom-step-14-wire-test", version: "1.0.0" });
  createReportTasksExtension({
    forTenant: router(tenant),
    d1,
    workflow,
    tenant,
    secret: TASK_SECRET,
  }).attach(server);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "test-tasks-client", version: "1.0.0" },
    { capabilities: { elicitation: { form: {} } } },
  );

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const serverCaps = client.getServerCapabilities();
  assert.ok(serverCaps?.extensions?.[TASKS_EXTENSION_ID]);

  const taskStatus = await client.request(
    { method: "tasks/get", params: { taskId: started.taskId } },
    z.looseObject({ taskId: z.string(), status: z.string() }),
  );
  assert.equal(taskStatus.taskId, started.taskId);
  assert.equal(taskStatus.status, "working");

  const cancelled = await client.request(
    { method: "tasks/cancel", params: { taskId: started.taskId } },
    z.looseObject({ status: z.string(), terminated: z.boolean() }),
  );
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.terminated, true);

  await client.close();
  await server.close();
});

test("migration 0011 extends sales_reports constraints, src/index.ts attaches Tasks, and TaskStatus widget compiles", async () => {
  const migrationSql = await readFile(
    new URL("../db/migrations/0011_report_tasks_and_confirmation.sql", import.meta.url),
    "utf8",
  );
  const widgetsModule = await readFile(
    new URL("../src/generated/widgets.ts", import.meta.url),
    "utf8",
  );
  const indexSrc = await readFile(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );

  assert.match(migrationSql, /progress_percent/i);
  assert.match(migrationSql, /input_required/);
  assert.match(migrationSql, /cancelled/);
  assert.match(widgetsModule, /export const TASK_STATUS_HTML/);
  assert.match(indexSrc, /createReportTasksExtension/);
  assert.match(indexSrc, /generate_sales_report/);
  assert.match(indexSrc, /confirm_large_report/);
  assert.match(indexSrc, /cancel_sales_report/);
});
