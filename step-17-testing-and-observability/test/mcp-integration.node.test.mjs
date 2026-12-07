import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  McpServer,
  createRequestStateCodec,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { installToolObservability, runWithSpan } from "../src/observability.ts";
import { listOrders, cancelOrder } from "../src/sales-queries.ts";
import {
  InsufficientScopeError,
  assertToolAuthorized,
  deriveHmacKeyMaterial,
  recordAuditEvent,
  requireDestructiveConfirmation,
  sha256Hex,
} from "../src/security.ts";

const HMAC_SECRET = "integration-test-hmac-secret-at-least-32-bytes";

function createScopedMcpHarness(tenant, grantedScopes, sharedDb, logs) {
  const codec = createRequestStateCodec({
    key: deriveHmacKeyMaterial(HMAC_SECRET),
    ttlSeconds: 300,
    bind: () => `${tenant.orgId}\0${tenant.userId}`,
  });
  const server = new McpServer(
    { name: "stockroom-integration", version: "1.0.0" },
    { requestState: { verify: (s, c) => codec.verify(s, c) } },
  );

  installToolObservability(server, {
    orgId: tenant.orgId,
    userId: tenant.userId,
    role: tenant.role,
    tier: tenant.tier,
    secretsToRedact: [HMAC_SECRET],
    emit: (line, level) => logs.push({ ...JSON.parse(line), level }),
  });

  const forTenant = async (fn) =>
    runWithSpan(
      {
        spanName: "db.transaction",
        orgId: tenant.orgId,
        attributes: { tenantTier: tenant.tier, dbOperation: "rls_tx" },
        emit: (line, level) => logs.push({ ...JSON.parse(line), level }),
      },
      () =>
        fn({
          async query(sql, params = []) {
            if (/SELECT o\.order_id, o\.order_date::text AS order_date/i.test(sql)) {
              const [orgId, orderId] = params;
              const match = sharedDb.orders.find(
                (o) => o.org_id === tenant.orgId && o.org_id === orgId && o.order_id === orderId,
              );
              return match ? [match] : [];
            }
            if (/UPDATE public\.orders[\s\S]*SET order_status = 'cancelled'/i.test(sql)) {
              const [orgId, orderId] = params;
              const match = sharedDb.orders.find(
                (o) => o.org_id === tenant.orgId && o.org_id === orgId && o.order_id === orderId,
              );
              if (!match) return [];
              match.order_status = "cancelled";
              return [match];
            }
            if (/FROM public\.orders/i.test(sql)) {
              return sharedDb.orders
                .filter((o) => o.org_id === tenant.orgId && o.order_id !== undefined)
                .map((o) => ({ ...o }));
            }
            if (/SELECT count\(\*\)::int AS total_count/i.test(sql)) {
              const count = sharedDb.orders.filter(
                (o) => o.org_id === tenant.orgId,
              ).length;
              return [{ total_count: count }];
            }
            if (/INSERT INTO public\.audit_logs/i.test(sql)) {
              sharedDb.auditLogs.push({
                orgId: params[0],
                userId: params[1],
                toolName: params[2],
                status: params[3],
                summary: params[5],
              });
              return [];
            }
            return [];
          },
        }),
    );

  server.registerTool(
    "list_orders",
    {
      description: "List tenant orders",
      inputSchema: { limit: z.number().int().min(1).max(25).default(10) },
    },
    async ({ limit }) => {
      assertToolAuthorized({
        toolName: "list_orders",
        grantedScopes,
        role: tenant.role,
      });
      const page = await forTenant((tx) =>
        listOrders(tx, tenant.orgId, { limit }),
      );
      return {
        content: [{ type: "text", text: `Found ${page.orders.length} order(s).` }],
        structuredContent: page,
      };
    },
  );

  server.registerTool(
    "cancel_order",
    {
      description: "Cancel order with destructive confirmation",
      inputSchema: {
        orderId: z.string().min(1),
        confirmationToken: z.string().optional(),
        confirmationText: z.string().optional(),
      },
    },
    async (args, extra) => {
      try {
        assertToolAuthorized({
          toolName: "cancel_order",
          grantedScopes,
          role: tenant.role,
        });
      } catch (err) {
        if (err instanceof InsufficientScopeError) {
          return {
            isError: true,
            content: [{ type: "text", text: err.message }],
          };
        }
        throw err;
      }

      const gate = await requireDestructiveConfirmation({
        server,
        ctx: extra,
        requestStateCodec: codec,
        secret: HMAC_SECRET,
        tenant,
        toolName: "cancel_order",
        argsDigest: await sha256Hex(args.orderId),
        expectedText: args.orderId,
        promptMessage: `Cancel order ${args.orderId}`,
        confirmationToken: args.confirmationToken,
        confirmationText: args.confirmationText,
      });

      if (!gate.confirmed) {
        return gate.result;
      }

      const cancelled = await forTenant((tx) =>
        cancelOrder(tx, tenant.orgId, args.orderId),
      );
      await recordAuditEvent({
        forTenant,
        tenant,
        toolName: "cancel_order",
        action: "cancel",
        outcome: "confirmed",
        detailSummary: `Cancelled ${args.orderId}`,
        requestId: "req-cancel-test",
      });

      return {
        content: [{ type: "text", text: `Cancelled ${cancelled.orderId}` }],
        structuredContent: cancelled,
      };
    },
  );

  return server;
}

