import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  PLAN_USAGE_HTML,
  RESOURCE_MIME_TYPE,
} from "../src/generated/widgets.ts";
import {
  BILLING_PLANS,
  PlanLimitError,
  assertStripeTestModeKey,
  createCheckoutSessionForCompany,
  enforcePlanAndUsageForTool,
  processStripeWebhook,
  signStripeWebhookForTest,
  verifyStripeWebhookSignature,
} from "../src/billing.ts";
import { processOrderImportBatch } from "../src/imports.ts";
import { runSalesReportWorkflow } from "../src/reports.ts";
import {
  UserStateEngine,
  createEngineCompanyUsageClient,
} from "../src/user-state.ts";

function createMemoryStorage() {
  const map = new Map();
  return {
    async get(k) {
      const v = map.get(k);
      return v === undefined ? undefined : structuredClone(v);
    },
    async put(k, v) {
      map.set(k, structuredClone(v));
    },
    async delete(k) {
      return map.delete(k);
    },
    async getAlarm() {
      return null;
    },
    async setAlarm() {},
    async deleteAlarm() {},
  };
}

function createBillingMemoryDb() {
  const state = {
    plans: new Map(
      Object.values(BILLING_PLANS).map((p) => [p.planId, { ...p }]),
    ),
    companyBilling: new Map(),
    checkoutSessions: new Map(),
    webhookEvents: new Set(),
    orders: [],
    imports: new Map(),
    importRows: new Map(),
    reports: new Map(),
  };

  const runnerForOrg = (orgId) => async (fn) =>
    fn({
      async query(sql, params = []) {
        if (/FROM public\.company_billing cb/i.test(sql) && /bp\.name/i.test(sql)) {
          const id = params[0] ?? orgId;
          const row = state.companyBilling.get(id);
          if (!row) return [];
          const plan = state.plans.get(row.plan_id);
          return [
            {
              ...row,
              name: plan.name,
              monthly_price_cents: plan.monthlyPriceCents,
              monthly_tool_limit: plan.monthlyToolLimit,
              allow_bulk_import: plan.allowBulkImport,
              allow_annual_reports: plan.allowAnnualReports,
            },
          ];
        }
        if (/FROM public\.company_billing cb/i.test(sql)) {
          const id = params[0] ?? orgId;
          const row = state.companyBilling.get(id);
          if (!row) return [];
          const plan = state.plans.get(row.plan_id);
          return [
            {
              billing_status: row.billing_status,
              allow_bulk_import: plan.allowBulkImport,
              allow_annual_reports: plan.allowAnnualReports,
            },
          ];
        }
        if (/INSERT INTO public\.stripe_checkout_sessions/i.test(sql)) {
          const [session_id, rowOrg, initiated_by_user_id, target_plan_id, checkout_url] =
            params;
          state.checkoutSessions.set(session_id, {
            session_id,
            org_id: rowOrg,
            initiated_by_user_id,
            target_plan_id,
            checkout_url,
            status: "open",
          });
          return [];
        }
        if (/UPDATE public\.stripe_checkout_sessions/i.test(sql)) {
          const [rowOrg, session_id] = params;
          const s = state.checkoutSessions.get(session_id);
          if (!s || s.org_id !== rowOrg) return [];
          s.status = "complete";
          return [{ target_plan_id: s.target_plan_id }];
        }
        if (/INSERT INTO public\.stripe_webhook_events/i.test(sql)) {
          const [event_id] = params;
          if (state.webhookEvents.has(event_id)) return [];
          state.webhookEvents.add(event_id);
          return [{ event_id }];
        }
        if (/INSERT INTO public\.company_billing/i.test(sql)) {
          const [rowOrg, plan_id, billing_status, stripe_customer_id, stripe_subscription_id, last_event_created] =
            params;
          const prev = state.companyBilling.get(rowOrg);
          state.companyBilling.set(rowOrg, {
            org_id: rowOrg,
            plan_id,
            billing_status,
            stripe_customer_id: stripe_customer_id ?? prev?.stripe_customer_id ?? null,
            stripe_subscription_id:
              stripe_subscription_id ?? prev?.stripe_subscription_id ?? null,
            last_event_created: Math.max(prev?.last_event_created ?? 0, last_event_created),
          });
          return [];
        }
        if (/UPDATE public\.imports/i.test(sql)) {
          const [rowOrg, importId, reason] = params;
          const imp = state.imports.get(`${rowOrg}:${importId}`);
          if (imp) {
            imp.status = "refused";
            imp.refused_reason = reason;
          }
          return [];
        }
        if (/FROM public\.imports/i.test(sql)) {
          const [rowOrg, importId] = params;
          const imp = state.imports.get(`${rowOrg}:${importId}`);
          return imp ? [imp] : [];
        }
        if (/UPDATE public\.sales_reports/i.test(sql)) {
          const [rowOrg, reportId, arg2] = params;
          const rep = state.reports.get(`${rowOrg}:${reportId}`);
          if (rep && /SET status = 'refused'/i.test(sql)) {
            rep.status = "refused";
            rep.refused_reason = arg2;
          }
          return [];
        }
        return [];
      },
    });

  return { state, runnerForOrg };
}

