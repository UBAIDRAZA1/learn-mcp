import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  EVENTS_EXTENSION_ID,
  createEventsExtension,
  enqueueOrderCreatedEvent,
  listRecentCompanyEvents,
  processDomainEventBatch,
  reactToCompanyEvent,
  subscribeUserToEvents,
} from "../src/events.ts";
import {
  UserStateEngine,
  createEngineUserStateClient,
  getUserStateObjectName,
} from "../src/user-state.ts";

function createMemoryStorage() {
  const store = new Map();
  return {
    async get(key) {
      const v = store.get(key);
      return v === undefined ? undefined : structuredClone(v);
    },
    async put(key, val) {
      store.set(key, structuredClone(val));
    },
    async delete(key) {
      return store.delete(key);
    },
    async getAlarm() {
      return null;
    },
    async setAlarm() {},
    async deleteAlarm() {},
  };
}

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

function createMemoryEventsDb(monthlyRevenueByOrg = {}) {
  const state = {
    events: new Map(),
    subscriptions: new Map(),
    reports: new Map(),
  };

  const router = (tenant) => async (fn) =>
    fn({
      async query(sql, params = []) {
        const activeOrg = tenant.orgId;

        if (/INSERT INTO public\.event_subscriptions/i.test(sql)) {
          const [orgId, userId, eventTypes, deliveryMode, webhookUrl, threshold] =
            params;
          if (orgId !== activeOrg) return [];
          state.subscriptions.set(`${orgId}:${userId}`, {
            org_id: orgId,
            user_id: userId,
            event_types: [...eventTypes],
            delivery_mode: deliveryMode,
            webhook_url: webhookUrl,
            monthly_threshold: Number(threshold),
            updated_at: "2026-12-04T00:00:00Z",
          });
          return [];
        }

        if (/DELETE FROM public\.event_subscriptions/i.test(sql)) {
          const [orgId, userId] = params;
          if (orgId === activeOrg) state.subscriptions.delete(`${orgId}:${userId}`);
          return [];
        }

        if (/FROM public\.event_subscriptions/i.test(sql) && /ANY\(event_types\)/i.test(sql)) {
          const [orgId, eventType] = params;
          if (orgId !== activeOrg) return [];
          const expectedType = eventType ?? "sales.threshold_reached";
          return Array.from(state.subscriptions.values()).filter(
            (s) => s.org_id === orgId && s.event_types.includes(expectedType),
          );
        }

        if (/INSERT INTO public\.domain_events/i.test(sql)) {
          const [orgId, eventId, userId, eventType, payloadJson, occurredAt] =
            params;
          if (orgId !== activeOrg) return [];
          const key = `${orgId}:${eventId}`;
          if (state.events.has(key)) return [];
          state.events.set(key, {
            org_id: orgId,
            event_id: eventId,
            user_id: userId,
            event_type: eventType,
            payload_json: JSON.parse(String(payloadJson)),
            occurred_at: String(occurredAt),
          });
          return [{ event_id: eventId }];
        }

        if (/FROM public\.orders o/i.test(sql) && /month_revenue/i.test(sql)) {
          const [orgId, month] = params;
          if (orgId !== activeOrg) return [{ month_revenue: 0 }];
          return [{ month_revenue: monthlyRevenueByOrg[`${orgId}:${month}`] ?? 0 }];
        }

        if (/FROM public\.domain_events/i.test(sql) && /event_id = \$2/i.test(sql)) {
          const [orgId, eventId] = params;
          if (orgId !== activeOrg) return [];
          const row = state.events.get(`${orgId}:${eventId}`);
          return row ? [row] : [];
        }

        if (/FROM public\.domain_events/i.test(sql)) {
          const [orgId, eventType] = params;
          if (orgId !== activeOrg) return [];
          return Array.from(state.events.values()).filter(
            (e) =>
              e.org_id === orgId &&
              (eventType === null || e.event_type === eventType),
          );
        }

        if (/INSERT INTO public\.sales_reports/i.test(sql)) {
          const [orgId, reportId, userId, year] = params;
          state.reports.set(`${orgId}:${reportId}`, {
            org_id: orgId,
            report_id: reportId,
            user_id: userId,
            report_year: year,
          });
          return [];
        }

        return [];
      },
    });

  return { state, router };
}

