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
import { auth, mcpResource } from "./auth";
import { migrateAuthDatabase } from "./auth-migrations";
import {
  createTenantRunner,
  resolvePostgresConnectionString,
  type TenantRunner,
} from "./db";
import { isMigrationAuthorized } from "./migration-auth";
import {
  getOAuthAuthorizationRedirect,
  getOAuthConsentQuery,
} from "./oauth-flow";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  ORDER_STATUSES,
  RecoverableToolError,
  SUMMARY_GROUPS,
  answerBusinessQuestion,
  compareDesigns,
  createOrder,
  describeSchema,
  getSalesSummary,
  listOrders,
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

function sanitizeToolFailure(action: string, error: unknown): CallToolResult {
  if (error instanceof RecoverableToolError) {
    return toolError(error.message);
  }
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : undefined;
  console.error(`${action} failed`, { code });
  return toolError(
    `Unable to ${action}. Verify your database configuration and input values.`,
  );
}

export function createSalesMcpServer(
  ctx: McpRequestContext,
  tenantRunnerOverride?: TenantRunner,
): McpServer {
  const identity = identityFromContext(ctx);
  const server = new McpServer({
    name: "stockroom-step-06",
    version: "1.0.0",
  });

  const forTenant: TenantRunner =
    tenantRunnerOverride ??
    ((fn) =>
      createTenantRunner(
        resolvePostgresConnectionString(env),
        identity.orgId,
      )(fn));

  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales database schema",
      description:
        "Inspect Stockroom's 3NF Neon Postgres sales schema (tables, columns, primary/foreign keys, constraints, and company row counts). Optionally include staging.flat_sales to compare against the original spreadsheet.",
      inputSchema: z.object({
        includeStaging: z
          .boolean()
          .default(false)
          .describe("Set true to also inspect staging.flat_sales."),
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
        const result = await forTenant((tx) =>
          describeSchema(tx, identity.orgId, includeStaging),
        );
        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: {
            orgId: result.orgId,
            tables: result.tables,
            designNotes: result.designNotes,
          },
        };
      } catch (error) {
        return sanitizeToolFailure("describe sales schema", error);
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List company orders (paginated)",
      description:
        "Page through your company's orders with optional filters for date range (dateFrom/dateTo), customerId, productId, and status. Uses cursor pagination (pass nextCursor for the next page) so results stay compact.",
      inputSchema: z.object({
        dateFrom: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Inclusive start date (YYYY-MM-DD)."),
        dateTo: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Inclusive end date (YYYY-MM-DD)."),
        customerId: z.string().trim().min(1).max(64).optional(),
        productId: z.string().trim().min(1).max(64).optional(),
        status: z.enum(ORDER_STATUSES).optional(),
        limit: z.number().int().min(1).max(50).default(10),
        cursor: z.string().min(1).max(512).optional(),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            orderId: z.string(),
            orderDate: z.string(),
            orderStatus: z.enum(ORDER_STATUSES),
            customerId: z.string(),
            customerName: z.string(),
            customerCity: z.string(),
            itemCount: z.number().int(),
            orderTotal: z.number(),
          }),
        ),
        hasMore: z.boolean(),
        nextCursor: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (args) => {
      try {
        const result = await forTenant((tx) =>
          listOrders(tx, identity.orgId, args),
        );
        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: {
            orders: result.orders,
            hasMore: result.hasMore,
            ...(result.nextCursor === undefined
              ? {}
              : { nextCursor: result.nextCursor }),
          },
        };
      } catch (error) {
        return sanitizeToolFailure("list orders", error);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get completed sales summary",
      description:
        "Summarize completed company revenue, orders, and units grouped by month, product, or customer, with optional dateFrom/dateTo filters.",
      inputSchema: z.object({
        groupBy: z
          .enum(SUMMARY_GROUPS)
          .default("month")
          .describe("Group completed sales by month, product, or customer."),
        dateFrom: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Inclusive start date (YYYY-MM-DD)."),
        dateTo: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Inclusive end date (YYYY-MM-DD)."),
        limit: z.number().int().min(1).max(50).default(12),
      }),
      outputSchema: z.object({
        groupBy: z.enum(SUMMARY_GROUPS),
        totals: z.object({
          completedOrders: z.number().int(),
          totalUnits: z.number().int(),
          totalRevenue: z.number(),
        }),
        breakdown: z.array(
          z.object({
            key: z.string(),
            label: z.string(),
            orderCount: z.number().int(),
            unitsSold: z.number().int(),
            revenue: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (args) => {
      try {
        const result = await forTenant((tx) =>
          getSalesSummary(tx, identity.orgId, args),
        );
        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: {
            groupBy: result.groupBy,
            totals: result.totals,
            breakdown: result.breakdown,
          },
        };
      } catch (error) {
        return sanitizeToolFailure("summarize sales", error);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create a sales order",
      description:
        "Create a new completed sales order for an existing company customer with one or more products in a single database transaction. Looks up current product catalog prices and copies each unit_price into order_items.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe("Existing customer_id belonging to your company (for example CUST-01)."),
        orderDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Order date in YYYY-MM-DD format (defaults to today UTC)."),
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .describe("Existing product_id / SKU (for example SKU-POS-01)."),
              quantity: z.number().int().min(1).max(1000),
            }),
          )
          .min(1)
          .max(25),
      }),
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        orderStatus: z.enum(ORDER_STATUSES),
        customerId: z.string(),
        customerName: z.string(),
        customerCity: z.string(),
        orderTotal: z.number(),
        items: z.array(
          z.object({
            lineNumber: z.number().int(),
            productId: z.string(),
            sku: z.string(),
            productName: z.string(),
            quantity: z.number().int(),
            unitPrice: z.number(),
            lineTotal: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (args) => {
      try {
        const result = await forTenant((tx) =>
          createOrder(tx, identity.orgId, args),
        );
        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: {
            orderId: result.orderId,
            orderDate: result.orderDate,
            orderStatus: result.orderStatus,
            customerId: result.customerId,
            customerName: result.customerName,
            customerCity: result.customerCity,
            orderTotal: result.orderTotal,
            items: result.items,
          },
        };
      } catch (error) {
        return sanitizeToolFailure("create order", error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a Stockroom sales question",
      description:
        "Answer one of ten fixed, parameterized business questions from the normalized 3NF Neon sales tables for the signed-in user's company.",
      inputSchema: z.object({
        question: z.enum(BUSINESS_QUESTIONS),
        limit: z.number().int().min(1).max(50).default(10),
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
        const result = await forTenant((tx) =>
          answerBusinessQuestion(tx, identity.orgId, question, limit),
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
        return sanitizeToolFailure("answer business question", error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat spreadsheet vs 3NF design",
      description:
        "Run a fixed side-by-side query against staging.flat_sales and the normalized 3NF tables for the signed-in user's company to expose anomalies in the flat spreadsheet.",
      inputSchema: z.object({
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .default("customer_city_conflicts"),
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
        const result = await forTenant((tx) =>
          compareDesigns(tx, identity.orgId, comparison),
        );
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
        return sanitizeToolFailure("compare database designs", error);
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
        <p>Connect an MCP client using the <code>/mcp</code> endpoint for Stockroom's production sales tools.</p>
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
        <p>The client may read your Stockroom company's sales data and create sales orders.</p>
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
