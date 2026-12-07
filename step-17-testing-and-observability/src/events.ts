import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantRunner } from "./db.ts";
import { resolveEnvelopeTenant, type SalesReportWorkflowBindingLike } from "./reports.ts";
import { RecoverableToolError } from "./sales-queries.ts";
import { startReportTask } from "./tasks.ts";
import {
  createTenantEnvelope,
  tenantEnvelopeSchema,
  type D1DatabaseLike,
  type TenantContext,
} from "./tenant.ts";
import type {
  DomainEventType,
  EventDeliveryMode,
  UserStateClient,
} from "./user-state.ts";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const DOMAIN_EVENT_TYPES = [
  "order.created",
  "sales.threshold_reached",
] as const satisfies readonly DomainEventType[];

export const DEFAULT_MONTHLY_SALES_THRESHOLD = 1000;

/**
 * Domain event emitted when a completed order is committed to Neon.
 * Intentionally carries only IDs, display name, count, total, and date — never emails, phones, or addresses.
 */
export const orderCreatedEventPayloadSchema = z.object({
  orderId: z.string().min(1).max(64),
  orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  customerId: z.string().min(1).max(64),
  customerName: z.string().min(1).max(120),
  itemCount: z.number().int().min(1),
  orderTotal: z.number().nonnegative(),
  currency: z.string().min(1).max(10).default("USD"),
});

/**
 * Domain event emitted once per month/threshold crossing when completed company revenue reaches the subscriber's threshold.
 * Carries month key, live revenue total, configured threshold, and suggested workflow action.
 */
export const salesThresholdReachedEventPayloadSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  totalRevenue: z.number().nonnegative(),
  threshold: z.number().positive(),
  orderId: z.string().min(1).max(64).optional(),
  currency: z.string().min(1).max(10).default("USD"),
  suggestedAction: z.literal("generate_sales_report"),
});

export const domainEventQueueMessageSchema = z.object({
  kind: z.literal("domain_event"),
  eventId: z.string().min(1).max(128),
  eventType: z.enum(DOMAIN_EVENT_TYPES),
  occurredAt: z.string().min(1).max(64),
  envelope: tenantEnvelopeSchema,
  payload: z.record(z.string(), z.unknown()),
});

export type DomainEventQueueMessage = z.infer<
  typeof domainEventQueueMessageSchema
>;

export interface EventsQueueLike {
  send(message: DomainEventQueueMessage): Promise<unknown>;
}

export interface EventRecordView {
  eventId: string;
  eventType: DomainEventType;
  occurredAt: string;
  payload: Record<string, unknown>;
}

export interface SubscriberRow {
  user_id: string;
  event_types: string[];
  delivery_mode: EventDeliveryMode;
  webhook_url: string | null;
  monthly_threshold: number;
  updated_at: string;
}

function sanitizeDisplayText(raw: string, maxLen = 120): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function validateWebhookUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RecoverableToolError("webhookUrl must be a valid HTTPS URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new RecoverableToolError("webhookUrl must use the https:// scheme.");
  }
  return parsed.toString();
}

export async function enqueueOrderCreatedEvent(options: {
  queue?: EventsQueueLike;
  tenant: TenantContext;
  requestId?: string;
  order: {
    orderId: string;
    orderDate: string;
    customerId: string;
    customerName: string;
    itemCount: number;
    orderTotal: number;
    currency?: string;
  };
}): Promise<{ queued: boolean; eventId: string }> {
  const eventId = `EVT-ORD-${options.order.orderId}`;
  if (!options.queue) {
    return { queued: false, eventId };
  }

  const envelope = createTenantEnvelope(options.tenant, options.requestId);
  const payload = orderCreatedEventPayloadSchema.parse({
    orderId: options.order.orderId,
    orderDate: options.order.orderDate,
    customerId: options.order.customerId,
    customerName: sanitizeDisplayText(options.order.customerName, 120),
    itemCount: options.order.itemCount,
    orderTotal: options.order.orderTotal,
    currency: options.order.currency ?? "USD",
  });

  await options.queue.send({
    kind: "domain_event",
    eventId,
    eventType: "order.created",
    occurredAt: new Date().toISOString(),
    envelope,
    payload,
  });

  return { queued: true, eventId };
}

