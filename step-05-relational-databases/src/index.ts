import "./zod-bootstrap";
import {
  McpServer,
  type CallToolResult,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { auth, mcpResource, publicBaseUrl } from "./auth";
import { migrateAuthDatabase } from "./auth-migrations";
import { createNeonExecutor } from "./db";
import { isMigrationAuthorized } from "./migration-auth";
import {
  getOAuthAuthorizationRedirect,
  getOAuthConsentQuery,
} from "./oauth-flow";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  answerBusinessQuestion,
  compareDesigns,
  describeSchema,
  type QueryExecutor,
} from "./sales-queries";

export interface TenantIdentity {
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

function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export function createSalesMcpServer(
  ctx: McpRequestContext,
  dbOverride?: QueryExecutor,
): McpServer {
  const identity = identityFromContext(ctx);
  const server = new McpServer({
    name: "stockroom-step-05",
    version: "1.0.0",
  });

  const getDb = (): QueryExecutor =>
    dbOverride ?? createNeonExecutor(env.DATABASE_URL);

  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales database schema",
      description:
        "Inspect Stockroom's 3NF Neon Postgres sales schema (tables, columns, primary/foreign keys, constraints, and company row counts). Use this first when asked how the database is designed or why unit_price appears on order_items. Optionally include staging.flat_sales to compare against the original spreadsheet.",
      inputSchema: z.object({
        includeStaging: z
          .boolean()
          .default(false)
          .describe(
            "Set true to also inspect the denormalized staging.flat_sales spreadsheet table.",
          ),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        tables: z.array(
          z.object({
            schema: z.string(),
            table: z.string(),
            rowCount: z.number().int(),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                nullable: z.boolean(),
              }),
            ),
            constraints: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                definition: z.string(),
              }),
            ),
          }),
        ),
        designNotes: z.array(z.string()),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ includeStaging }) => {
      try {
        const result = await describeSchema(getDb(), identity.orgId, includeStaging);
        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: {
            orgId: result.orgId,
            tables: result.tables,
            designNotes: result.designNotes,
          },
        };
      } catch (error) {
        return toolError(
          `Failed to describe sales schema: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a Stockroom sales question",
      description:
        "Answer one of ten fixed, parameterized business questions from the normalized 3NF Neon sales tables for the signed-in user's company (monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, average_order_value, repeat_customers, cancelled_or_refunded_orders, price_history_vs_catalog, recent_orders). Use this for any revenue, customer, product, or order metrics question.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe("Named business question to run against the company's 3NF sales tables."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Maximum number of rows to return for ranked or list questions."),
      }),
      outputSchema: z.object({
        question: z.enum(BUSINESS_QUESTIONS),
        title: z.string(),
        description: z.string(),
        rowCount: z.number().int(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ question, limit }) => {
      try {
        const result = await answerBusinessQuestion(
          getDb(),
          identity.orgId,
          question,
          limit,
        );
        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: {
            question: result.question,
            title: result.title,
            description: result.description,
            rowCount: result.rowCount,
            rows: result.rows,
          },
        };
      } catch (error) {
        return toolError(
          `Failed to answer business question: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat spreadsheet vs 3NF design",
      description:
        "Run a fixed side-by-side query against staging.flat_sales and the normalized 3NF tables for the signed-in user's company to expose anomalies in the flat spreadsheet (customer_city_conflicts, multi_item_cell_distortion, catalog_price_drift, category_revenue_totals). Use this when asked why the old spreadsheet caused errors such as conflicting customer cities or broken totals.",
      inputSchema: z.object({
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .default("customer_city_conflicts")
          .describe("Which anomaly comparison to run between flat and normalized designs."),
      }),
      outputSchema: z.object({
        comparison: z.enum(DESIGN_COMPARISONS),
        anomalyExplanation: z.string(),
        flatResult: z.array(z.record(z.string(), z.unknown())),
        normalizedResult: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ comparison }) => {
      try {
        const result = await compareDesigns(getDb(), identity.orgId, comparison);
        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: {
            comparison: result.comparison,
            anomalyExplanation: result.anomalyExplanation,
            flatResult: result.flatResult,
            normalizedResult: result.normalizedResult,
          },
        };
      } catch (error) {
        return toolError(
          `Failed to compare database designs: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description: "Admin-only tool that lists members of the signed-in user's company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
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

export const mcpHandler = createMcpHandler(
  (ctx) => createSalesMcpServer(ctx),
  { route: "/mcp" },
);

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
        <p>Connect an MCP client using the <code>/mcp</code> endpoint to explore Stockroom's Neon Postgres sales schema and metrics.</p>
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
        <p>The client may read your Stockroom company's sales schema and business metrics.</p>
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