test("attack 1: non-admin member attempting upgrade_plan checkout is refused (403)", async () => {
  const { runnerForOrg } = createBillingMemoryDb();

  await assert.rejects(
    () =>
      createCheckoutSessionForCompany({
        forTenant: runnerForOrg("org-alpha"),
        tenant: { orgId: "org-alpha", userId: "member-1", role: "member" },
        targetPlanId: "pro",
        publicBaseUrl: "https://learn-mcp-step-20.ubaid-raza.workers.dev",
      }),
    /Forbidden \(403\)/,
  );

  assert.throws(() => assertStripeTestModeKey("sk_live_danger"), /test mode/i);
});

test("attack 2, 3 & 4: webhook trusts stored Checkout org_id (ignores spoofed metadata), deduplicates events, and drops stale events", async () => {
  const { state, runnerForOrg } = createBillingMemoryDb();
  const webhookSecret = "whsec_test_step20_signing_secret_32bytes";

  const checkout = await createCheckoutSessionForCompany({
    forTenant: runnerForOrg("org-alpha"),
    tenant: { orgId: "org-alpha", userId: "admin-alpha", role: "admin" },
    targetPlanId: "team",
    publicBaseUrl: "https://learn-mcp-step-20.ubaid-raza.workers.dev",
  });

  // Spoofed webhook puts org-beta in metadata, while session.id belongs to org-alpha!
  const completedEvent = JSON.stringify({
    id: "evt_upgrade_100",
    type: "checkout.session.completed",
    created: 2000,
    livemode: false,
    data: {
      object: {
        id: checkout.sessionId,
        customer: "cus_alpha_1",
        subscription: "sub_alpha_1",
        metadata: { orgId: "org-beta" },
      },
    },
  });
  const sig1 = await signStripeWebhookForTest(completedEvent, webhookSecret, 2005);

  const resolveOrgFromServerRecord = async ({ sessionId, subscriptionId }) => {
    if (sessionId) {
      return state.checkoutSessions.get(sessionId)?.org_id ?? null;
    }
    if (subscriptionId) {
      for (const row of state.companyBilling.values()) {
        if (row.stripe_subscription_id === subscriptionId) return row.org_id;
      }
    }
    return null;
  };

  // Tampered signature MUST fail
  assert.equal(
    await verifyStripeWebhookSignature({
      rawBody: completedEvent,
      signatureHeader: "t=2005,v1=deadbeef",
      webhookSecret,
      nowSeconds: 2005,
    }),
    false,
  );

  const first = await processStripeWebhook({
    rawBody: completedEvent,
    signatureHeader: sig1,
    webhookSecret,
    resolveOrgFromServerRecord,
    forTenantByOrgId: runnerForOrg,
    nowSeconds: 2005,
  });
  assert.equal(first.outcome, "updated");
  assert.equal(first.orgId, "org-alpha");
  assert.equal(first.planId, "team");
  // org-beta MUST remain untouched despite spoofed metadata!
  assert.equal(state.companyBilling.get("org-beta"), undefined);

  // Attack 3: exact duplicate Stripe event delivery is idempotent
  const dup = await processStripeWebhook({
    rawBody: completedEvent,
    signatureHeader: sig1,
    webhookSecret,
    resolveOrgFromServerRecord,
    forTenantByOrgId: runnerForOrg,
    nowSeconds: 2005,
  });
  assert.equal(dup.outcome, "duplicate_ignored");

  // Attack 4: out-of-order older event (created: 1500 < 2000) does not downgrade or undo newer update
  const staleCancel = JSON.stringify({
    id: "evt_stale_99",
    type: "customer.subscription.deleted",
    created: 1500,
    livemode: false,
    data: {
      object: {
        id: "sub_alpha_1",
        customer: "cus_alpha_1",
      },
    },
  });
  const staleSig = await signStripeWebhookForTest(staleCancel, webhookSecret, 2006);
  const staleRes = await processStripeWebhook({
    rawBody: staleCancel,
    signatureHeader: staleSig,
    webhookSecret,
    resolveOrgFromServerRecord,
    forTenantByOrgId: runnerForOrg,
    nowSeconds: 2006,
  });
  assert.equal(staleRes.outcome, "stale_event_ignored");
  assert.equal(state.companyBilling.get("org-alpha").plan_id, "team");
});