export async function subscribeUserToEvents(options: {
  forTenant: TenantRunner;
  userState: UserStateClient;
  tenant: TenantContext;
  eventTypes: DomainEventType[];
  deliveryMode: EventDeliveryMode;
  monthlyThreshold?: number;
  webhookUrl?: string;
}) {
  const uniqueTypes = Array.from(new Set(options.eventTypes));
  if (uniqueTypes.length === 0) {
    throw new RecoverableToolError(
      "Select at least one event type (order.created or sales.threshold_reached).",
    );
  }

  const webhookUrl = validateWebhookUrl(options.webhookUrl);
  if (options.deliveryMode === "webhook" && !webhookUrl) {
    throw new RecoverableToolError(
      "webhookUrl is required when deliveryMode is 'webhook'.",
    );
  }

  const threshold = Number(
    options.monthlyThreshold ?? DEFAULT_MONTHLY_SALES_THRESHOLD,
  );
  if (!Number.isFinite(threshold) || threshold <= 0) {
    throw new RecoverableToolError("monthlyThreshold must be a positive number.");
  }

  const doSaved = options.userState.setEventSubscription
    ? await options.userState.setEventSubscription({
        subscribedTypes: uniqueTypes,
        deliveryMode: options.deliveryMode,
        ...(webhookUrl ? { webhookUrl } : {}),
        monthlyThreshold: threshold,
      })
    : {
        subscribedTypes: uniqueTypes,
        deliveryMode: options.deliveryMode,
        ...(webhookUrl ? { webhookUrl } : {}),
        monthlyThreshold: threshold,
        updatedAt: new Date().toISOString(),
      };

  await options.forTenant((tx) =>
    tx.query(
      `INSERT INTO public.event_subscriptions (
         org_id, user_id, event_types, delivery_mode, webhook_url, monthly_threshold, updated_at
       ) VALUES ($1, $2, $3::text[], $4, $5, $6, now())
       ON CONFLICT (org_id, user_id) DO UPDATE SET
         event_types = EXCLUDED.event_types,
         delivery_mode = EXCLUDED.delivery_mode,
         webhook_url = EXCLUDED.webhook_url,
         monthly_threshold = EXCLUDED.monthly_threshold,
         updated_at = now()`,
      [
        options.tenant.orgId,
        options.tenant.userId,
        uniqueTypes,
        options.deliveryMode,
        webhookUrl ?? null,
        threshold,
      ],
    ),
  );

  return {
    orgId: options.tenant.orgId,
    userId: options.tenant.userId,
    subscribedTypes: doSaved.subscribedTypes,
    deliveryMode: doSaved.deliveryMode,
    ...(doSaved.webhookUrl ? { webhookUrl: doSaved.webhookUrl } : {}),
    monthlyThreshold: doSaved.monthlyThreshold,
    updatedAt: doSaved.updatedAt,
  };
}

export async function unsubscribeUserFromEvents(options: {
  forTenant: TenantRunner;
  userState: UserStateClient;
  tenant: TenantContext;
}) {
  await options.forTenant((tx) =>
    tx.query(
      `DELETE FROM public.event_subscriptions
       WHERE org_id = $1 AND user_id = $2`,
      [options.tenant.orgId, options.tenant.userId],
    ),
  );

  if (options.userState.setEventSubscription) {
    await options.userState.setEventSubscription({
      subscribedTypes: [],
      deliveryMode: "poll",
      monthlyThreshold: DEFAULT_MONTHLY_SALES_THRESHOLD,
    });
  }

  return { unsubscribed: true };
}

