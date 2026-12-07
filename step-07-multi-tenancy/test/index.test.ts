import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { migrateAuthDatabase } from "../src/auth-migrations";
import { createSalesMcpServer } from "../src/index";
import type { QueryExecutor } from "../src/sales-queries";
import type { TenantRunner } from "../src/db";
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
            name: "step-07-tests",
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
      clientId: "step-07-tests",
      scopes: ["mcp:read", "mcp:write"],
      extra: props,
    },
  });
}

describe("Step 07 multi-tenant MCP server", () => {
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

  it("forbids non-admins from updating company settings", async () => {
    const response = await callTool(
      "update_company_settings",
      { currency: "PKR", fiscalYearStartMonth: 7, salesAlertThreshold: 1000 },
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
      result: { isError?: boolean; content: Array<{ text?: string }> };
    }>();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toContain("Forbidden");
  });
});
