import { RecoverableToolError } from "./sales-queries.ts";
import { tenantObjectName, type TenantContext } from "./tenant.ts";

export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const DRAFT_STORAGE_KEY = "draft";
const RATE_LIMIT_STORAGE_KEY = "rate_limit";
const EVENT_SUB_STORAGE_KEY = "event_subscription";
const EVENT_INBOX_STORAGE_KEY = "event_inbox";
const SEEN_EVENTS_STORAGE_KEY = "seen_event_ids";
const THRESHOLD_STATE_STORAGE_KEY = "threshold_crossed";

export type DomainEventType = "order.created" | "sales.threshold_reached";
export type EventDeliveryMode = "poll" | "push" | "webhook";

export interface EventSubscriptionState {
  subscribedTypes: DomainEventType[];
  deliveryMode: EventDeliveryMode;
  webhookUrl?: string;
  monthlyThreshold: number;
  updatedAt: string;
}

export interface StoredDeliveredEvent {
  eventId: string;
  eventType: DomainEventType;
  occurredAt: string;
  deliveredAt: string;
  payload: Record<string, unknown>;
}

export interface EventDeliveryOutcome {
  delivered: boolean;
  duplicate: boolean;
  eventId: string;
  inboxSize: number;
}

export interface DraftOrderItem {
  productId: string;
  sku: string;
  productName: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
}

export interface StoredDraft {
  customerId?: string;
  customerName?: string;
  customerCity?: string;
  orderDate?: string;
  items: DraftOrderItem[];
  updatedAt: string;
  expiresAt: string;
}

export interface DraftOrderView {
  hasDraft: boolean;
  customerId?: string;
  customerName?: string;
  customerCity?: string;
  orderDate?: string;
  items: DraftOrderItem[];
  itemCount: number;
  orderTotal: number;
  updatedAt?: string;
  expiresAt?: string;
  expiredCleared?: boolean;
}

export interface RateLimitWindow {
  windowStartMs: number;
  count: number;
}

export interface RateLimitStatus {
  allowed: boolean;
  limit: number;
  remaining: number;
  count: number;
  retryAfterSeconds: number;
  resetAt: string;
}

export interface AddToDraftPatch {
  customer?: { customerId: string; name: string; city: string };
  orderDate?: string;
  item?: {
    productId: string;
    sku: string;
    name: string;
    unitPrice: number;
    quantity: number;
  };
}

export interface DurableObjectStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

function roundMoney(amount: number): number {
  return Math.round(amount * 100) / 100;
}

function formatDraftView(
  draft: StoredDraft | undefined,
  expiredCleared = false,
): DraftOrderView {
  if (!draft) {
    return {
      hasDraft: false,
      items: [],
      itemCount: 0,
      orderTotal: 0,
      ...(expiredCleared ? { expiredCleared: true } : {}),
    };
  }

  const orderTotal = draft.items.reduce(
    (sum, item) => roundMoney(sum + item.lineTotal),
    0,
  );
  const hasDraft = Boolean(
    draft.customerId || draft.orderDate || draft.items.length > 0,
  );

  return {
    hasDraft,
    ...(draft.customerId ? { customerId: draft.customerId } : {}),
    ...(draft.customerName ? { customerName: draft.customerName } : {}),
    ...(draft.customerCity ? { customerCity: draft.customerCity } : {}),
    ...(draft.orderDate ? { orderDate: draft.orderDate } : {}),
    items: draft.items,
    itemCount: draft.items.length,
    orderTotal,
    updatedAt: draft.updatedAt,
    expiresAt: draft.expiresAt,
  };
}

export interface CompanyUsageStatus {
  allowed: boolean;
  monthKey: string;
  used: number;
  limit: number;
  remaining: number;
}

const COMPANY_USAGE_PREFIX = "billing:usage:";

export class UserStateEngine {
  private readonly storage: DurableObjectStorageLike;
  private readonly nowFn: () => number;
  private billingLock: Promise<void> = Promise.resolve();