test("attack 5: 20 concurrent calls in company Durable Object cannot pass the plan usage limit and stay isolated per company", async () => {
  const { runnerForOrg } = createBillingMemoryDb();
  const engineA = new UserStateEngine(createMemoryStorage());
  const engineB = new UserStateEngine(createMemoryStorage());
  const usageA = createEngineCompanyUsageClient("org-limit-a", engineA);
  const usageB = createEngineCompanyUsageClient("org-limit-b", engineB);

  assert.equal(usageA.objectName, "org:org-limit-a:company");
  assert.equal(usageB.objectName, "org:org-limit-b:company");

  // Pre-seed 15 calls used on Free plan (limit 25), then fire 20 concurrent calls at once!
  for (let i = 0; i < 15; i += 1) {
    await enforcePlanAndUsageForTool({
      forTenant: runnerForOrg("org-limit-a"),
      usageClient: usageA,
      orgId: "org-limit-a",
      toolName: "list_orders",
      publicBaseUrl: "https://learn-mcp-step-20.ubaid-raza.workers.dev",
    });
  }

  const results = await Promise.allSettled(
    Array.from({ length: 20 }, () =>
      enforcePlanAndUsageForTool({
        forTenant: runnerForOrg("org-limit-a"),
        usageClient: usageA,
        orgId: "org-limit-a",
        toolName: "list_orders",
        publicBaseUrl: "https://learn-mcp-step-20.ubaid-raza.workers.dev",
      }),
    ),
  );

  const okCount = results.filter((r) => r.status === "fulfilled").length;
  const blockedCount = results.filter(
    (r) => r.status === "rejected" && r.reason instanceof PlanLimitError,
  ).length;

  assert.equal(okCount, 10, "Exactly 10 remaining slots (15 + 10 = 25) must succeed");
  assert.equal(blockedCount, 10, "Remaining 10 concurrent calls must fail with PlanLimitError");

  // Company B usage MUST remain untouched at 0 -> next call allowed cleanly!
  const bCheck = await enforcePlanAndUsageForTool({
    forTenant: runnerForOrg("org-limit-b"),
    usageClient: usageB,
    orgId: "org-limit-b",
    toolName: "list_orders",
    publicBaseUrl: "https://learn-mcp-step-20.ubaid-raza.workers.dev",
  });
  assert.equal(bCheck.usage.used, 1);
});