async function signWebhookBody(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function deliverToCompanySubscribers(options: {
  forTenant: TenantRunner;
  d1: D1DatabaseLike;
  userStateForTenant: (tenant: TenantContext) => UserStateClient;
  tenantContext: TenantContext;
  event: EventRecordView;
  webhookSecret?: string;
  fetchFn?: typeof fetch;
}): Promise<{ deliveredCount: number; duplicatesSkipped: number }> {
  const subscribers = await options.forTenant((tx) =>
    tx.query<{
      user_id: string;
      event_types: string[];
      delivery_mode: EventDeliveryMode;
      webhook_url: string | null;
      monthly_threshold: number;
      updated_at: string;
    }>(
      `SELECT user_id, event_types, delivery_mode, webhook_url, monthly_threshold::float8 AS monthly_threshold, updated_at::text AS updated_at
       FROM public.event_subscriptions
       WHERE org_id = $1
         AND $2 = ANY(event_types)`,
      [options.tenantContext.orgId, options.event.eventType],
    ),
  );

  let deliveredCount = 0;
  let duplicatesSkipped = 0;

  for (const sub of subscribers) {
    // Authority at run time: re-check live D1 membership before delivering any event to this user.
    const memberCheck = await options.d1
      .prepare(
        `SELECT role
         FROM member
         WHERE "userId" = ? AND "organizationId" = ?
         LIMIT 1`,
      )
      .bind(sub.user_id, options.tenantContext.orgId)
      .first<{ role: string }>();

    if (!memberCheck) {
      continue;
    }

    const subscriberTenant: TenantContext = {
      ...options.tenantContext,
      userId: sub.user_id,
      role: memberCheck.role === "admin" ? "admin" : "member",
    };

    const userState = options.userStateForTenant(subscriberTenant);
    let wasDelivered = true;
    if (userState.deliverEvent) {
      const outcome = await userState.deliverEvent(options.event);
      if (outcome.duplicate) {
        duplicatesSkipped += 1;
        wasDelivered = false;
      }
    }

    if (wasDelivered) {
      deliveredCount += 1;
      if (
        sub.delivery_mode === "webhook" &&
        sub.webhook_url &&
        options.fetchFn
      ) {
        const body = JSON.stringify(options.event);
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-stockroom-event-id": options.event.eventId,
          "x-stockroom-event-type": options.event.eventType,
        };
        if (options.webhookSecret) {
          headers["x-stockroom-signature"] = `sha256=${await signWebhookBody(
            options.webhookSecret,
            body,
          )}`;
        }
        await options.fetchFn(sub.webhook_url, {
          method: "POST",
          headers,
          body,
        }).catch(() => {});
      }
    }
  }

  return { deliveredCount, duplicatesSkipped };
}