  constructor(
    storage: DurableObjectStorageLike,
    nowFn: () => number = () => Date.now(),
  ) {
    this.storage = storage;
    this.nowFn = nowFn;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.billingLock.then(fn, fn);
    this.billingLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async consumeWriteLimit(): Promise<RateLimitStatus> {
    const now = this.nowFn();
    const existing = await this.storage.get<RateLimitWindow>(RATE_LIMIT_STORAGE_KEY);

    if (!existing || now - existing.windowStartMs >= WRITE_RATE_LIMIT_WINDOW_MS) {
      const next: RateLimitWindow = { windowStartMs: now, count: 1 };
      await this.storage.put(RATE_LIMIT_STORAGE_KEY, next);
      return {
        allowed: true,
        limit: WRITE_RATE_LIMIT_MAX,
        remaining: WRITE_RATE_LIMIT_MAX - 1,
        count: 1,
        retryAfterSeconds: 0,
        resetAt: new Date(now + WRITE_RATE_LIMIT_WINDOW_MS).toISOString(),
      };
    }

    const resetMs = existing.windowStartMs + WRITE_RATE_LIMIT_WINDOW_MS;
    const resetAt = new Date(resetMs).toISOString();

    if (existing.count >= WRITE_RATE_LIMIT_MAX) {
      const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - now) / 1000));
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT_MAX,
        remaining: 0,
        count: existing.count,
        retryAfterSeconds,
        resetAt,
      };
    }

    const nextCount = existing.count + 1;
    await this.storage.put(RATE_LIMIT_STORAGE_KEY, {
      windowStartMs: existing.windowStartMs,
      count: nextCount,
    });

    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT_MAX,
      remaining: Math.max(0, WRITE_RATE_LIMIT_MAX - nextCount),
      count: nextCount,
      retryAfterSeconds: 0,
      resetAt,
    };
  }

  async getRateLimitStatus(): Promise<RateLimitStatus> {
    const now = this.nowFn();
    const existing = await this.storage.get<RateLimitWindow>(RATE_LIMIT_STORAGE_KEY);

    if (!existing || now - existing.windowStartMs >= WRITE_RATE_LIMIT_WINDOW_MS) {
      return {
        allowed: true,
        limit: WRITE_RATE_LIMIT_MAX,
        remaining: WRITE_RATE_LIMIT_MAX,
        count: 0,
        retryAfterSeconds: 0,
        resetAt: new Date(now + WRITE_RATE_LIMIT_WINDOW_MS).toISOString(),
      };
    }

    const resetMs = existing.windowStartMs + WRITE_RATE_LIMIT_WINDOW_MS;
    const remaining = Math.max(0, WRITE_RATE_LIMIT_MAX - existing.count);
    return {
      allowed: remaining > 0,
      limit: WRITE_RATE_LIMIT_MAX,
      remaining,
      count: existing.count,
      retryAfterSeconds:
        remaining > 0 ? 0 : Math.max(1, Math.ceil((resetMs - now) / 1000)),
      resetAt: new Date(resetMs).toISOString(),
    };
  }

  async getDraft(): Promise<DraftOrderView & { rateLimit: RateLimitStatus }> {
    const now = this.nowFn();
    const rateLimit = await this.getRateLimitStatus();
    const stored = await this.storage.get<StoredDraft>(DRAFT_STORAGE_KEY);

    if (stored && now >= Date.parse(stored.expiresAt)) {
      await this.storage.delete(DRAFT_STORAGE_KEY);
      await this.storage.deleteAlarm();
      return { ...formatDraftView(undefined, true), rateLimit };
    }

    return { ...formatDraftView(stored), rateLimit };
  }

  async addToDraft(patch: AddToDraftPatch): Promise<DraftOrderView> {
    const now = this.nowFn();
    const existingRaw = await this.storage.get<StoredDraft>(DRAFT_STORAGE_KEY);
    const activeExisting =
      existingRaw && now < Date.parse(existingRaw.expiresAt)
        ? existingRaw
        : undefined;

    const items: DraftOrderItem[] = activeExisting
      ? activeExisting.items.map((item) => ({ ...item }))
      : [];

    if (patch.item) {
      const idx = items.findIndex(
        (entry) => entry.productId === patch.item!.productId,
      );
      if (idx >= 0) {
        const current = items[idx]!;
        const nextQty = current.quantity + patch.item.quantity;
        if (nextQty > 1000) {
          throw new Error(
            `Quantity for ${patch.item.sku} would exceed maximum 1000 units per line.`,
          );
        }
        items[idx] = {
          productId: patch.item.productId,
          sku: patch.item.sku,
          productName: patch.item.name,
          unitPrice: patch.item.unitPrice,
          quantity: nextQty,
          lineTotal: roundMoney(nextQty * patch.item.unitPrice),
        };
      } else {
        items.push({
          productId: patch.item.productId,
          sku: patch.item.sku,
          productName: patch.item.name,
          unitPrice: patch.item.unitPrice,
          quantity: patch.item.quantity,
          lineTotal: roundMoney(patch.item.quantity * patch.item.unitPrice),
        });
      }
    }

    const updatedAtMs = now;
    const expiresAtMs = now + DRAFT_TTL_MS;
    const next: StoredDraft = {
      customerId: patch.customer?.customerId ?? activeExisting?.customerId,
      customerName: patch.customer?.name ?? activeExisting?.customerName,
      customerCity: patch.customer?.city ?? activeExisting?.customerCity,
      orderDate: patch.orderDate ?? activeExisting?.orderDate,
      items,
      updatedAt: new Date(updatedAtMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };

    await this.storage.put(DRAFT_STORAGE_KEY, next);
    await this.storage.setAlarm(expiresAtMs);
    return formatDraftView(next);
  }

  async clearDraft(): Promise<{ cleared: boolean }> {
    const deleted = await this.storage.delete(DRAFT_STORAGE_KEY);
    await this.storage.deleteAlarm();
    return { cleared: deleted };
  }

  async handleAlarm(): Promise<{ clearedExpiredDraft: boolean }> {
    const now = this.nowFn();
    const stored = await this.storage.get<StoredDraft>(DRAFT_STORAGE_KEY);
    if (!stored) {
      return { clearedExpiredDraft: false };
    }

    const expiresAtMs = Date.parse(stored.expiresAt);
    if (now >= expiresAtMs) {
      await this.storage.delete(DRAFT_STORAGE_KEY);
      return { clearedExpiredDraft: true };
    }

    await this.storage.setAlarm(expiresAtMs);
    return { clearedExpiredDraft: false };
  }

  async getEventSubscription(): Promise<EventSubscriptionState | null> {
    const existing = await this.storage.get<EventSubscriptionState>(
      EVENT_SUB_STORAGE_KEY,
    );
    return existing ?? null;
  }

  async setEventSubscription(
    next: Omit<EventSubscriptionState, "updatedAt">,
  ): Promise<EventSubscriptionState> {
    const state: EventSubscriptionState = {
      subscribedTypes: [...next.subscribedTypes],
      deliveryMode: next.deliveryMode,
      ...(next.webhookUrl ? { webhookUrl: next.webhookUrl } : {}),
      monthlyThreshold: next.monthlyThreshold,
      updatedAt: new Date(this.nowFn()).toISOString(),
    };
    await this.storage.put(EVENT_SUB_STORAGE_KEY, state);
    return state;
  }

  async deliverEvent(
    event: Omit<StoredDeliveredEvent, "deliveredAt">,
  ): Promise<EventDeliveryOutcome> {
    const seen =
      (await this.storage.get<string[]>(SEEN_EVENTS_STORAGE_KEY)) ?? [];
    const inbox =
      (await this.storage.get<StoredDeliveredEvent[]>(EVENT_INBOX_STORAGE_KEY)) ??
      [];

    if (seen.includes(event.eventId)) {
      return {
        delivered: false,
        duplicate: true,
        eventId: event.eventId,
        inboxSize: inbox.length,
      };
    }

    const entry: StoredDeliveredEvent = {
      ...event,
      deliveredAt: new Date(this.nowFn()).toISOString(),
    };

    const nextSeen = [...seen, event.eventId].slice(-200);
    const nextInbox = [entry, ...inbox].slice(0, 50);

    await this.storage.put(SEEN_EVENTS_STORAGE_KEY, nextSeen);
    await this.storage.put(EVENT_INBOX_STORAGE_KEY, nextInbox);

    if (
      event.eventType === "sales.threshold_reached" &&
      typeof event.payload.month === "string" &&
      typeof event.payload.threshold === "number"
    ) {
      const crossed =
        (await this.storage.get<Record<string, number>>(
          THRESHOLD_STATE_STORAGE_KEY,
        )) ?? {};
      crossed[event.payload.month] = Math.max(
        crossed[event.payload.month] ?? 0,
        event.payload.threshold,
      );
      await this.storage.put(THRESHOLD_STATE_STORAGE_KEY, crossed);
    }

    return {
      delivered: true,
      duplicate: false,
      eventId: event.eventId,
      inboxSize: nextInbox.length,
    };
  }

  async listDeliveredEvents(
    limit = 20,
    afterEventId?: string,
  ): Promise<StoredDeliveredEvent[]> {
    const inbox =
      (await this.storage.get<StoredDeliveredEvent[]>(EVENT_INBOX_STORAGE_KEY)) ??
      [];
    const clamped = Math.max(1, Math.min(50, limit));
    if (!afterEventId) {
      return inbox.slice(0, clamped);
    }
    const idx = inbox.findIndex((item) => item.eventId === afterEventId);
    if (idx === -1) {
      return inbox.slice(0, clamped);
    }
    return inbox.slice(0, idx).slice(0, clamped);
  }

  async checkAndClaimThreshold(
    month: string,
    threshold: number,
  ): Promise<{ shouldEmit: boolean; lastNotifiedThreshold: number }> {
    const crossed =
      (await this.storage.get<Record<string, number>>(
        THRESHOLD_STATE_STORAGE_KEY,
      )) ?? {};
    const prev = crossed[month] ?? 0;
    if (prev >= threshold) {
      return { shouldEmit: false, lastNotifiedThreshold: prev };
    }
    crossed[month] = threshold;
    await this.storage.put(THRESHOLD_STATE_STORAGE_KEY, crossed);
    return { shouldEmit: true, lastNotifiedThreshold: prev };
  }

  async getCompanyUsage(monthKey: string): Promise<{ monthKey: string; used: number }> {
    const key = `${COMPANY_USAGE_PREFIX}${monthKey}`;
    const stored = (await this.storage.get<{ used?: number }>(key)) ?? {};
    return { monthKey, used: Number(stored.used ?? 0) };
  }

  async consumeCompanyUsage(input: {
    monthKey: string;
    limit: number;
    weight?: number;
  }): Promise<CompanyUsageStatus> {
    const weight = Math.max(1, Math.floor(input.weight ?? 1));
    const limit = Math.max(1, Math.floor(input.limit));
    return this.runSerialized(async () => {
      const key = `${COMPANY_USAGE_PREFIX}${input.monthKey}`;
      const stored = (await this.storage.get<{ used?: number }>(key)) ?? {};
      const current = Number(stored.used ?? 0);
      if (current + weight > limit) {
        return {
          allowed: false,
          monthKey: input.monthKey,
          used: current,
          limit,
          remaining: Math.max(0, limit - current),
        };
      }
      const next = current + weight;
      await this.storage.put(key, { used: next });
      return {
        allowed: true,
        monthKey: input.monthKey,
        used: next,
        limit,
        remaining: Math.max(0, limit - next),
      };
    });
  }
}

