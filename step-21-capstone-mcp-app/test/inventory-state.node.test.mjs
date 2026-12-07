import assert from "node:assert/strict";
import test from "node:test";
import { InventoryStateEngine, WRITE_RATE_LIMIT_MAX } from "../src/inventory-state.ts";

class MemoryStorage {
  values = new Map();
  alarmAt;

  async get(key) {
    return this.values.get(key);
  }

  async put(key, value) {
    this.values.set(key, value);
  }

  async delete(key) {
    return this.values.delete(key);
  }

  async setAlarm(time) {
    this.alarmAt = time;
  }

  async deleteAlarm() {
    this.alarmAt = undefined;
  }
}

test("purchase-order drafts and write limits stay isolated per Durable Object", async () => {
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

  const draft = await stateA.addToDraft({
    supplierId: "SUP-A",
    supplierName: "Supplier A",
    item,
  });
  assert.equal(draft.estimatedTotal, 25);
  assert.equal((await stateB.getDraft()).hasDraft, false);

  for (let count = 0; count < WRITE_RATE_LIMIT_MAX; count += 1) {
    assert.equal((await stateA.consumeWriteLimit()).allowed, true);
  }
  assert.equal((await stateA.consumeWriteLimit()).allowed, false);
  assert.equal((await stateB.consumeWriteLimit()).allowed, true);

  now += 60_000;
  assert.equal((await stateA.consumeWriteLimit()).allowed, true);
});

test("expired drafts are removed and their alarms can be cleared", async () => {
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
  assert.equal((await state.getDraft()).hasDraft, false);
  await state.clearDraft();
  assert.equal(storage.alarmAt, undefined);
});
