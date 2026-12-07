import "./zod-bootstrap";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type CallToolResult,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { auth, mcpResource, publicBaseUrl } from "./auth";
import { migrateAuthDatabase } from "./auth-migrations";
import { isMigrationAuthorized } from "./migration-auth";
import {
  getOAuthAuthorizationRedirect,
  getOAuthConsentQuery,
} from "./oauth-flow";

const noteSchema = z.object({
  id: z.string().uuid(),
  content: z.string().min(1).max(2000),
  createdAt: z.iso.datetime(),
});

type Note = z.infer<typeof noteSchema>;

interface TenantIdentity {
  userId: string;
  orgId: string;
  role: "member" | "admin";
  email?: string;
}

function identityFromContext(ctx: McpRequestContext): TenantIdentity {
  const props = ctx.authInfo?.extra;
  if (!props) throw new Error("Authenticated MCP identity is missing.");

  const userId = typeof props.userId === "string" ? props.userId : "";
  const orgId = typeof props.orgId === "string" ? props.orgId : "";
  const role = props.role === "admin" ? "admin" : "member";
  const email = typeof props.email === "string" ? props.email : undefined;
  if (!userId || !orgId) throw new Error("Authenticated MCP identity is incomplete.");

  return { userId, orgId, role, email };
}

function notePrefix(identity: TenantIdentity): string {
  return `org:${identity.orgId}:user:${identity.userId}:note:`;
}

function noteIdSchema(): z.ZodString {
  return z
    .string()
    .uuid()
    .describe("The UUID returned when the note was created.");
}

async function readNote(identity: TenantIdentity, key: string): Promise<Note | null> {
  const stored = await env.NOTES.get<unknown>(key, "json");
  if (stored === null) return null;

  const parsed = noteSchema.safeParse(stored);
  if (!parsed.success) {
    throw new Error(`Stored note at ${key} is invalid: ${parsed.error.message}`);
  }

  const id = key.slice(notePrefix(identity).length);
  if (parsed.data.id !== id) {
    throw new Error(`Stored note ID does not match its KV key: ${key}`);
  }
  return parsed.data;
}

