import {
  inputRequired,
  type CallToolResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { TenantRunner } from "./db.ts";
import { RecoverableToolError, type QueryExecutor } from "./sales-queries.ts";
import { clientSupportsElicitation } from "./security.ts";
import type { TenantContext } from "./tenant.ts";
import type { CompanyUsageClient } from "./user-state.ts";

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export interface BillingPlanSpec {
  planId: PlanId;
  name: string;
  monthlyPriceCents: number;
  monthlyToolLimit: number;
  allowBulkImport: boolean;
  allowAnnualReports: boolean;
}

export const BILLING_PLANS: Record<PlanId, BillingPlanSpec> = {
  free: {
    planId: "free",
    name: "Starter Free",
    monthlyPriceCents: 0,
    monthlyToolLimit: 25,
    allowBulkImport: false,
    allowAnnualReports: false,
  },
  pro: {
    planId: "pro",
    name: "Growth Pro",
    monthlyPriceCents: 2900,
    monthlyToolLimit: 1000,
    allowBulkImport: true,
    allowAnnualReports: true,
  },
  team: {
    planId: "team",
    name: "Scale Team",
    monthlyPriceCents: 9900,
    monthlyToolLimit: 10000,
    allowBulkImport: true,
    allowAnnualReports: true,
  },
};

export interface CompanyBillingState {
  orgId: string;
  planId: PlanId;
  planName: string;
  billingStatus: "active" | "past_due" | "canceled";
  monthlyPriceCents: number;
  monthlyToolLimit: number;
  allowBulkImport: boolean;
  allowAnnualReports: boolean;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastEventCreated: number;
}

export interface StripeEnvConfig {
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  priceIdPro?: string;
  priceIdTeam?: string;
}

export const BILLING_EXEMPT_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);

export const HIGH_QUOTA_SHARE_TOOLS: Record<
  string,
  { weight: number; description: string }
> = {
  bulk_import_orders: {
    weight: 5,
    description: "Bulk order import enqueues multiple warehouse batches (uses 5 monthly quota units).",
  },
  start_sales_report: {
    weight: 5,
    description: "Durable annual sales report scans full-year Neon history (uses 5 monthly quota units).",
  },
  generate_sales_report: {
    weight: 5,
    description: "Durable annual sales report scans full-year Neon history (uses 5 monthly quota units).",
  },
};

export class PlanLimitError extends RecoverableToolError {
  readonly code = "plan_limit_reached";

  constructor(message: string) {
    super(message);
    this.name = "PlanLimitError";
  }
}