test("attack 6: canceling subscription mid-run stops queued bulk imports and report workflows before completion", async () => {
  const { state, runnerForOrg } = createBillingMemoryDb();
  state.companyBilling.set("org-cancel", {
    org_id: "org-cancel",
    plan_id: "free",
    billing_status: "canceled",
    last_event_created: 5000,
  });
  state.imports.set("org-cancel:IMP-1", {
    import_id: "IMP-1",
    user_id: "u-admin",
    status: "queued",
    total_rows: 1,
  });

  const d1Mock = {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...v) {
          args = v;
          return stmt;
        },
        async first() {
          if (/FROM member/i.test(sql)) {
            return { role: "admin", email: "admin@cancel.test", tier: "shared", databaseBinding: "HYPERDRIVE" };
          }
          if (/FROM tenants/i.test(sql)) {
            return { tier: "shared", databaseBinding: "HYPERDRIVE" };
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

  let acked = false;
  const outcomes = await processOrderImportBatch({
    batch: {
      messages: [
        {
          body: {
            envelope: { orgId: "org-cancel", userId: "u-admin", requestId: "req-imp-1" },
            importId: "IMP-1",
            batchIndex: 0,
            totalBatches: 1,
            rows: [
              {
                rowNumber: 1,
                customerId: "CUST-1",
                orderDate: "2026-12-01",
                productId: "P-1",
                quantityRaw: "2",
              },
            ],
          },
          ack() {
            acked = true;
          },
          retry() {},
        },
      ],
    },
    d1: d1Mock,
    tenantRouter: (t) => runnerForOrg(t.orgId),
  });

  assert.equal(acked, true);
  assert.equal(outcomes[0].action, "refused");
  assert.equal(state.imports.get("org-cancel:IMP-1").status, "refused");
  assert.match(state.imports.get("org-cancel:IMP-1").refused_reason, /canceled/i);

  // Also test Workflow publish step stops when subscription canceled before publish
  state.reports.set("org-cancel:REP-1", { status: "waiting_approval" });
  const fakeStep = {
    async do(name, _cfgOrFn, maybeFn) {
      const fn = typeof _cfgOrFn === "function" ? _cfgOrFn : maybeFn;
      if (name === "init-report") return { allowed: true, cancelled: false, requiresConfirmation: false };
      if (name === "compute-summary") {
        return {
          cancelled: false,
          summary: {
            year: 2026,
            totals: { totalOrders: 1, completedOrders: 1, totalUnits: 1, totalRevenue: 100 },
            byMonth: [],
            byProduct: [],
            byCustomer: [],
          },
        };
      }
      return fn();
    },
    async sleep() {},
    async waitForEvent() {
      return {
        payload: { approverUserId: "u-admin", approvedAt: new Date().toISOString() },
      };
    },
  };

  const wfOut = await runSalesReportWorkflow({
    params: {
      envelope: { orgId: "org-cancel", userId: "u-admin", requestId: "req-wf-1" },
      reportId: "REP-1",
      reportYear: 2026,
      requireAdminApproval: true,
    },
    step: fakeStep,
    d1: d1Mock,
    tenantRouter: (t) => runnerForOrg(t.orgId),
  });

  assert.equal(wfOut.status, "refused");
  assert.match(wfOut.refusedReason, /canceled/i);
});

test("PlanUsage widget and DISTRIBUTION.md meet MCP directory requirements without in-chat checkout", async () => {
  assert.equal(RESOURCE_MIME_TYPE, "text/html;profile=mcp-app");
  assert.ok(PLAN_USAGE_HTML.startsWith("<!doctype html>"));
  assert.doesNotMatch(PLAN_USAGE_HTML, /window\.openai/i);
  const planWidgetSrc = await readFile(
    new URL("../widgets/src/plan-usage.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(planWidgetSrc, /<input|cardNumber|cvv/i);
  assert.match(planWidgetSrc, /openLink/);

  const distMd = await readFile(
    new URL("../DISTRIBUTION.md", import.meta.url),
    "utf8",
  );
  assert.match(distMd, /Privacy Policy/i);
  assert.match(distMd, /Terms of Service/i);
  assert.match(distMd, /Reviewer Account/i);

  const mig14 = await readFile(
    new URL("../db/migrations/0014_billing_plans_and_stripe.sql", import.meta.url),
    "utf8",
  );
  assert.match(mig14, /FORCE ROW LEVEL SECURITY/i);
  assert.match(mig14, /resolve_org_for_stripe_webhook/i);
});