function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function createServer(ctx: McpRequestContext): McpServer {
  const identity = identityFromContext(ctx);
  const server = new McpServer({
    name: "stockroom-step-04",
    version: "1.0.0",
  });

  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const prefix = notePrefix(identity);
      const notes: Note[] = [];
      let cursor: string | undefined;

      do {
        const page = await env.NOTES.list({
          prefix,
          limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        const found = await Promise.all(
          page.keys.map((key) => readNote(identity, key.name)),
        );
        notes.push(...found.filter((note): note is Note => note !== null));
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor !== undefined);

      return {
        resources: notes.map((note) => ({
          uri: `note://${note.id}`,
          name: `Stockroom note ${note.id}`,
          title: `Account note ${note.id}`,
          description: `Created ${note.createdAt}`,
          mimeType: "text/plain",
        })),
      };
    },
  });

  server.registerResource(
    "stockroom-notes",
    noteTemplate,
    {
      title: "Stockroom account notes",
      description: "Read a Stockroom account note belonging to the signed-in user.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = variables.id;
      if (typeof id !== "string" || !noteIdSchema().safeParse(id).success) {
        throw new ResourceNotFoundError(
          uri.href,
          "The note URI must contain a valid note UUID.",
        );
      }

      const note = await readNote(identity, `${notePrefix(identity)}${id}`);
      if (note === null) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note was found for ${uri.href}.`,
        );
      }
      return {
        contents: [{
          uri: uri.href,
          text: note.content,
          mimeType: "text/plain",
        }],
      };
    },
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize account notes",
      description: "Summarize the signed-in user's Stockroom account notes.",
      argsSchema: z.object({
        tag: z.string().trim().min(1).optional(),
      }),
    },
    ({ tag }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Summarize only the signed-in user's Stockroom account notes. ${
            tag
              ? `Focus on notes matching ${JSON.stringify(tag)}.`
              : "No tag filter was provided."
          } Use list_notes, get_note and note:// resources. Cite note IDs and do not invent details.`,
        },
      }],
    }),
  );

  const listNotesInput = z.object({
    limit: z.number().int().min(1).max(100).default(20),
    cursor: z.string().min(1).max(2048).optional(),
  });
  const listNotesOutput = z.object({
    notes: z.array(noteSchema),
    hasMore: z.boolean(),
    nextCursor: z.string().optional(),
  });
  const getNoteOutput = z.object({ note: noteSchema });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description: "List the signed-in user's Stockroom notes only.",
      inputSchema: listNotesInput,
      outputSchema: listNotesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ limit, cursor }) => {
      const page = await env.NOTES.list({
        prefix: notePrefix(identity),
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const found = await Promise.all(
        page.keys.map((key) => readNote(identity, key.name)),
      );
      const notes = found.filter((note): note is Note => note !== null);
      const result = page.list_complete
        ? { notes, hasMore: false }
        : { notes, hasMore: true, nextCursor: page.cursor };
      return {
        content: [{
          type: "text",
          text: notes.length
            ? `Found ${notes.length} note(s):\n${notes.map((note) => `${note.id}: ${note.content}`).join("\n")}`
            : "No notes found.",
        }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get an account note",
      description: "Fetch one of the signed-in user's account notes.",
      inputSchema: z.object({ id: noteIdSchema() }),
      outputSchema: getNoteOutput,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ id }) => {
      const note = await readNote(identity, `${notePrefix(identity)}${id}`);
      if (!note) return toolError(`No note was found with ID ${id}.`);
      return {
        content: [{ type: "text", text: `Note ${note.id}: ${note.content}` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description: "Save a note owned by the signed-in user and company.",
      inputSchema: z.object({
        content: z.string().trim().min(1).max(2000),
      }),
      outputSchema: getNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ content }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        content,
        createdAt: new Date().toISOString(),
      };
      await env.NOTES.put(
        `${notePrefix(identity)}${note.id}`,
        JSON.stringify(note),
      );
      mcpHandler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Created note ${note.id}.` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description: "Permanently delete one of the signed-in user's account notes.",
      inputSchema: z.object({ id: noteIdSchema() }),
      outputSchema: z.object({ id: z.string().uuid(), deleted: z.boolean() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ id }) => {
      const key = `${notePrefix(identity)}${id}`;
      const note = await readNote(identity, key);
      if (!note) return toolError(`No note was found with ID ${id}; nothing was deleted.`);
      await env.NOTES.delete(key);
      mcpHandler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description: "Admin-only tool that lists members of the signed-in user's company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({
          userId: z.string(),
          name: z.string(),
          email: z.string(),
          role: z.string(),
        })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      if (identity.role !== "admin") {
        return toolError("Forbidden: only company admins may list company members.");
      }

      const result = await env.DB.prepare(
        `SELECT member."userId" AS userId, user.name, user.email, member.role
         FROM member
         INNER JOIN user ON user.id = member."userId"
         WHERE member."organizationId" = ?
         ORDER BY user.name ASC`,
      )
        .bind(identity.orgId)
        .all<{ userId: string; name: string; email: string; role: string }>();

      return {
        content: [{
          type: "text",
          text: `Found ${result.results.length} company member(s).`,
        }],
        structuredContent: { members: result.results },
      };
    },
  );

  return server;
}

export const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

async function resolveIdentity(
  claims: Record<string, unknown>,
): Promise<TenantIdentity> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!userId) throw new Error("The access token has no subject.");

  let resolvedOrgId = orgId;
  if (!resolvedOrgId) {
    const membership = await env.DB.prepare(
      `SELECT "organizationId" AS organizationId
       FROM member
       WHERE "userId" = ?
       ORDER BY "createdAt" ASC
       LIMIT 1`,
    )
      .bind(userId)
      .first<{ organizationId: string }>();
    resolvedOrgId = membership?.organizationId ?? "";
  }
  if (!resolvedOrgId) throw new Error("The user has no company membership.");

  const membership = await env.DB.prepare(
    `SELECT member.role, user.email
     FROM member
     INNER JOIN user ON user.id = member."userId"
     WHERE member."userId" = ? AND member."organizationId" = ?
     LIMIT 1`,
  )
    .bind(userId, resolvedOrgId)
    .first<{ role: string; email: string }>();

  if (!membership) throw new Error("The user is no longer a member of this company.");

  return {
    userId,
    orgId: resolvedOrgId,
    role: membership.role === "admin" ? "admin" : "member",
    email: membership.email,
  };
}

const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const identity = await resolveIdentity(claims);
    return mcpHandler.fetch(request, {
      authInfo: {
        token: request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
        clientId: "better-auth",
        scopes: typeof claims.scope === "string"
          ? claims.scope.split(" ")
          : Array.isArray(claims.scope)
            ? claims.scope.filter((scope): scope is string => typeof scope === "string")
            : [],
        expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
        resource: new URL(mcpResource),
        extra: {
          userId: identity.userId,
          orgId: identity.orgId,
          role: identity.role,
          email: identity.email,
        },
      },
    });
  },
  {
    resource: mcpResource,
  },
);

function html(title: string, body: string): Response {
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font-family:system-ui;margin:3rem auto;max-width:32rem">${body}</body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export default {
  async fetch(request, workerEnv, ctx) {
    const url = new URL(request.url);

    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/oauth2/") ||
      url.pathname.startsWith("/.well-known/")
    ) {
      return auth.handler(request);
    }

    if (url.pathname === "/") {
      return html("Stockroom MCP server", `
        <h1>Stockroom MCP server is ready</h1>
        <p>Connect an MCP client using the <code>/mcp</code> endpoint.</p>
      `);
    }

    if (url.pathname === "/sign-in") {
      const redirect = getOAuthAuthorizationRedirect(url.searchParams);
      const successUrl = JSON.stringify(redirect);
      return html("Stockroom sign in", `
        <h1>Sign in to Stockroom</h1>
        <form id="sign-in">
          <label>Email<br><input name="email" type="email" required></label><br><br>
          <label>Password<br><input name="password" type="password" required></label><br><br>
          <button type="submit">Sign in</button>
        </form>
        <script>
          document.querySelector("#sign-in").addEventListener("submit", async (event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const response = await fetch("/api/auth/sign-in/email", {
              method:"POST",
              headers:{ "content-type":"application/json" },
              credentials:"include",
              body:JSON.stringify({ email:data.get("email"), password:data.get("password") })
            });
            if (response.ok) location.href=${successUrl} || "/";
            else alert(await response.text());
          });
        </script>
      `);
    }

    if (url.pathname === "/consent") {
      const oauthQuery = getOAuthConsentQuery(url.searchParams);
      if (!oauthQuery) {
        return new Response("Missing signed OAuth query.", { status: 400 });
      }
      const oauthQueryJson = JSON.stringify(oauthQuery);
      return html("Stockroom authorization", `
        <h1>Authorize this MCP client?</h1>
        <p>The client may read and change your Stockroom account notes.</p>
        <form id="consent">
          <button name="accept" value="true" type="submit">Allow</button>
          <button name="accept" value="false" type="submit">Deny</button>
        </form>
        <script>
          document.querySelector("#consent").addEventListener("submit", async (event) => {
            event.preventDefault();
            const accept = event.submitter?.value === "true";
            const response = await fetch("/api/auth/oauth2/consent", {
              method:"POST",
              headers:{ "content-type":"application/json" },
              credentials:"include",
              body:JSON.stringify({ accept, oauth_query:${oauthQueryJson} })
            });
            if (!response.ok) return alert(await response.text());
            const result = await response.json();
            if (result.redirect && result.url) location.href=result.url;
            else if (result.url) location.href=result.url;
          });
        </script>
      `);
    }

    if (url.pathname === "/auth/migrate") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", {
          status: 405,
          headers: { Allow: "POST" },
        });
      }
      if (
        !(await isMigrationAuthorized(request, workerEnv.MIGRATION_SECRET))
      ) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      const migrations = await migrateAuthDatabase(auth.options);
      if (migrations.created.length === 0 && migrations.added.length === 0) {
        return Response.json({ message: "No migrations needed" });
      }
      return Response.json(migrations);
    }

    if (url.pathname === "/mcp") {
      return protectedMcp(request);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