test("events queue fan-out isolates companies, deduplicates redeliveries, and emits threshold once per crossing", async () => {
  const { state, router } = createMemoryEventsDb({
    "org-a:2026-12": 1450,
    "org-b:2026-12": 100,
  });

  const memberships = [
    { userId: "u-a", orgId: "org-a", role: "admin" },
    { userId: "u-b", orgId: "org-b", role: "admin" },
  ];
  const d1 = createFakeD1(memberships, [
    { orgId: "org-a", tier: "shared", databaseBinding: "HYPERDRIVE" },
    { orgId: "org-b", tier: "enterprise", databaseBinding: "ENTERPRISE_HYPERDRIVE" },
  ]);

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

  const doMap = new Map();
  const userStateForTenant = (t) => {
    const objName = getUserStateObjectName(t);
    if (!doMap.has(objName)) {
      doMap.set(
        objName,
        createEngineUserStateClient(
          objName,
          new UserStateEngine(createMemoryStorage()),
        ),
      );
    }
    return doMap.get(objName);
  };

  await subscribeUserToEvents({
    forTenant: router(tenantA),
    userState: userStateForTenant(tenantA),
    tenant: tenantA,
    eventTypes: ["order.created", "sales.threshold_reached"],
    deliveryMode: "poll",
    monthlyThreshold: 1000,
  });

  await subscribeUserToEvents({
    forTenant: router(tenantB),
    userState: userStateForTenant(tenantB),
    tenant: tenantB,
    eventTypes: ["order.created", "sales.threshold_reached"],
    deliveryMode: "poll",
    monthlyThreshold: 1000,
  });

  const enqueued = [];
  const queue = {
    async send(msg) {
      enqueued.push(msg);
    },
  };

  await enqueueOrderCreatedEvent({
    queue,
    tenant: tenantA,
    requestId: "req-ord-1",
    order: {
      orderId: "ORD-501",
      orderDate: "2026-12-04",
      customerId: "CUST-01",
      customerName: "Bilal Hardware",
      itemCount: 3,
      orderTotal: 747,
    },
  });
  assert.equal(enqueued.length, 1);

  let ackCount = 0;
  const firstRun = await processDomainEventBatch({
    batch: {
      messages: [
        {
          body: enqueued[0],
          ack() {
            ackCount += 1;
          },
          retry() {},
        },
      ],
    },
    d1,
    tenantRouter: router,
    userStateForTenant,
  });

  assert.equal(firstRun.processed, 1);
  assert.equal(firstRun.thresholdsEmitted, 1);
  assert.equal(ackCount, 1);

  // Company A sees both order.created AND sales.threshold_reached with zero PII.
  const listA = await listRecentCompanyEvents({
    forTenant: router(tenantA),
    userState: userStateForTenant(tenantA),
    tenant: tenantA,
  });
  assert.equal(listA.events.length, 2);
  assert.ok(listA.events.some((e) => e.eventType === "order.created"));
  assert.ok(
    listA.events.some(
      (e) =>
        e.eventType === "sales.threshold_reached" &&
        e.payload.month === "2026-12" &&
        e.payload.suggestedAction === "generate_sales_report",
    ),
  );
  for (const evt of listA.events) {
    assert.equal("email" in evt.payload, false);
    assert.equal("phone" in evt.payload, false);
  }

  // Tenant isolation: Company B receives ZERO events from Company A!
  const listB = await listRecentCompanyEvents({
    forTenant: router(tenantB),
    userState: userStateForTenant(tenantB),
    tenant: tenantB,
  });
  assert.equal(listB.events.length, 0);

  // Duplicate Queue redelivery is ignored both in DB and UserState DO!
  const duplicateRun = await processDomainEventBatch({
    batch: {
      messages: [
        {
          body: enqueued[0],
          ack() {
            ackCount += 1;
          },
          retry() {},
        },
      ],
    },
    d1,
    tenantRouter: router,
    userStateForTenant,
  });
  assert.equal(duplicateRun.duplicates, 2);
  assert.equal(duplicateRun.thresholdsEmitted, 0);

  const listAAfterDup = await listRecentCompanyEvents({
    forTenant: router(tenantA),
    userState: userStateForTenant(tenantA),
    tenant: tenantA,
  });
  assert.equal(listAAfterDup.events.length, 2);
  assert.equal(state.events.size, 2);
});

