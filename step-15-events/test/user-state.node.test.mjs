import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { RecoverableToolError } from "../src/sales-queries.ts";
import {
  DRAFT_TTL_MS,
  UserStateEngine,
  WRITE_RATE_LIMIT_MAX,
  WRITE_RATE_LIMIT_WINDOW_MS,
  createDurableObjectUserStateClient,
  createEngineUserStateClient,
  enforceWriteRateLimit,
  getUserStateObjectName,
} from "../src/user-state.ts";

function createInMemoryStorage() {
  const map = new Map();
  let alarmAt = null;
  return {
    map,
    getAlarmValue: () => alarmAt,
    async get(key) {
      const raw = map.get(key);
      return raw === undefined ? undefined : structuredClone(raw);
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
    async delete(key) {
      return map.delete(key);
    },
    async getAlarm() {
      return alarmAt;
    },
    async setAlarm(scheduledTime) {
      alarmAt =
        scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
    },
    async deleteAlarm() {
      alarmAt = null;
    },
  };
}

test("same userId in two different companies maps to distinct Durable Object names and isolated storage", async () => {
  const orgATenant = {
    orgId: "org-alpha",
    userId: "shared-user-42",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
  const orgBTenant = {
    orgId: "org-beta",
    userId: "shared-user-42",
    role: "admin",
    tier: "enterprise",
    databaseBinding: "ENTERPRISE_HYPERDRIVE",
  };

  assert.equal(getUserStateObjectName(orgATenant), "org:org-alpha:user:shared-user-42");
  assert.equal(getUserStateObjectName(orgBTenant), "org:org-beta:user:shared-user-42");

  const instances = new Map();
  const fakeNamespace = {
    idFromName(name) {
      return name;
    },
    get(id) {
      let engine = instances.get(id);
      if (!engine) {
        engine = new UserStateEngine(createInMemoryStorage());
        instances.set(id, engine);
      }
      return {
        async fetch(url, init) {
          const path = new URL(String(url)).pathname;
          if (path === "/draft/add" && init?.method === "POST") {
            return Response.json(await engine.addToDraft(JSON.parse(String(init.body))));
          }
          if (path === "/draft" && (!init?.method || init.method === "GET")) {
            return Response.json(await engine.getDraft());
          }
          if (path === "/rate-limit/consume" && init?.method === "POST") {
            return Response.json(await engine.consumeWriteLimit());
          }
          if (path === "/draft/clear" && init?.method === "POST") {
            return Response.json(await engine.clearDraft());
          }
          return new Response("Not found", { status: 404 });
        },
      };
    },
  };

  const clientA = createDurableObjectUserStateClient(fakeNamespace, orgATenant);
  const clientB = createDurableObjectUserStateClient(fakeNamespace, orgBTenant);

  await clientA.addToDraft({
    customer: { customerId: "CUST-A", name: "Alpha Buyer", city: "Lahore" },
    item: { productId: "P-1", sku: "SKU-1", name: "Scanner", unitPrice: 120, quantity: 2 },
  });

  const viewA = await clientA.getDraft();
  const viewB = await clientB.getDraft();

  assert.equal(viewA.hasDraft, true);
  assert.equal(viewA.customerId, "CUST-A");
  assert.equal(viewA.orderTotal, 240);

  assert.equal(viewB.hasDraft, false);
  assert.equal(viewB.items.length, 0);
});

test("UserState rate limits at 20 write calls per minute and recovers after window reset", async () => {
  let now = Date.UTC(2026, 11, 4, 12, 0, 0);
  const storage = createInMemoryStorage();
  const engine = new UserStateEngine(storage, () => now);
  const client = createEngineUserStateClient("org:o1:user:u1", engine);

  for (let i = 1; i <= WRITE_RATE_LIMIT_MAX; i += 1) {
    const res = await enforceWriteRateLimit(client);
    assert.equal(res.allowed, true);
    assert.equal(res.count, i);
    assert.equal(res.remaining, WRITE_RATE_LIMIT_MAX - i);
  }

  // 21st call in the same minute must throw RecoverableToolError with retry guidance.
  now += 15_000;
  await assert.rejects(
    () => enforceWriteRateLimit(client),
    (err) =>
      err instanceof RecoverableToolError &&
      /max 20 write tool calls per minute/i.test(err.message) &&
      /Try again in 45 second/i.test(err.message),
  );

  // Advancing past 60s window opens a clean window.
  now += WRITE_RATE_LIMIT_WINDOW_MS - 15_000;
  const fresh = await enforceWriteRateLimit(client);
  assert.equal(fresh.allowed, true);
  assert.equal(fresh.count, 1);
});

test("UserState schedules a 24-hour alarm on draft updates, merges quantities, and cleans up stale drafts", async () => {
  let now = Date.UTC(2026, 11, 4, 10, 0, 0);
  const storage = createInMemoryStorage();
  const engine = new UserStateEngine(storage, () => now);

  await engine.addToDraft({
    customer: { customerId: "CUST-01", name: "Bilal Hardware", city: "Karachi" },
    item: { productId: "SKU-1", sku: "SKU-1", name: "Printer", unitPrice: 150, quantity: 2 },
  });
  assert.equal(storage.getAlarmValue(), now + DRAFT_TTL_MS);

  // 1 hour later, add more of same SKU + another SKU -> alarm slides forward 24h.
  now += 60 * 60 * 1000;
  const updated = await engine.addToDraft({
    item: { productId: "SKU-1", sku: "SKU-1", name: "Printer", unitPrice: 150, quantity: 3 },
  });
  assert.equal(updated.items.length, 1);
  assert.equal(updated.items[0].quantity, 5);
  assert.equal(updated.orderTotal, 750);
  assert.equal(storage.getAlarmValue(), now + DRAFT_TTL_MS);

  // Alarm firing before expiry keeps draft alive.
  const early = await engine.handleAlarm();
  assert.equal(early.clearedExpiredDraft, false);
  assert.equal((await engine.getDraft()).hasDraft, true);

  // Advance past 24 hours -> alarm cleans up draft cleanly.
  now += DRAFT_TTL_MS + 1;
  const expired = await engine.handleAlarm();
  assert.equal(expired.clearedExpiredDraft, true);
  assert.equal((await engine.getDraft()).hasDraft, false);
});

test("wrangler.jsonc binds USER_STATE Durable Object with migration and src/index.ts exports UserState", async () => {
  const wranglerSrc = await readFile(
    new URL("../wrangler.jsonc", import.meta.url),
    "utf8",
  );
  const indexSrc = await readFile(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );

  assert.match(wranglerSrc, /"name":\s*"USER_STATE"/);
  assert.match(wranglerSrc, /"class_name":\s*"UserState"/);
  assert.match(wranglerSrc, /"new_sqlite_classes":\s*\[\s*"UserState"\s*\]/);
  assert.match(indexSrc, /export \{ UserState \} from "\.\/user-state-do"/);
});