export function getCurrentBillingMonthKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function assertStripeTestModeKey(secretKey?: string): void {
  if (!secretKey) return;
  const trimmed = secretKey.trim();
  if (/^(sk|rk)_live_/i.test(trimmed)) {
    throw new Error(
      "Refusing live Stripe API key in bootcamp server: Stripe must run in test mode (sk_test_...) only.",
    );
  }
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Verifies Stripe's `Stripe-Signature: t=...,v1=...` webhook HMAC-SHA256 header
 * using constant-time digest comparison and a 300-second replay window.
 */
export async function verifyStripeWebhookSignature(options: {
  rawBody: string;
  signatureHeader: string | null;
  webhookSecret: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): Promise<boolean> {
  if (!options.signatureHeader || !options.webhookSecret) {
    return false;
  }

  const pairs = options.signatureHeader
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  let timestamp = 0;
  const v1Sigs: string[] = [];
  for (const part of pairs) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t") {
      timestamp = Number(v);
    } else if (k === "v1") {
      v1Sigs.push(v.toLowerCase());
    }
  }

  if (!Number.isFinite(timestamp) || timestamp <= 0 || v1Sigs.length === 0) {
    return false;
  }

  const nowSec = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? 300;
  if (Math.abs(nowSec - timestamp) > tolerance) {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(options.webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedPayload = `${timestamp}.${options.rawBody}`;
  const signatureBytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(signedPayload)),
  );
  const expectedHex = Array.from(signatureBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return v1Sigs.some((sig) => constantTimeHexEqual(sig, expectedHex));
}

export async function signStripeWebhookForTest(
  rawBody: string,
  webhookSecret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(`${timestampSeconds}.${rawBody}`),
    ),
  );
  const hex = Array.from(sig)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestampSeconds},v1=${hex}`;
}

export async function getCompanyBillingState(
  db: QueryExecutor,
  orgId: string,
): Promise<CompanyBillingState> {
  const rows = await db.query<{
    plan_id: string;
    name: string;
    billing_status: string;
    monthly_price_cents: number;
    monthly_tool_limit: number;
    allow_bulk_import: boolean;
    allow_annual_reports: boolean;
    stripe_customer_id: string | null;
    stripe_subscription_id: string | null;
    last_event_created: number;
  }>(
    `SELECT
       cb.plan_id,
       bp.name,
       cb.billing_status,
       bp.monthly_price_cents,
       bp.monthly_tool_limit,
       bp.allow_bulk_import,
       bp.allow_annual_reports,
       cb.stripe_customer_id,
       cb.stripe_subscription_id,
       cb.last_event_created::int AS last_event_created
     FROM public.company_billing cb
     INNER JOIN public.billing_plans bp ON bp.plan_id = cb.plan_id
     WHERE cb.org_id = $1
     LIMIT 1`,
    [orgId],
  );

  const row = rows[0];
  if (!row) {
    const free = BILLING_PLANS.free;
    return {
      orgId,
      planId: free.planId,
      planName: free.name,
      billingStatus: "active",
      monthlyPriceCents: free.monthlyPriceCents,
      monthlyToolLimit: free.monthlyToolLimit,
      allowBulkImport: free.allowBulkImport,
      allowAnnualReports: free.allowAnnualReports,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      lastEventCreated: 0,
    };
  }

  const planId: PlanId =
    row.plan_id === "team" ? "team" : row.plan_id === "pro" ? "pro" : "free";
  const billingStatus =
    row.billing_status === "past_due"
      ? "past_due"
      : row.billing_status === "canceled"
        ? "canceled"
        : "active";

  return {
    orgId,
    planId,
    planName: row.name,
    billingStatus,
    monthlyPriceCents: Number(row.monthly_price_cents),
    monthlyToolLimit: Number(row.monthly_tool_limit),
    allowBulkImport: Boolean(row.allow_bulk_import),
    allowAnnualReports: Boolean(row.allow_annual_reports),
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    lastEventCreated: Number(row.last_event_created ?? 0),
  };
}

export async function createCheckoutSessionForCompany(options: {
  forTenant: TenantRunner;
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">;
  targetPlanId: "pro" | "team";
  publicBaseUrl: string;
  stripe?: StripeEnvConfig;
  fetchImpl?: typeof fetch;
}): Promise<{
  sessionId: string;
  checkoutUrl: string;
  targetPlanId: "pro" | "team";
  mode: "stripe_test_api" | "stripe_test_simulated";
}> {
  if (options.tenant.role !== "admin") {
    throw new RecoverableToolError(
      "Forbidden (403): only a company owner or admin can upgrade the billing plan.",
    );
  }

  assertStripeTestModeKey(options.stripe?.stripeSecretKey);

  const priceId =
    options.targetPlanId === "team"
      ? options.stripe?.priceIdTeam
      : options.stripe?.priceIdPro;

  let sessionId = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
  let checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}?prefilled_plan=${options.targetPlanId}`;
  let mode: "stripe_test_api" | "stripe_test_simulated" = "stripe_test_simulated";

  if (options.stripe?.stripeSecretKey && priceId) {
    const fetchFn = options.fetchImpl ?? fetch;
    const form = new URLSearchParams({
      mode: "subscription",
      "line_items[0][price]": priceId,
      "line_items[0][quantity]": "1",
      success_url: `${options.publicBaseUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${options.publicBaseUrl}/billing/cancel`,
      client_reference_id: options.tenant.orgId,
    });
    const res = await fetchFn("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.stripe.stripeSecretKey}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const data = (await res.json()) as {
      id?: string;
      url?: string;
      error?: { message?: string };
    };
    if (!res.ok || !data.id || !data.url) {
      throw new RecoverableToolError(
        `Unable to create Stripe Checkout session: ${data.error?.message ?? res.status}`,
      );
    }
    sessionId = data.id;
    checkoutUrl = data.url;
    mode = "stripe_test_api";
  }

  await options.forTenant((tx) =>
    tx.query(
      `INSERT INTO public.stripe_checkout_sessions (
         session_id, org_id, initiated_by_user_id, target_plan_id, checkout_url, status
       ) VALUES ($1, $2, $3, $4, $5, 'open')`,
      [
        sessionId,
        options.tenant.orgId,
        options.tenant.userId,
        options.targetPlanId,
        checkoutUrl,
      ],
    ),
  );

  return {
    sessionId,
    checkoutUrl,
    targetPlanId: options.targetPlanId,
    mode,
  };
}

export interface StripeWebhookEventLike {
  id: string;
  type: string;
  created: number;
  livemode?: boolean;
  data: {
    object: {
      id?: string;
      customer?: string;
      subscription?: string;
      status?: string;
      metadata?: Record<string, unknown>;
    };
  };
}

