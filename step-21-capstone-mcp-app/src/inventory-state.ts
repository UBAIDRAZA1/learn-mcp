import { RecoverableToolError } from "./inventory-queries.ts";
import { tenantObjectName, type TenantContext } from "./tenant.ts";

export interface PoDraftItem {
  productId: string;
  sku: string;
  name: string;
  unitCost: number;
  quantity: number;
  lineTotal: number;
}

export interface StoredPoDraft {
  supplierId?: string;
  supplierName?: string;
  items: PoDraftItem[];
  updatedAt: string;
  expiresAt: string;
}

export interface PoDraftView {
  hasDraft: boolean;
  supplierId?: string;
  supplierName?: string;
  items: PoDraftItem[];
  itemCount: number;
  estimatedTotal: number;
  updatedAt?: string;
  expiresAt?: string;
}

export interface RateLimitStatus {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;

export interface DoStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

const DRAFT_KEY = "po_draft:v1";
const RATE_KEY = "rate_limit:writes:v1";

export class InventoryStateEngine {
  private readonly storage: DoStorageLike;
  private readonly nowFn: () => number;

  constructor(storage: DoStorageLike, nowFn: () => number = () => Date.now()) {
    this.storage = storage;
    this.nowFn = nowFn;
  }

  async consumeWriteLimit(): Promise<RateLimitStatus> {
    const now = this.nowFn();
    const cur = (await this.storage.get<{ windowStartMs: number; count: number }>(RATE_KEY)) ?? {
      windowStartMs: now,
      count: 0,
    };
    const elapsed = now - cur.windowStartMs;
    const window =
      elapsed >= WRITE_RATE_LIMIT_WINDOW_MS
        ? { windowStartMs: now, count: 0 }
        : cur;
    if (window.count >= WRITE_RATE_LIMIT_MAX) {
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT_MAX,
        remaining: 0,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((WRITE_RATE_LIMIT_WINDOW_MS - elapsed) / 1000),
        ),
      };
    }
    const next = { windowStartMs: window.windowStartMs, count: window.count + 1 };
    await this.storage.put(RATE_KEY, next);
    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT_MAX,
      remaining: WRITE_RATE_LIMIT_MAX - next.count,
      retryAfterSeconds: 0,
    };
  }

  private toView(draft: StoredPoDraft | undefined): PoDraftView {
    if (!draft || draft.items.length === 0) {
      return { hasDraft: false, items: [], itemCount: 0, estimatedTotal: 0 };
    }
    const estimatedTotal =
      Math.round(draft.items.reduce((s, i) => s + i.lineTotal, 0) * 100) / 100;
    return {
      hasDraft: true,
      supplierId: draft.supplierId,
      supplierName: draft.supplierName,
      items: draft.items,
      itemCount: draft.items.length,
      estimatedTotal,
      updatedAt: draft.updatedAt,
      expiresAt: draft.expiresAt,
    };
  }

  async getDraft(): Promise<PoDraftView> {
    const stored = await this.storage.get<StoredPoDraft>(DRAFT_KEY);
    if (stored && new Date(stored.expiresAt).getTime() <= this.nowFn()) {
      await this.storage.delete(DRAFT_KEY);
      return this.toView(undefined);
    }
    return this.toView(stored);
  }

  async addToDraft(patch: {
    supplierId: string;
    supplierName: string;
    item: {
      productId: string;
      sku: string;
      name: string;
      unitCost: number;
      quantity: number;
    };
  }): Promise<PoDraftView> {
    const now = this.nowFn();
    const cur = (await this.storage.get<StoredPoDraft>(DRAFT_KEY)) ?? {
      supplierId: patch.supplierId,
      supplierName: patch.supplierName,
      items: [],
      updatedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + DRAFT_TTL_MS).toISOString(),
    };
    if (cur.supplierId && cur.supplierId !== patch.supplierId && cur.items.length > 0) {
      throw new RecoverableToolError(
        `Your active PO draft is for supplier '${cur.supplierName}'. Submit or clear it before drafting for '${patch.supplierName}'.`,
      );
    }

    const items = [...cur.items];
    const existingIdx = items.findIndex((i) => i.productId === patch.item.productId);
    if (existingIdx >= 0) {
      const prev = items[existingIdx]!;
      const qty = prev.quantity + patch.item.quantity;
      items[existingIdx] = {
        ...prev,
        quantity: qty,
        lineTotal: Math.round(prev.unitCost * qty * 100) / 100,
      };
    } else {
      items.push({
        ...patch.item,
        lineTotal: Math.round(patch.item.unitCost * patch.item.quantity * 100) / 100,
      });
    }

    const next: StoredPoDraft = {
      supplierId: patch.supplierId,
      supplierName: patch.supplierName,
      items,
      updatedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + DRAFT_TTL_MS).toISOString(),
    };
    await this.storage.put(DRAFT_KEY, next);
    await this.storage.setAlarm(now + DRAFT_TTL_MS);
    return this.toView(next);
  }

  async clearDraft(): Promise<{ cleared: boolean }> {
    const deleted = await this.storage.delete(DRAFT_KEY);
    await this.storage.deleteAlarm();
    return { cleared: deleted };
  }

  async handleAlarm(): Promise<void> {
    const stored = await this.storage.get<StoredPoDraft>(DRAFT_KEY);
    if (stored && new Date(stored.expiresAt).getTime() <= this.nowFn()) {
      await this.storage.delete(DRAFT_KEY);
    }
  }
}

export interface InventoryStateClient {
  readonly objectName: string;
  consumeWriteLimit(): Promise<RateLimitStatus>;
  getDraft(): Promise<PoDraftView>;
  addToDraft(patch: Parameters<InventoryStateEngine["addToDraft"]>[0]): Promise<PoDraftView>;
  clearDraft(): Promise<{ cleared: boolean }>;
}

export async function enforceWriteRateLimit(client: InventoryStateClient) {
  const status = await client.consumeWriteLimit();
  if (!status.allowed) {
    throw new RecoverableToolError(
      `Rate limit exceeded: max ${status.limit} writes/minute. Retry in ${status.retryAfterSeconds}s.`,
    );
  }
  return status;
}

export function createDurableObjectInventoryClient<TId>(
  namespace: {
    idFromName(name: string): TId;
    get(id: TId): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  },
  tenant: Pick<TenantContext, "orgId" | "userId">,
): InventoryStateClient {
  const objectName = tenantObjectName(tenant, "user");
  const stub = namespace.get(namespace.idFromName(objectName));

  async function call<T>(path: string, method: "GET" | "POST", body?: unknown): Promise<T> {
    const res = await stub.fetch(`https://inventory-state${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok) {
      throw new RecoverableToolError(json?.error || `DO ${path} failed (${res.status}).`);
    }
    if (!json) throw new Error(`Empty response from DO ${path}`);
    return json;
  }

  return {
    objectName,
    consumeWriteLimit: () => call<RateLimitStatus>("/rate-limit/consume", "POST"),
    getDraft: () => call<PoDraftView>("/draft", "GET"),
    addToDraft: (patch) => call<PoDraftView>("/draft/add", "POST", patch),
    clearDraft: () => call<{ cleared: boolean }>("/draft/clear", "POST"),
  };
}