export async function processDomainEventBatch(options: {
  batch: {
    messages: ReadonlyArray<{
      body: unknown;
      ack(): void;
      retry(): void;
    }>;
  };
  d1: D1DatabaseLike;
  tenantRouter: (tenant: TenantContext) => TenantRunner;
  userStateForTenant: (tenant: TenantContext) => UserStateClient;
  webhookSecret?: string;
  fetchFn?: typeof fetch;
}): Promise<{ processed: number; duplicates: number; thresholdsEmitted: number }> {
  let processed = 0;
  let duplicates = 0;
  let thresholdsEmitted = 0;

  for (const msg of options.batch.messages) {
    const parsed = domainEventQueueMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      msg.ack();
      continue;
    }

    const eventMsg = parsed.data;
    try {
      const resolved = await resolveEnvelopeTenant(options.d1, eventMsg.envelope);
      if (!resolved.starterExists) {
        msg.ack();
        continue;
      }

      const forTenant = options.tenantRouter(resolved.tenantContext);

      // Persist idempotently by (org_id, event_id).
      const inserted = await forTenant((tx) =>
        tx.query<{ event_id: string }>(
          `INSERT INTO public.domain_events (
             org_id, event_id, user_id, event_type, payload_json, occurred_at
           ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
           ON CONFLICT (org_id, event_id) DO NOTHING
           RETURNING event_id`,
          [
            eventMsg.envelope.orgId,
            eventMsg.eventId,
            eventMsg.envelope.userId,
            eventMsg.eventType,
            JSON.stringify(eventMsg.payload),
            eventMsg.occurredAt,
          ],
        ),
      );

      if (inserted.length === 0) {
        duplicates += 1;
      }

      const eventView: EventRecordView = {
        eventId: eventMsg.eventId,
        eventType: eventMsg.eventType,
        occurredAt: eventMsg.occurredAt,
        payload: eventMsg.payload,
      };

      const deliveryStats = await deliverToCompanySubscribers({
        forTenant,
        d1: options.d1,
        userStateForTenant: options.userStateForTenant,
        tenantContext: resolved.tenantContext,
        event: eventView,
        webhookSecret: options.webhookSecret,
        fetchFn: options.fetchFn ?? globalThis.fetch,
      });

      if (deliveryStats.duplicatesSkipped > 0 && deliveryStats.deliveredCount === 0) {
        duplicates += 1;
      }

      // If order.created just committed, evaluate monthly revenue threshold across active company subscribers.
      if (eventMsg.eventType === "order.created") {
        const orderDate = String(eventMsg.payload.orderDate ?? "");
        const month = orderDate.slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(month)) {
          const revRows = await forTenant((tx) =>
            tx.query<{ month_revenue: number }>(
              `SELECT coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 AS month_revenue
               FROM public.orders o
               INNER JOIN public.order_items oi
                 ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE o.org_id = $1
                 AND o.order_status = 'completed'
                 AND to_char(o.order_date, 'YYYY-MM') = $2`,
              [eventMsg.envelope.orgId, month],
            ),
          );
          const monthRevenue = Math.round(
            (Number(revRows[0]?.month_revenue ?? 0) + Number.EPSILON) * 100,
          ) / 100;

          const subs = await forTenant((tx) =>
            tx.query<{
              user_id: string;
              monthly_threshold: number;
            }>(
              `SELECT user_id, monthly_threshold::float8 AS monthly_threshold
               FROM public.event_subscriptions
               WHERE org_id = $1
                 AND 'sales.threshold_reached' = ANY(event_types)`,
              [eventMsg.envelope.orgId],
            ),
          );

          // Check threshold crossings per subscriber DO; emit company event when any crosses.
          for (const sub of subs) {
            const threshold = Number(sub.monthly_threshold);
            if (monthRevenue < threshold) continue;

            const subMember = await options.d1
              .prepare(
                `SELECT role FROM member WHERE "userId" = ? AND "organizationId" = ? LIMIT 1`,
              )
              .bind(sub.user_id, eventMsg.envelope.orgId)
              .first<{ role: string }>();
            if (!subMember) continue;

            const subUserState = options.userStateForTenant({
              ...resolved.tenantContext,
              userId: sub.user_id,
              role: subMember.role === "admin" ? "admin" : "member",
            });
            const claim = subUserState.checkAndClaimThreshold
              ? await subUserState.checkAndClaimThreshold(month, threshold)
              : { shouldEmit: true, lastNotifiedThreshold: 0 };

            if (!claim.shouldEmit) continue;

            const thresholdEventId = `EVT-THR-${month}-${Math.round(threshold)}`;
            const thresholdPayload = salesThresholdReachedEventPayloadSchema.parse({
              month,
              totalRevenue: monthRevenue,
              threshold,
              orderId: String(eventMsg.payload.orderId ?? ""),
              currency: String(eventMsg.payload.currency ?? "USD"),
              suggestedAction: "generate_sales_report",
            });
            const thresholdOccurredAt = new Date().toISOString();

            await forTenant((tx) =>
              tx.query(
                `INSERT INTO public.domain_events (
                   org_id, event_id, user_id, event_type, payload_json, occurred_at
                 ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
                 ON CONFLICT (org_id, event_id) DO NOTHING`,
                [
                  eventMsg.envelope.orgId,
                  thresholdEventId,
                  sub.user_id,
                  "sales.threshold_reached",
                  JSON.stringify(thresholdPayload),
                  thresholdOccurredAt,
                ],
              ),
            );

            await deliverToCompanySubscribers({
              forTenant,
              d1: options.d1,
              userStateForTenant: options.userStateForTenant,
              tenantContext: resolved.tenantContext,
              event: {
                eventId: thresholdEventId,
                eventType: "sales.threshold_reached",
                occurredAt: thresholdOccurredAt,
                payload: thresholdPayload,
              },
              webhookSecret: options.webhookSecret,
              fetchFn: options.fetchFn ?? globalThis.fetch,
            });
            thresholdsEmitted += 1;
          }
        }
      }

      processed += 1;
      msg.ack();
    } catch (error) {
      console.error("Failed processing domain event batch message", {
        eventId: eventMsg.eventId,
        orgId: eventMsg.envelope.orgId,
        error: error instanceof Error ? error.message : String(error),
      });
      msg.retry();
    }
  }

  return { processed, duplicates, thresholdsEmitted };
}