export interface UserStateClient {
  readonly objectName: string;
  consumeWriteLimit(): Promise<RateLimitStatus>;
  getDraft(): Promise<DraftOrderView & { rateLimit: RateLimitStatus }>;
  addToDraft(patch: AddToDraftPatch): Promise<DraftOrderView>;
  clearDraft(): Promise<{ cleared: boolean }>;
  getEventSubscription?(): Promise<EventSubscriptionState | null>;
  setEventSubscription?(
    next: Omit<EventSubscriptionState, "updatedAt">,
  ): Promise<EventSubscriptionState>;
  deliverEvent?(
    event: Omit<StoredDeliveredEvent, "deliveredAt">,
  ): Promise<EventDeliveryOutcome>;
  listDeliveredEvents?(
    limit?: number,
    afterEventId?: string,
  ): Promise<StoredDeliveredEvent[]>;
  checkAndClaimThreshold?(
    month: string,
    threshold: number,
  ): Promise<{ shouldEmit: boolean; lastNotifiedThreshold: number }>;
}

export function getUserStateObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
): string {
  // Always build DO identity from verified tenant claims, never from tool arguments.
  return tenantObjectName(ctx, "user");
}

export async function enforceWriteRateLimit(
  userState: UserStateClient,
): Promise<RateLimitStatus> {
  const status = await userState.consumeWriteLimit();
  if (!status.allowed) {
    throw new RecoverableToolError(
      `Rate limit exceeded: max ${status.limit} write tool calls per minute for your user account. Try again in ${status.retryAfterSeconds} second(s) (resets at ${status.resetAt}).`,
    );
  }
  return status;
}