test("reactToCompanyEvent connects threshold event to generate_sales_report task and rejects other companies", async () => {
  const { router } = createMemoryEventsDb({ "org-a:2026-12": 1200 });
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

  await router(tenantA)((tx) =>
    tx.query(
      `INSERT INTO public.domain_events (
         org_id, event_id, user_id, event_type, payload_json, occurred_at
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)`,
      [
        "org-a",
        "EVT-THR-2026-12-1000",
        "u-a",
        "sales.threshold_reached",
        JSON.stringify({
          month: "2026-12",
          totalRevenue: 1200,
          threshold: 1000,
          suggestedAction: "generate_sales_report",
        }),
        "2026-12-04T09:00:00Z",
      ],
    ),
  );

  let workflowCreated = null;
  const workflow = {
    async create({ id, params }) {
      workflowCreated = { id, params };
      return {
        id,
        async status() {
          return { status: "running" };
        },
        async sendEvent() {},
      };
    },
    async get(id) {
      return {
        id,
        async status() {
          return { status: "running" };
        },
        async sendEvent() {},
      };
    },
  };

  const task = await reactToCompanyEvent({
    forTenant: router(tenantA),
    workflow,
    tenant: tenantA,
    eventId: "EVT-THR-2026-12-1000",
  });
  assert.equal(task.triggeredByEventType, "sales.threshold_reached");
  assert.equal(task.year, 2026);
  assert.equal(workflowCreated.id, task.taskId);

  await assert.rejects(
    () =>
      reactToCompanyEvent({
        forTenant: router(tenantB),
        workflow,
        tenant: tenantB,
        eventId: "EVT-THR-2026-12-1000",
      }),
    /was not found/i,
  );
  assert.ok(d1);
});

test("MCP wire protocol negotiates io.modelcontextprotocol/events and dispatches events/subscribe, events/poll, and events/unsubscribe", async () => {
  const { router } = createMemoryEventsDb();
  const tenant = {
    orgId: "org-a",
    userId: "u-a",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
  const userState = createEngineUserStateClient(
    getUserStateObjectName(tenant),
    new UserStateEngine(createMemoryStorage()),
  );

  const server = new McpServer({ name: "stockroom-step-15-wire-test", version: "1.0.0" });
  createEventsExtension({ forTenant: router(tenant), userState, tenant }).attach(server);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-events-client", version: "1.0.0" });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const caps = client.getServerCapabilities();
  assert.ok(caps?.extensions?.[EVENTS_EXTENSION_ID]);
  assert.deepEqual(caps.extensions[EVENTS_EXTENSION_ID].deliveryModes, [
    "poll",
    "push",
    "webhook",
  ]);

  const sub = await client.request(
    {
      method: "events/subscribe",
      params: {
        eventTypes: ["order.created", "sales.threshold_reached"],
        deliveryMode: "poll",
        monthlyThreshold: 1500,
      },
    },
    z.looseObject({ monthlyThreshold: z.number() }),
  );
  assert.equal(sub.monthlyThreshold, 1500);

  const polled = await client.request(
    { method: "events/poll", params: { limit: 10 } },
    z.looseObject({ events: z.array(z.unknown()) }),
  );
  assert.equal(polled.events.length, 0);

  const unsub = await client.request(
    { method: "events/unsubscribe", params: {} },
    z.looseObject({ unsubscribed: z.boolean() }),
  );
  assert.equal(unsub.unsubscribed, true);

  await client.close();
  await server.close();
});

test("migration 0012 enforces RLS, wrangler binds stockroom-events-step-15, and src/index.ts attaches Events", async () => {
  const migrationSql = await readFile(
    new URL("../db/migrations/0012_domain_events.sql", import.meta.url),
    "utf8",
  );
  const wranglerSrc = await readFile(
    new URL("../wrangler.jsonc", import.meta.url),
    "utf8",
  );
  const indexSrc = await readFile(
    new URL("../src/index.ts", import.meta.url),
    "utf8",
  );

  assert.match(migrationSql, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(migrationSql, /FORCE ROW LEVEL SECURITY/i);
  assert.match(migrationSql, /REVOKE TRUNCATE ON public\.domain_events/i);
  assert.match(migrationSql, /REVOKE TRUNCATE ON public\.event_subscriptions/i);
  assert.match(wranglerSrc, /"queue":\s*"stockroom-events(-step-\d+)?"/);
  assert.match(wranglerSrc, /"dead_letter_queue":\s*"stockroom-events(-step-\d+)?-dlq"/);
  assert.match(indexSrc, /createEventsExtension/);
  assert.match(indexSrc, /list_recent_events/);
  assert.match(indexSrc, /react_to_event/);
});