export async function listRecentCompanyEvents(options: {
  forTenant: TenantRunner;
  userState?: UserStateClient;
  tenant: TenantContext;
  eventType?: DomainEventType;
  limit?: number;
  afterEventId?: string;
}) {
  const limit = Math.max(1, Math.min(50, options.limit ?? 20));
  const doInbox = options.userState?.listDeliveredEvents
    ? await options.userState.listDeliveredEvents(limit, options.afterEventId)
    : [];
  const sub = options.userState?.getEventSubscription
    ? await options.userState.getEventSubscription()
    : null;

  const dbRows = await options.forTenant((tx) =>
    tx.query<{
      event_id: string;
      event_type: DomainEventType;
      occurred_at: string;
      payload_json: Record<string, unknown>;
    }>(
      `SELECT event_id, event_type, occurred_at::text AS occurred_at, payload_json
       FROM public.domain_events
       WHERE org_id = $1
         AND ($2::text IS NULL OR event_type = $2)
       ORDER BY occurred_at DESC, event_id DESC
       LIMIT $3`,
      [options.tenant.orgId, options.eventType ?? null, limit],
    ),
  );

  // Merge DO delivered events and Postgres domain_events while deduplicating strictly by eventId.
  const dedupMap = new Map<string, EventRecordView>();
  for (const item of doInbox) {
    if (options.eventType && item.eventType !== options.eventType) continue;
    dedupMap.set(item.eventId, {
      eventId: item.eventId,
      eventType: item.eventType,
      occurredAt: item.occurredAt,
      payload: item.payload,
    });
  }
  for (const row of dbRows) {
    if (!dedupMap.has(row.event_id)) {
      dedupMap.set(row.event_id, {
        eventId: row.event_id,
        eventType: row.event_type,
        occurredAt: row.occurred_at,
        payload: row.payload_json,
      });
    }
  }

  const events = Array.from(dedupMap.values())
    .sort((a, b) =>
      b.occurredAt === a.occurredAt
        ? b.eventId.localeCompare(a.eventId)
        : b.occurredAt.localeCompare(a.occurredAt),
    )
    .slice(0, limit);

  return {
    events,
    subscription: sub
      ? {
          subscribedTypes: sub.subscribedTypes,
          deliveryMode: sub.deliveryMode,
          monthlyThreshold: sub.monthlyThreshold,
        }
      : null,
  };
}

