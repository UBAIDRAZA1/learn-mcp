import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mcpHandler } from "../src/index";
import { auth } from "../src/auth";
import { migrateAuthDatabase } from "../src/auth-migrations";

const endpoint = "http://localhost:8787/mcp";

let requestId = 0;

async function clearNotes() {
  let cursor: string | undefined;
  do {
    const page = await env.NOTES.list({ prefix: "org:", limit: 100, cursor });
    await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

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
            name: "step-04-tests",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  return mcpHandler.fetch(request, {
    authInfo: {
      token: "test-token",
      clientId: "step-04-tests",
      scopes: ["mcp:read", "mcp:write"],
      extra: props,
    },
  });
}

async function insertUser(id: string, name: string, email: string) {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, name, email, 0, now, now)
    .run();
}

async function insertOrganization(id: string) {
  await env.DB.prepare(
    `INSERT INTO organization (id, name, slug, "createdAt")
     VALUES (?, ?, ?, ?)`,
  )
    .bind(id, `Test ${id}`, `test-${id}`, Date.now())
    .run();
}

describe("Step 04 authorization and tenant isolation", () => {
  beforeAll(async () => {
    await migrateAuthDatabase(auth.options);
  });

  beforeEach(async () => {
    await clearNotes();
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

  it("does not expose another user's note", async () => {
    const alice = await callTool(
      "create_note",
      { content: "Alice's private follow-up" },
      { userId: "alice", orgId: "org-a", role: "member" },
    );
    expect(alice.status).toBe(200);
    const created = await alice.json<{
      result: { structuredContent: { note: { id: string } } };
    }>();
    const noteId = created.result.structuredContent.note.id;

    const bob = await callTool(
      "get_note",
      { id: noteId },
      { userId: "bob", orgId: "org-a", role: "member" },
    );
    expect(bob.status).toBe(200);
    const result = await bob.json<{
      result: { isError?: boolean; content: Array<{ text?: string }> };
    }>();
    expect(result.result.isError).toBe(true);
  });

  it("returns a clear forbidden result when a member lists company members", async () => {
    await insertOrganization("org-a");
    await insertUser("member-1", "Member One", "member@example.com");
    await env.DB.prepare(
      `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind("membership-1", "org-a", "member-1", "member", Date.now())
      .run();

    const response = await callTool(
      "list_company_members",
      {},
      { userId: "member-1", orgId: "org-a", role: "member" },
    );
    const body = await response.json<{
      result: { isError?: boolean; content: Array<{ text?: string }> };
    }>();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toContain("Forbidden");
  });

  it("allows an admin to list only members in their company", async () => {
    await insertOrganization("org-a");
    await insertOrganization("org-b");
    await insertUser("admin-1", "Admin One", "admin@example.com");
    await insertUser("member-1", "Member One", "member@example.com");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("m-admin", "org-a", "admin-1", "admin", Date.now()),
      env.DB.prepare(
        `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("m-member", "org-a", "member-1", "member", Date.now()),
      env.DB.prepare(
        `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
         VALUES (?, ?, ?, ?, ?)`,
      ).bind("m-other", "org-b", "member-1", "member", Date.now()),
    ]);

    const response = await callTool(
      "list_company_members",
      {},
      { userId: "admin-1", orgId: "org-a", role: "admin" },
    );
    const body = await response.json<{
      result: { structuredContent: { members: Array<{ userId: string }> } };
    }>();
    expect(body.result.structuredContent.members.map((member) => member.userId))
      .toEqual(["admin-1", "member-1"]);
  });
});