test("end-to-end MCP integration isolates companies, emits structured logs/spans, and blocks cross-tenant cancel replay", async () => {
  const sharedDb = {
    orders: [
      {
        org_id: "org-alpha",
        order_id: "ORD-A-1",
        order_date: "2026-12-01",
        order_status: "pending",
        order_note: null,
        customer_id: "CUST-A",
        customer_name: "Alpha Store",
        customer_city: "Lahore",
        item_count: 1,
        total_units: 2,
        order_total: 150,
      },
      {
        org_id: "org-beta",
        order_id: "ORD-B-1",
        order_date: "2026-12-01",
        order_status: "pending",
        order_note: null,
        customer_id: "CUST-B",
        customer_name: "Beta Store",
        customer_city: "Karachi",
        item_count: 1,
        total_units: 4,
        order_total: 400,
      },
    ],
    auditLogs: [],
  };

  const telemetry = [];
  const serverA = createScopedMcpHarness(
    { orgId: "org-alpha", userId: "u-alpha", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" },
    ["mcp:read", "mcp:write"],
    sharedDb,
    telemetry,
  );
  const serverB = createScopedMcpHarness(
    { orgId: "org-beta", userId: "u-beta", role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" },
    ["mcp:read"],
    sharedDb,
    telemetry,
  );

  const clientA = new Client({ name: "int-a", version: "1.0.0" });
  const clientB = new Client({ name: "int-b", version: "1.0.0" });
  const [ctA, stA] = InMemoryTransport.createLinkedPair();
  const [ctB, stB] = InMemoryTransport.createLinkedPair();

  await Promise.all([
    serverA.connect(stA),
    clientA.connect(ctA),
    serverB.connect(stB),
    clientB.connect(ctB),
  ]);

  const listA = await clientA.callTool({ name: "list_orders", arguments: { limit: 10 } });
  assert.equal(listA.structuredContent.orders.length, 1);
  assert.equal(listA.structuredContent.orders[0].orderId, "ORD-A-1");

  const listB = await clientB.callTool({ name: "list_orders", arguments: { limit: 10 } });
  assert.equal(listB.structuredContent.orders.length, 1);
  assert.equal(listB.structuredContent.orders[0].orderId, "ORD-B-1");

  // Two-call confirmation flow for Company A admin
  const step1 = await clientA.callTool({ name: "cancel_order", arguments: { orderId: "ORD-A-1" } });
  const token = step1.structuredContent.confirmationToken;
  assert.ok(token);

  // Company B (read-only) cannot invoke cancel_order OR replay Company A's token
  const deniedB = await clientB.callTool({
    name: "cancel_order",
    arguments: { orderId: "ORD-A-1", confirmationToken: token, confirmationText: "ORD-A-1" },
  });
  assert.equal(deniedB.isError, true);

  // Company A confirms validly
  const step2 = await clientA.callTool({
    name: "cancel_order",
    arguments: { orderId: "ORD-A-1", confirmationToken: token, confirmationText: "ORD-A-1" },
  });
  assert.equal(step2.isError, undefined, `Unexpected error from step2: ${JSON.stringify(step2)}`);
  assert.equal(sharedDb.orders[0].order_status, "cancelled");
  assert.equal(sharedDb.orders[1].order_status, "pending");

  const toolLogs = telemetry.filter((e) => e.event === "mcp.tool.call");
  const spans = telemetry.filter((e) => e.event === "trace.span");
  assert.ok(toolLogs.some((e) => e.tool === "cancel_order" && e.orgId === "org-alpha" && e.result === "ok"));
  assert.ok(toolLogs.some((e) => e.tool === "cancel_order" && e.orgId === "org-beta" && e.result === "error"));
  assert.ok(spans.some((s) => s.spanName === "db.transaction" && s.status === "ok"));

  await Promise.all([
    clientA.close(),
    serverA.close(),
    clientB.close(),
    serverB.close(),
  ]);
});