export async function processStripeWebhook(options: {
  rawBody: string;
  signatureHeader: string | null;
  webhookSecret: string;
  resolveOrgFromServerRecord: (lookup: {
    sessionId?: string;
    subscriptionId?: string;
    customerId?: string;
  }) => Promise<string | null>;
  forTenantByOrgId: (orgId: string) => TenantRunner;
  nowSeconds?: number;
}): Promise<{
  handled: boolean;
  outcome:
    | "updated"
    | "duplicate_ignored"
    | "stale_event_ignored"
    | "unmapped_ignored"
    | "unsupported_type";
  orgId?: string;
  planId?: PlanId;
}> {
  const sigValid = await verifyStripeWebhookSignature({
    rawBody: options.rawBody,
    signatureHeader: options.signatureHeader,
    webhookSecret: options.webhookSecret,
    nowSeconds: options.nowSeconds,
  });
  if (!sigValid) {
    throw new Error("Invalid Stripe webhook signature.");
  }

  const event = JSON.parse(options.rawBody) as StripeWebhookEventLike;
  if (event.livemode === true) {
    throw new Error("Live Stripe events are disabled in test-mode deployment.");
  }

  if (
    event.type !== "checkout.session.completed" &&
    event.type !== "customer.subscription.updated" &&
    event.type !== "customer.subscription.deleted"
  ) {
    return { handled: false, outcome: "unsupported_type" };
  }

  const obj = event.data?.object ?? {};
  const sessionId =
    event.type === "checkout.session.completed" ? obj.id : undefined;
  const subscriptionId =
    event.type === "checkout.session.completed"
      ? obj.subscription
      : obj.id ?? obj.subscription;
  const customerId = obj.customer;

  // NEVER inspect obj.metadata.orgId — resolve strictly from stored server records.
  const orgId = await options.resolveOrgFromServerRecord({
    sessionId,
    subscriptionId,
    customerId,
  });

  if (!orgId) {
    return { handled: false, outcome: "unmapped_ignored" };
  }

  return options.forTenantByOrgId(orgId)(async (tx) => {
    const insertedEvent = await tx.query<{ event_id: string }>(
      `INSERT INTO public.stripe_webhook_events (
         event_id, org_id, event_type, stripe_created
       ) VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [event.id, orgId, event.type, event.created],
    );

    if (insertedEvent.length === 0) {
      return { handled: true, outcome: "duplicate_ignored" as const, orgId };
    }

    const current = await getCompanyBillingState(tx, orgId);
    if (event.created < current.lastEventCreated) {
      return {
        handled: true,
        outcome: "stale_event_ignored" as const,
        orgId,
        planId: current.planId,
      };
    }

    let nextPlan: PlanId = current.planId;
    let nextStatus: "active" | "past_due" | "canceled" = current.billingStatus;

    if (event.type === "checkout.session.completed" && sessionId) {
      const sessionRows = await tx.query<{ target_plan_id: string }>(
        `UPDATE public.stripe_checkout_sessions
         SET status = 'complete'
         WHERE org_id = $1 AND session_id = $2
         RETURNING target_plan_id`,
        [orgId, sessionId],
      );
      const target = sessionRows[0]?.target_plan_id;
      nextPlan = target === "team" ? "team" : "pro";
      nextStatus = "active";
    } else if (event.type === "customer.subscription.deleted") {
      nextPlan = "free";
      nextStatus = "canceled";
    } else if (event.type === "customer.subscription.updated") {
      if (obj.status === "canceled" || obj.status === "unpaid") {
        nextPlan = "free";
        nextStatus = "canceled";
      } else if (obj.status === "past_due") {
        nextStatus = "past_due";
      } else {
        nextStatus = "active";
      }
    }

    await tx.query(
      `INSERT INTO public.company_billing (
         org_id, plan_id, billing_status, stripe_customer_id, stripe_subscription_id, last_event_created, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (org_id) DO UPDATE SET
         plan_id = EXCLUDED.plan_id,
         billing_status = EXCLUDED.billing_status,
         stripe_customer_id = coalesce(EXCLUDED.stripe_customer_id, public.company_billing.stripe_customer_id),
         stripe_subscription_id = coalesce(EXCLUDED.stripe_subscription_id, public.company_billing.stripe_subscription_id),
         last_event_created = GREATEST(public.company_billing.last_event_created, EXCLUDED.last_event_created),
         updated_at = now()`,
      [
        orgId,
        nextPlan,
        nextStatus,
        customerId ?? null,
        subscriptionId ?? null,
        event.created,
      ],
    );

    return {
      handled: true,
      outcome: "updated" as const,
      orgId,
      planId: nextPlan,
    };
  });
}

export async function buildUpgradeElicitationOrLink(options: {
  server: McpServer;
  ctx: ServerContext;
  targetPlanId: "pro" | "team";
  checkoutUrl: string;
  sessionId: string;
}): Promise<ReturnType<typeof inputRequired> | CallToolResult> {
  if (clientSupportsElicitation(options.server, options.ctx)) {
    return inputRequired({
      inputRequests: {
        stripeCheckout: inputRequired.elicitUrl({
          message: `Complete your Stockroom ${options.targetPlanId.toUpperCase()} upgrade securely on Stripe Checkout (outside chat).`,
          url: options.checkoutUrl,
        }),
      },
    });
  }

  return {
    content: [
      {
        type: "text",
        text: `Open this Stripe Checkout link outside the chat to upgrade to ${options.targetPlanId.toUpperCase()}: ${options.checkoutUrl}\n(Your plan updates automatically once Stripe confirms payment via webhook.)`,
      },
    ],
    structuredContent: {
      targetPlanId: options.targetPlanId,
      sessionId: options.sessionId,
      checkoutUrl: options.checkoutUrl,
      status: "awaiting_stripe_webhook",
    },
  };
}

/**
 * Intercepts McpServer.registerTool to enforce company plan feature gates and
 * atomic Durable Object monthly quota limits on every tool call (server-side).
 */
export function installBillingEnforcement(
  server: McpServer,
  deps: {
    forTenant: TenantRunner;
    usageClient: CompanyUsageClient;
    orgId: string;
    publicBaseUrl: string;
  },
): void {
  const originalRegisterTool = server.registerTool.bind(server);

  server.registerTool = ((
    name: string,
    config: unknown,
    handler: (...args: unknown[]) => Promise<unknown>,
  ) => {
    if (BILLING_EXEMPT_TOOLS.has(name)) {
      return (
        originalRegisterTool as (
          name: string,
          config: unknown,
          cb: (...args: unknown[]) => Promise<unknown>,
        ) => unknown
      )(name, config, handler);
    }

    const wrapped = async (...args: unknown[]) => {
      try {
        await enforcePlanAndUsageForTool({
          forTenant: deps.forTenant,
          usageClient: deps.usageClient,
          orgId: deps.orgId,
          toolName: name,
          publicBaseUrl: deps.publicBaseUrl,
        });
      } catch (error) {
        if (error instanceof PlanLimitError) {
          return {
            isError: true,
            content: [{ type: "text", text: error.message }],
          };
        }
        throw error;
      }
      return handler(...args);
    };

    return (
      originalRegisterTool as (
        name: string,
        config: unknown,
        cb: (...args: unknown[]) => Promise<unknown>,
      ) => unknown
    )(name, config, wrapped);
  }) as McpServer["registerTool"];
}

export async function enforcePlanAndUsageForTool(options: {
  forTenant: TenantRunner;
  usageClient: CompanyUsageClient;
  orgId: string;
  toolName: string;
  publicBaseUrl: string;
  now?: Date;
}): Promise<{ billing: CompanyBillingState; usage: { used: number; limit: number; remaining: number } }> {
  const billing = await options.forTenant((tx) =>
    getCompanyBillingState(tx, options.orgId),
  );

  if (options.toolName === "bulk_import_orders" && !billing.allowBulkImport) {
    throw new PlanLimitError(
      `Plan limit: 'bulk_import_orders' requires the Pro or Team plan (current plan: ${billing.planName}). Ask an admin to run upgrade_plan or visit ${options.publicBaseUrl}/billing/upgrade.`,
    );
  }

  if (
    (options.toolName === "start_sales_report" ||
      options.toolName === "generate_sales_report") &&
    !billing.allowAnnualReports
  ) {
    throw new PlanLimitError(
      `Plan limit: durable annual reports require the Pro or Team plan (current plan: ${billing.planName}). Ask an admin to run upgrade_plan or visit ${options.publicBaseUrl}/billing/upgrade.`,
    );
  }

  const weight = HIGH_QUOTA_SHARE_TOOLS[options.toolName]?.weight ?? 1;
  const monthKey = getCurrentBillingMonthKey(options.now);
  const usage = await options.usageClient.consumeUsage({
    monthKey,
    limit: billing.monthlyToolLimit,
    weight,
  });

  if (!usage.allowed) {
    throw new PlanLimitError(
      `Monthly usage limit reached for ${billing.planName} (${usage.used}/${usage.limit} units used in ${monthKey}). Ask a company admin to call upgrade_plan (opens Stripe Checkout outside chat) or visit ${options.publicBaseUrl}/billing/upgrade.`,
    );
  }

  return {
    billing,
    usage: {
      used: usage.used,
      limit: usage.limit,
      remaining: usage.remaining,
    },
  };
}