export function createEngineUserStateClient(
  objectName: string,
  engine: UserStateEngine,
): UserStateClient {
  return {
    objectName,
    consumeWriteLimit: () => engine.consumeWriteLimit(),
    getDraft: () => engine.getDraft(),
    addToDraft: async (patch) => {
      try {
        return await engine.addToDraft(patch);
      } catch (error) {
        if (error instanceof Error && /maximum 1000/i.test(error.message)) {
          throw new RecoverableToolError(error.message);
        }
        throw error;
      }
    },
    clearDraft: () => engine.clearDraft(),
    getEventSubscription: () => engine.getEventSubscription(),
    setEventSubscription: (next) => engine.setEventSubscription(next),
    deliverEvent: (event) => engine.deliverEvent(event),
    listDeliveredEvents: (limit, afterEventId) =>
      engine.listDeliveredEvents(limit, afterEventId),
    checkAndClaimThreshold: (month, threshold) =>
      engine.checkAndClaimThreshold(month, threshold),
  };
}

export interface DurableObjectNamespaceLike<TId = unknown> {
  idFromName(name: string): TId;
  get(id: TId): {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

export function createDurableObjectUserStateClient<TId>(
  namespace: DurableObjectNamespaceLike<TId>,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): UserStateClient {
  const objectName = getUserStateObjectName(tenant);
  const stub = namespace.get(namespace.idFromName(objectName));

  async function callDo<T>(path: string, method: "GET" | "POST", body?: unknown): Promise<T> {
    const response = await stub.fetch(`https://user-state${path}`, {
      method,
      headers:
        body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const payload = (await response.json().catch(() => null)) as
      | (T & { error?: string })
      | null;

    if (!response.ok) {
      if (response.status === 400 && payload?.error) {
        throw new RecoverableToolError(payload.error);
      }
      throw new Error(
        payload?.error || `UserState Durable Object call ${path} failed (${response.status}).`,
      );
    }

    if (payload === null) {
      throw new Error(`UserState Durable Object returned empty body for ${path}.`);
    }
    return payload;
  }

  return {
    objectName,
    consumeWriteLimit: () => callDo<RateLimitStatus>("/rate-limit/consume", "POST"),
    getDraft: () => callDo<DraftOrderView & { rateLimit: RateLimitStatus }>("/draft", "GET"),
    addToDraft: (patch) => callDo<DraftOrderView>("/draft/add", "POST", patch),
    clearDraft: () => callDo<{ cleared: boolean }>("/draft/clear", "POST"),
    getEventSubscription: async () => {
      const res = await callDo<{ subscription: EventSubscriptionState | null }>(
        "/events/subscription",
        "GET",
      );
      return res.subscription;
    },
    setEventSubscription: (next) =>
      callDo<EventSubscriptionState>("/events/subscription", "POST", next),
    deliverEvent: (event) =>
      callDo<EventDeliveryOutcome>("/events/deliver", "POST", event),
    listDeliveredEvents: async (limit = 20, afterEventId) => {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (afterEventId) qs.set("after", afterEventId);
      const res = await callDo<{ events: StoredDeliveredEvent[] }>(
        `/events/inbox?${qs.toString()}`,
        "GET",
      );
      return res.events;
    },
    checkAndClaimThreshold: (month, threshold) =>
      callDo<{ shouldEmit: boolean; lastNotifiedThreshold: number }>(
        "/events/threshold/check",
        "POST",
        { month, threshold },
      ),
  };
}

export interface CompanyUsageClient {
  readonly objectName: string;
  getUsage(monthKey: string): Promise<{ monthKey: string; used: number }>;
  consumeUsage(input: {
    monthKey: string;
    limit: number;
    weight?: number;
  }): Promise<CompanyUsageStatus>;
}

export function createEngineCompanyUsageClient(
  orgId: string,
  engine: UserStateEngine,
): CompanyUsageClient {
  return {
    objectName: tenantObjectName({ orgId, userId: "company" }, "company"),
    getUsage: (monthKey) => engine.getCompanyUsage(monthKey),
    consumeUsage: (input) => engine.consumeCompanyUsage(input),
  };
}

export function createDurableObjectCompanyUsageClient<TId>(
  namespace: DurableObjectNamespaceLike<TId>,
  tenant: Pick<TenantContext, "orgId">,
): CompanyUsageClient {
  const objectName = tenantObjectName(
    { orgId: tenant.orgId, userId: "company" },
    "company",
  );
  const stub = namespace.get(namespace.idFromName(objectName));

  return {
    objectName,
    async getUsage(monthKey: string) {
      const qs = new URLSearchParams({ monthKey });
      const res = await stub.fetch(
        `https://user-state/billing/usage?${qs.toString()}`,
      );
      if (!res.ok) {
        throw new Error(`Company billing DO /billing/usage failed (${res.status}).`);
      }
      return (await res.json()) as { monthKey: string; used: number };
    },
    async consumeUsage(input) {
      const res = await stub.fetch("https://user-state/billing/usage/consume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        throw new Error(
          `Company billing DO /billing/usage/consume failed (${res.status}).`,
        );
      }
      return (await res.json()) as CompanyUsageStatus;
    },
  };
}
