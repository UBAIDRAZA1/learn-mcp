import assert from "node:assert/strict";
import { test } from "node:test";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  classifyErrorType,
  emitStructuredToolLog,
  installToolObservability,
  runWithSpan,
} from "../src/observability.ts";
import { InsufficientScopeError } from "../src/security.ts";

test("emitStructuredToolLog emits JSON fields and redacts secrets and connection strings", () => {
  const captured = [];
  const secretToken = "super-secret-jwt-value-999";
  const pgUrl = "postgresql://stockroom_app:topsecretpass@ep-db.neon.tech/neondb?sslmode=require";

  const entry = emitStructuredToolLog(
    {
      requestId: "req-101",
      tool: "create_order",
      orgId: "org-alpha",
      userId: "user-7",
      role: "member",
      tier: "shared",
      durationMs: 42.6,
      result: "error",
      errorType: "RecoverableToolError",
      errorMessage: `Query failed against ${pgUrl} using Bearer ${secretToken}`,
    },
    {
      secretsToRedact: [secretToken],
      emit: (line, level) => captured.push({ line, level }),
    },
  );

  assert.equal(captured.length, 1);
  assert.equal(captured[0].level, "error");
  const parsed = JSON.parse(captured[0].line);
  assert.equal(parsed.event, "mcp.tool.call");
  assert.equal(parsed.tool, "create_order");
  assert.equal(parsed.orgId, "org-alpha");
  assert.equal(parsed.userId, "user-7");
  assert.equal(parsed.durationMs, 43);
  assert.equal(parsed.result, "error");
  assert.equal(parsed.errorMessage.includes(secretToken), false);
  assert.equal(parsed.errorMessage.includes("topsecretpass"), false);
  assert.equal(entry.errorMessage.includes("[REDACTED"), true);
});

test("runWithSpan logs ok and error custom spans with timing and errorType", async () => {
  const events = [];

  const result = await runWithSpan(
    {
      spanName: "db.transaction",
      requestId: "req-span-1",
      orgId: "org-beta",
      attributes: { tenantTier: "enterprise", dbOperation: "rls_tx" },
      emit: (line, level) => events.push({ ...JSON.parse(line), level }),
    },
    async () => "ok-value",
  );

  assert.equal(result, "ok-value");
  assert.equal(events[0].event, "trace.span");
  assert.equal(events[0].spanName, "db.transaction");
  assert.equal(events[0].orgId, "org-beta");
  assert.equal(events[0].status, "ok");
  assert.equal(events[0].attributes.tenantTier, "enterprise");

  await assert.rejects(
    () =>
      runWithSpan(
        {
          spanName: "queue.consume.imports",
          orgId: "org-beta",
          emit: (line, level) => events.push({ ...JSON.parse(line), level }),
        },
        async () => {
          throw new InsufficientScopeError("mcp:write");
        },
      ),
    /Forbidden/,
  );

  assert.equal(events[1].status, "error");
  assert.equal(events[1].errorType, "InsufficientScopeError");
  assert.equal(events[1].level, "error");
});

test("installToolObservability automatically wraps McpServer tools for ok, isError, and thrown calls", async () => {
  const logs = [];
  const server = new McpServer({ name: "obs-test", version: "1.0.0" });

  installToolObservability(server, {
    orgId: "org-obs",
    userId: "user-obs",
    role: "admin",
    tier: "shared",
    secretsToRedact: ["secret-key-abc"],
    emit: (line, level) => logs.push({ ...JSON.parse(line), level }),
  });

  server.registerTool(
    "ping_ok",
    { description: "Success test tool", inputSchema: { label: z.string() } },
    async ({ label }) => ({
      content: [{ type: "text", text: `pong:${label}` }],
    }),
  );

  server.registerTool(
    "ping_fail",
    { description: "Error test tool", inputSchema: {} },
    async () => ({
      isError: true,
      content: [{ type: "text", text: "Failed with secret-key-abc" }],
    }),
  );

  const client = new Client({ name: "obs-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const okRes = await client.callTool({ name: "ping_ok", arguments: { label: "v1" } });
  assert.equal(okRes.isError, undefined);

  const errRes = await client.callTool({ name: "ping_fail", arguments: {} });
  assert.equal(errRes.isError, true);

  assert.equal(logs.length, 2);
  assert.equal(logs[0].tool, "ping_ok");
  assert.equal(logs[0].result, "ok");
  assert.equal(logs[0].orgId, "org-obs");
  assert.equal(logs[0].userId, "user-obs");

  assert.equal(logs[1].tool, "ping_fail");
  assert.equal(logs[1].result, "error");
  assert.equal(logs[1].errorType, "ToolReturnedError");
  assert.equal(logs[1].errorMessage.includes("secret-key-abc"), false);
  assert.equal(classifyErrorType(new Error("boom")), "Error");

  await client.close();
  await server.close();
});