export async function reactToCompanyEvent(options: {
  forTenant: TenantRunner;
  workflow: SalesReportWorkflowBindingLike;
  tenant: TenantContext;
  requestId?: string;
  eventId: string;
}) {
  const rows = await options.forTenant((tx) =>
    tx.query<{
      event_id: string;
      event_type: DomainEventType;
      occurred_at: string;
      payload_json: Record<string, unknown>;
    }>(
      `SELECT event_id, event_type, occurred_at::text AS occurred_at, payload_json
       FROM public.domain_events
       WHERE org_id = $1 AND event_id = $2
       LIMIT 1`,
      [options.tenant.orgId, options.eventId],
    ),
  );

  const eventRow = rows[0];
  if (!eventRow) {
    throw new RecoverableToolError(
      `Event '${options.eventId}' was not found for your active company.`,
    );
  }

  const rawDate =
    typeof eventRow.payload_json.orderDate === "string"
      ? eventRow.payload_json.orderDate
      : typeof eventRow.payload_json.month === "string"
        ? `${eventRow.payload_json.month}-01`
        : "2026-01-01";
  const year = Number(rawDate.slice(0, 4)) || 2026;

  const task = await startReportTask({
    forTenant: options.forTenant,
    workflow: options.workflow,
    tenant: options.tenant,
    requestId: options.requestId,
    year,
  });

  return {
    triggeredByEventId: eventRow.event_id,
    triggeredByEventType: eventRow.event_type,
    ...task,
  };
}

export const subscribeEventsParamsSchema = z.object({
  eventTypes: z.array(z.enum(DOMAIN_EVENT_TYPES)).min(1).max(2),
  deliveryMode: z.enum(["poll", "push", "webhook"]).default("poll"),
  monthlyThreshold: z.number().positive().max(10_000_000).optional(),
  webhookUrl: z.string().url().optional(),
});

export const pollEventsParamsSchema = z.object({
  eventType: z.enum(DOMAIN_EVENT_TYPES).optional(),
  afterEventId: z.string().trim().max(128).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

const looseResultSchema = z.looseObject({});

export interface EventsExtensionOptions {
  forTenant: TenantRunner;
  userState: UserStateClient;
  tenant: TenantContext;
}

export function createEventsExtension(options: EventsExtensionOptions) {
  return {
    attach(server: McpServer) {
      const lowLevel = server.server;
      lowLevel.assertCanSetRequestHandler("events/subscribe");
      lowLevel.assertCanSetRequestHandler("events/unsubscribe");
      lowLevel.assertCanSetRequestHandler("events/poll");

      lowLevel.registerCapabilities({
        extensions: {
          [EVENTS_EXTENSION_ID]: {
            deliveryModes: ["poll", "push", "webhook"],
            eventTypes: [...DOMAIN_EVENT_TYPES],
            deduplication: { field: "eventId" },
          },
        },
      });

      lowLevel.setRequestHandler(
        "events/subscribe",
        { params: subscribeEventsParamsSchema, result: looseResultSchema },
        async (params) =>
          subscribeUserToEvents({
            forTenant: options.forTenant,
            userState: options.userState,
            tenant: options.tenant,
            eventTypes: params.eventTypes,
            deliveryMode: params.deliveryMode,
            monthlyThreshold: params.monthlyThreshold,
            webhookUrl: params.webhookUrl,
          }),
      );

      lowLevel.setRequestHandler(
        "events/unsubscribe",
        { params: z.object({}), result: looseResultSchema },
        async () =>
          unsubscribeUserFromEvents({
            forTenant: options.forTenant,
            userState: options.userState,
            tenant: options.tenant,
          }),
      );

      lowLevel.setRequestHandler(
        "events/poll",
        { params: pollEventsParamsSchema, result: looseResultSchema },
        async (params) =>
          listRecentCompanyEvents({
            forTenant: options.forTenant,
            userState: options.userState,
            tenant: options.tenant,
            eventType: params.eventType,
            limit: params.limit,
            afterEventId: params.afterEventId,
          }),
      );
    },
  };
}
