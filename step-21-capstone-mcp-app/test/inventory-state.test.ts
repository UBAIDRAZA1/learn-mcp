import { describe, expect, it } from "vitest";
import {
  InventoryStateEngine,
  WRITE_RATE_LIMIT_MAX,
  type DoStorageLike,
} from "../src/inventory-state";
import { tenantObjectName } from "../src/tenant";

class MemoryStorage implements DoStorageLike {
  private readonly values = new Map<string, unknown>();
  alarmAt: number | Date | undefined;

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarmAt = scheduledTime;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = undefined;
  }
}

describe("InventoryStateEngine", () => {
  it("keeps the active draft and write limit separate by tenant object identity", async () => {
    const orgA = { orgId: "org-a", userId: "user-1" };
    const orgB = { orgId: "org-b", userId: "user-1" };
    expect(tenantObjectName(orgA)).not.toBe(tenantObjectName(orgB));

    let now = 1_000;
    const stateA = new InventoryStateEngine(new MemoryStorage(), () => now);
    const stateB = new InventoryStateEngine(new MemoryStorage(), () => now);
    const item = {
      productId: "SKU-1",
      sku: "SKU-1",
      name: "Scanner",
      unitCost: 12.5,
      quantity: 2,
    };

    const draftA = await stateA.addToDraft({
      supplierId: "SUP-A",
      supplierName: "Supplier A",
      item,
    });
    expect(draftA.estimatedTotal).toBe(25);
    expect((await stateB.getDraft()).hasDraft).toBe(false);

    for (let count = 0; count < WRITE_RATE_LIMIT_MAX; count += 1) {
      expect((await stateA.consumeWriteLimit()).allowed).toBe(true);
    }
    expect((await stateA.consumeWriteLimit()).allowed).toBe(false);
    expect((await stateB.consumeWriteLimit()).allowed).toBe(true);

    now += 60_000;
    expect((await stateA.consumeWriteLimit()).allowed).toBe(true);
  });

  it("expires purchase-order drafts and cancels their alarm", async () => {
    let now = 1_000;
    const storage = new MemoryStorage();
    const state = new InventoryStateEngine(storage, () => now);
    await state.addToDraft({
      supplierId: "SUP-A",
      supplierName: "Supplier A",
      item: {
        productId: "SKU-1",
        sku: "SKU-1",
        name: "Scanner",
        unitCost: 12.5,
        quantity: 1,
      },
    });
    now += 24 * 60 * 60 * 1000;
    expect((await state.getDraft()).hasDraft).toBe(false);
    await state.clearDraft();
    expect(storage.alarmAt).toBeUndefined();
  });
});
