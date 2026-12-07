import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  REPORT_APPROVAL_EVENT_TYPE,
  approveSalesReport,
  getSalesReportStatus,
  runSalesReportWorkflow,
  startSalesReport,
} from "../src/reports.ts";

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
          const [rowOrg, reportId, userId, reportYear, dateFrom, dateTo, monthsRequested] =
            params;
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

        if (/SET status = CASE WHEN status IN \('published', 'cancelled'\) THEN status ELSE 'refused'/i.test(sql)) {
          const [orgId, reportId, reason] = params;
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (row && row.status !== "published" && row.status !== "cancelled") {
            row.status = "refused";
            row.current_step = "approval_timed_out";
            row.progress_percent = 100;
            row.refused_reason = String(reason);
          }
          return [];
        }

        if (/UPDATE public\.sales_reports\s+SET status = 'refused'/i.test(sql)) {
          const [orgId, reportId, reason] = params;
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (row && row.status !== "published") {
            row.status = "refused";
            row.current_step = "refused";
            row.refused_reason = String(reason);
          }
          return [];
        }

        if (/UPDATE public\.sales_reports\s+SET status = 'published'/i.test(sql)) {
          const [orgId, reportId, approverId, approvedAt] = params;
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (row && row.status !== "refused") {
            row.status = "published";
            row.current_step = "published";
            row.approved_by = String(approverId);
            row.approved_at = String(approvedAt);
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

        if (/SELECT\s+report_id,\s+user_id,/is.test(sql)) {
          const [orgId, reportId, role, userId] = params;
          if (orgId !== activeOrg) return [];
          const row = state.reports.get(`${orgId}:${reportId}`);
          if (!row) return [];
          if (role !== "admin" && row.user_id !== userId) return [];
          return [row];
        }

        if (/SELECT report_id, status, current_step\s+FROM public\.sales_reports/i.test(sql)) {
          const [orgId, reportId] = params;
          if (orgId !== activeOrg) return [];
          const row = state.reports.get(`${orgId}:${reportId}`);
          return row ? [row] : [];
        }

        return [];
      },
    });

  return { state, router };
}

function createDurableStepHarness(options = {}) {
  const stepCache = new Map();
  const executedSteps = [];
  const sleeps = [];

  const step = {
    async do(name, configOrFn, maybeFn) {
      const fn = typeof configOrFn === "function" ? configOrFn : maybeFn;
      if (stepCache.has(name)) {
        return stepCache.get(name);
      }
      executedSteps.push(name);
      const value = await fn();
      stepCache.set(name, value);
      return value;
    },
    async sleep(name, duration) {
      sleeps.push({ name, duration });
    },
    async waitForEvent(name, waitOpts) {
      if (options.onWaitForEvent) {
        return options.onWaitForEvent(name, waitOpts);
      }
      throw new Error("Timed out waiting for event");
    },
  };

  return { step, stepCache, executedSteps, sleeps };
}

