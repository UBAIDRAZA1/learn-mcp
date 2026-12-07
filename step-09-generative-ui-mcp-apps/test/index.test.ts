import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { migrateAuthDatabase } from "../src/auth-migrations";
import type { TenantRunner } from "../src/db";
import { createEmbedder } from "../src/embeddings";
import { createSalesMcpServer } from "../src/index";
import type { QueryExecutor } from "../src/sales-queries";
import { createMcpHandler } from "agents/mcp/server";

const endpoint = "http://localhost:8787/mcp";

let requestId = 0;

function createMockRunner(): TenantRunner {
  const tx: QueryExecutor = {
    async query() {
      return [];
    },
  };
  return <T>(fn: (executor: QueryExecutor) => Promise<T>): Promise<T> => fn(tx);
}

const testHandler = createMcpHandler(
  (ctx) =>
    createSalesMcpServer(ctx, {
      tenantRunner: () => createMockRunner(),
      embedder: createEmbedder({ useTestEmbedder: true }),
    }),
  { route: "/mcp" },
);

function callTool(
  name: string,
  args: Record<string, unknown>,
  props: Record<string, unknown>,
) {
  const id = ++requestId;
  const request = new Request(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-method": "tools/call",
      "mcp-name": name,
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "step-09-tests",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  return testHandler.fetch(request, {
    authInfo: {
      token: "test-token",
      clientId: "step-09-tests",
      scopes: ["mcp:read", "mcp:write"],
      extra: props,
    },
  });
}

describe("Step 09 MCP Apps widgets server", () => {
  beforeAll(async () => {
    await migrateAuthDatabase(auth.options);
  });

  beforeEach(async () => {
    await env.DB.exec(`
      DELETE FROM invitation;
      DELETE FROM member;
      DELETE FROM organization;
      DELETE FROM "user";
    `);
  });

  it("rejects MCP requests without a bearer token", async () => {
    const response = await exports.default.fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      "resource_metadata",
    );
  });

  it("returns preloaded company context from open_order_form", async () => {
    const response = await callTool(
      "open_order_form",
      {},
      {
        userId: "member-1",
        orgId: "org-a",
        role: "member",
        tier: "shared",
        databaseBinding: "HYPERDRIVE",
      },
    );
    expect(response.status).toBe(200);
    const body = await response.json<{
      result: { structuredContent: { customers: unknown[]; products: unknown[] } };
    }>();
    expect(body.result.structuredContent.customers).toEqual([]);
    expect(body.result.structuredContent.products).toEqual([]);
  });
});