test("durable sales report workflow computes summaries, pauses for admin approval, publishes, and stays idempotent on replay", async () => {
  const { state, router } = createMemoryPostgres([
    {
      orgId: "org-a",
      orderId: "ORD-001",
      orderDate: "2026-01-15",
      orderStatus: "completed",
      customerId: "CUST-01",
      customerName: "Bilal Hardware",
      productId: "SKU-POS-01",
      sku: "SKU-POS-01",
      productName: "Wireless POS Terminal",
      units: 2,
      revenue: 498,
    },
    {
      orgId: "org-a",
      orderId: "ORD-002",
      orderDate: "2026-02-20",
      orderStatus: "completed",
      customerId: "CUST-02",
      customerName: "Amina Tariq",
      productId: "SKU-SCN-02",
      sku: "SKU-SCN-02",
      productName: "Barcode Scanner",
      units: 3,
      revenue: 297,
    },
    {
      orgId: "org-b",
      orderId: "ORD-B99",
      orderDate: "2026-02-21",
      orderStatus: "completed",
      customerId: "CUST-B1",
      customerName: "Other Company Buyer",
      productId: "SKU-POS-01",
      sku: "SKU-POS-01",
      productName: "Wireless POS Terminal",
      units: 99,
      revenue: 99999,
    },
  ]);

  const memberships = [
    { userId: "u-member", orgId: "org-a", role: "member", email: "member@a.test" },
    { userId: "u-admin", orgId: "org-a", role: "admin", email: "admin@a.test" },
    { userId: "u-b-admin", orgId: "org-b", role: "admin", email: "admin@b.test" },
  ];
  const d1 = createFakeD1(memberships, [
    { orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" },
    { orgId: "org-b", tier: "enterprise", databaseBinding: "ENTERPRISE_HYPERDRIVE" },
  ]);

  const tenantMemberA = {
    orgId: "org-a",
    userId: "u-member",
    role: "member",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
    email: "member@a.test",
  };
  const tenantAdminA = {
    orgId: "org-a",
    userId: "u-admin",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
    email: "admin@a.test",
  };
  const tenantAdminB = {
    orgId: "org-b",
    userId: "u-b-admin",
    role: "admin",
    tier: "enterprise",
    databaseBinding: "ENTERPRISE_HYPERDRIVE",
    email: "admin@b.test",
  };

  let createdParams = null;
  let capturedApprovalEvent = null;
  const workflowBinding = {
    async create({ id, params }) {
      createdParams = params;
      return {
        id,
        async status() {
          return { status: "waiting" };
        },
        async sendEvent() {},
      };
    },
    async get(id) {
      return {
        id,
        async status() {
          return { status: capturedApprovalEvent ? "complete" : "waiting" };
        },
        async sendEvent(event) {
          capturedApprovalEvent = event;
        },
      };
    },
  };

  const started = await startSalesReport({
    forTenant: router(tenantMemberA),
    workflow: workflowBinding,
    tenant: tenantMemberA,
    requestId: "req-start-1",
    year: 2026,
  });

  assert.equal(started.status, "queued");
  assert.ok(createdParams);

  let approvalEventResolve;
  const waitPromise = new Promise((resolve) => {
    approvalEventResolve = resolve;
  });

  const harness = createDurableStepHarness({
    onWaitForEvent: async (_name, opts) => {
      assert.equal(opts.type, REPORT_APPROVAL_EVENT_TYPE);
      return waitPromise;
    },
  });

  const wfPromise = runSalesReportWorkflow({
    params: createdParams,
    step: harness.step,
    d1,
    tenantRouter: router,
  });

  // Give the workflow until it hits waitForEvent in waiting_approval.
  await new Promise((r) => setTimeout(r, 20));

  const waitingStatus = await getSalesReportStatus({
    forTenant: router(tenantMemberA),
    workflow: workflowBinding,
    tenant: tenantMemberA,
    runId: started.runId,
  });
  assert.equal(waitingStatus.status, "waiting_approval");
  assert.equal(waitingStatus.awaitingApproval, true);
  assert.equal(waitingStatus.totalRevenue, 795);
  assert.equal(waitingStatus.totalUnits, 5);
  assert.equal(waitingStatus.summary?.byMonth.length, 2);

  // Tenant isolation: Company B admin cannot read or approve Company A's report.
  await assert.rejects(
    () =>
      getSalesReportStatus({
        forTenant: router(tenantAdminB),
        workflow: workflowBinding,
        tenant: tenantAdminB,
        runId: started.runId,
      }),
    /was not found/i,
  );
  await assert.rejects(
    () =>
      approveSalesReport({
        forTenant: router(tenantAdminB),
        workflow: workflowBinding,
        tenant: tenantAdminB,
        runId: started.runId,
      }),
    /was not found/i,
  );

  // Role check: non-admin member in Company A cannot approve.
  await assert.rejects(
    () =>
      approveSalesReport({
        forTenant: router(tenantMemberA),
        workflow: workflowBinding,
        tenant: tenantMemberA,
        runId: started.runId,
      }),
    /Only a company admin/i,
  );

  // Admin approves the report, waking waitForEvent.
  const approvalRes = await approveSalesReport({
    forTenant: router(tenantAdminA),
    workflow: workflowBinding,
    tenant: tenantAdminA,
    runId: started.runId,
    note: "Verified 2026 ledger",
  });
  assert.equal(approvalRes.eventSent, true);
  assert.equal(capturedApprovalEvent.type, REPORT_APPROVAL_EVENT_TYPE);
  approvalEventResolve({
    type: capturedApprovalEvent.type,
    payload: capturedApprovalEvent.payload,
  });

  const outcome = await wfPromise;
  assert.equal(outcome.status, "published");
  assert.equal(harness.sleeps.length, 1);

  const publishedStatus = await getSalesReportStatus({
    forTenant: router(tenantMemberA),
    workflow: workflowBinding,
    tenant: tenantMemberA,
    runId: started.runId,
  });
  assert.equal(publishedStatus.status, "published");
  assert.equal(publishedStatus.finished, true);
  assert.equal(publishedStatus.approvedBy, "u-admin");
  assert.ok(publishedStatus.publishedAt);

  // Re-running with the cached durable steps does not re-execute completed step.do callbacks.
  const countBeforeReplay = harness.executedSteps.length;
  const replayOutcome = await runSalesReportWorkflow({
    params: createdParams,
    step: harness.step,
    d1,
    tenantRouter: router,
  });
  assert.equal(replayOutcome.status, "published");
  assert.equal(harness.executedSteps.length, countBeforeReplay);
});

test("authority at run time: demoting the approver between approval and publish refuses publication", async () => {
  const { state, router } = createMemoryPostgres([
    {
      orgId: "org-a",
      orderId: "ORD-010",
      orderDate: "2026-03-01",
      orderStatus: "completed",
      customerId: "CUST-01",
      customerName: "Bilal Hardware",
      productId: "SKU-POS-01",
      sku: "SKU-POS-01",
      productName: "Wireless POS Terminal",
      units: 1,
      revenue: 249,
    },
  ]);

  const memberships = [
    { userId: "u-starter", orgId: "org-a", role: "member" },
    { userId: "u-approver", orgId: "org-a", role: "admin" },
  ];
  const d1 = createFakeD1(memberships, [
    { orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" },
  ]);

  const harness = createDurableStepHarness({
    onWaitForEvent: async () => {
      // Simulate admin getting demoted AFTER sending approval event, BEFORE publish step runs!
      memberships[1].role = "member";
      return {
        type: REPORT_APPROVAL_EVENT_TYPE,
        payload: {
          approverUserId: "u-approver",
          approvedAt: "2026-12-04T00:02:00Z",
        },
      };
    },
  });

  const result = await runSalesReportWorkflow({
    params: {
      envelope: { orgId: "org-a", userId: "u-starter", requestId: "req-demote" },
      reportId: "RPT-DEMOTE01",
      reportYear: 2026,
    },
    step: harness.step,
    d1,
    tenantRouter: router,
  });

  assert.equal(result.status, "refused");
  assert.match(result.refusedReason, /admin required at publish time/i);

  const row = state.reports.get("org-a:RPT-DEMOTE01");
  assert.equal(row.status, "refused");
  assert.equal(row.published_at, null);
});

test("approval timeout marks the sales report refused without publishing", async () => {
  const { state, router } = createMemoryPostgres();
  const d1 = createFakeD1(
    [{ userId: "u-starter", orgId: "org-a", role: "admin" }],
    [{ orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" }],
  );
  const harness = createDurableStepHarness({
    onWaitForEvent: async () => {
      throw new Error("Timed out waiting for report-approval");
    },
  });

  const result = await runSalesReportWorkflow({
    params: {
      envelope: { orgId: "org-a", userId: "u-starter", requestId: "req-timeout" },
      reportId: "RPT-TMO00001",
      reportYear: 2026,
    },
    step: harness.step,
    d1,
    tenantRouter: router,
  });

  assert.equal(result.status, "refused");
  assert.match(result.refusedReason, /Approval window expired/i);
  const row = state.reports.get("org-a:RPT-TMO00001");
  assert.equal(row.status, "refused");
  assert.equal(row.current_step, "approval_timed_out");
  assert.equal(row.published_at, null);
});

test("wrangler.jsonc binds SALES_REPORT_WORKFLOW, src/index.ts exports GenerateSalesReportWorkflow, and 0010 enforces RLS", async () => {
  const wranglerSrc = await readFile(
    new URL("../wrangler.jsonc", import.meta.url),
    "utf8",
  );
  const indexSrc = await readFile(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );
  const migrationSql = await readFile(
    new URL("../db/migrations/0010_sales_reports.sql", import.meta.url),
    "utf8",
  );

  assert.match(wranglerSrc, /"binding":\s*"SALES_REPORT_WORKFLOW"/);
  assert.match(wranglerSrc, /"class_name":\s*"GenerateSalesReportWorkflow"/);
  assert.match(indexSrc, /export\s*\{\s*GenerateSalesReportWorkflow\s*\}/);
  assert.match(migrationSql, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(migrationSql, /FORCE ROW LEVEL SECURITY/i);
  assert.match(migrationSql, /REVOKE TRUNCATE ON public\.sales_reports/i);
});
