import "./zod-bootstrap";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { auth, mcpResource, publicBaseUrl } from "./auth.ts";
import { migrateAuthDatabase } from "./auth-migrations.ts";
import { createEmbedder } from "./embeddings.ts";
import { createDurableObjectInventoryClient } from "./inventory-state.ts";
import { createInventoryMcpServer } from "./inventory-server.ts";
import { isMigrationAuthorized } from "./migration-auth.ts";
import { getOAuthAuthorizationRedirect, getOAuthConsentQuery } from "./oauth-flow.ts";
import { GeneratePoApprovalWorkflow } from "./po-approval-workflow.ts";
import { resolveTenantContext } from "./tenant.ts";
import { TokenValidationError, verifyAccessTokenClaims } from "./security.ts";
import type { PoApprovalWorkflowBinding } from "./inventory-server.ts";
import { InventoryState } from "./inventory-state-do.ts";

export { InventoryState, GeneratePoApprovalWorkflow };

function workerUrl(path: string): string {
  return `${publicBaseUrl.replace(/\/$/, "")}${path}`;
}

function createServerDependencies(workerEnv: Env) {
  const requestStateSecret =
    workerEnv.REQUEST_STATE_SECRET || workerEnv.BETTER_AUTH_SECRET;
  return {
    db: workerEnv.DB,
    tenantDbBindings: workerEnv,
    settingsCache: workerEnv.SETTINGS_KV,
    embedder: createEmbedder({
      ai: workerEnv.AI,
      useTestEmbedder: workerEnv.USE_TEST_EMBEDDER === "true",
    }),
    inventoryStateForTenant: (tenant: Parameters<typeof createDurableObjectInventoryClient>[1]) =>
      createDurableObjectInventoryClient(workerEnv.USER_STATE, tenant),
    ...(workerEnv.PO_APPROVAL_WORKFLOW
      ? { workflow: workerEnv.PO_APPROVAL_WORKFLOW as PoApprovalWorkflowBinding }
      : {}),
    requestStateSecret,
    secretsToRedact: [
      requestStateSecret,
      workerEnv.BETTER_AUTH_SECRET,
      workerEnv.MIGRATION_SECRET,
      workerEnv.DATABASE_URL,
      workerEnv.CONNECTOR_DATABASE_URL,
      workerEnv.ENTERPRISE_DATABASE_URL,
      workerEnv.ENTERPRISE_CONNECTOR_DATABASE_URL,
      workerEnv.HYPERDRIVE?.connectionString,
      workerEnv.ENTERPRISE_HYPERDRIVE?.connectionString,
    ],
  };
}

const mcpHandler = createMcpHandler(
  (ctx) => createInventoryMcpServer(ctx, createServerDependencies(env)),
  { route: "/mcp" },
);

const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    let verified;
    try {
      verified = verifyAccessTokenClaims(claims, {
        issuer: `${publicBaseUrl}/api/auth`,
        audience: mcpResource,
      });
    } catch (error) {
      if (error instanceof TokenValidationError) {
        return Response.json(
          { error: error.reason, error_description: error.message },
          {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${workerUrl("/.well-known/oauth-protected-resource/mcp")}"`,
            },
          },
        );
      }
      throw error;
    }

    let tenant;
    try {
      tenant = await resolveTenantContext(claims, env.DB);
    } catch (error) {
      console.warn("MCP tenant authorization denied", {
        reason: error instanceof Error ? error.message : "tenant_resolution_failed",
      });
      return Response.json(
        { error: "company_access_denied", error_description: "The user is not an active member of this company." },
        { status: 403 },
      );
    }

    return mcpHandler.fetch(request, {
      authInfo: {
        token: "",
        clientId: "better-auth",
        scopes: verified.scopes,
        expiresAt: verified.exp,
        resource: new URL(mcpResource),
        extra: {
          userId: tenant.userId,
          orgId: tenant.orgId,
          role: tenant.role,
          tier: tenant.tier,
          databaseBinding: tenant.databaseBinding,
          email: tenant.email,
        },
      },
    });
  },
  { resource: mcpResource },
);

function inlineJson(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function authPage(mode: "sign-in" | "sign-up", requestUrl: URL): Response {
  const returnTo = getOAuthAuthorizationRedirect(requestUrl.searchParams) ?? "/";
  const endpoint =
    mode === "sign-up"
      ? "/api/auth/sign-up/email"
      : "/api/auth/sign-in/email";
  const nameField =
    mode === "sign-up"
      ? '<label>Your name<br><input name="name" autocomplete="name" required maxlength="120"></label><br><br>'
      : "";
  const title = mode === "sign-up" ? "Create your Stockroom account" : "Sign in to Stockroom";
  const link =
    mode === "sign-up"
      ? '<p>Already registered? <a href="/sign-in">Sign in</a></p>'
      : '<p>New to Stockroom? <a href="/sign-up">Create an account</a></p>';
  const scriptReturnTo = inlineJson(returnTo);
  const scriptEndpoint = inlineJson(endpoint);

  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px system-ui;margin:3rem auto;max-width:28rem;padding:0 1rem}label{display:block}input{box-sizing:border-box;padding:.6rem;width:100%}button{padding:.65rem 1rem}#error{color:#a00;white-space:pre-wrap}</style></head>
<body><h1>${title}</h1>
<form id="auth-form">${nameField}
<label>Email<br><input name="email" type="email" autocomplete="email" required maxlength="254"></label><br><br>
<label>Password<br><input name="password" type="password" autocomplete="${mode === "sign-up" ? "new-password" : "current-password"}" minlength="8" required></label><br><br>
<button type="submit">${mode === "sign-up" ? "Create account" : "Sign in"}</button></form>
<p id="error" role="alert"></p>${link}
<script>
const returnTo=${scriptReturnTo};
const endpoint=${scriptEndpoint};
document.querySelector("#auth-form").addEventListener("submit",async(event)=>{
  event.preventDefault();
  const form=new FormData(event.currentTarget);
  const payload={email:form.get("email"),password:form.get("password")};
  if(form.has("name"))payload.name=form.get("name");
  const response=await fetch(endpoint,{method:"POST",headers:{"content-type":"application/json"},credentials:"include",body:JSON.stringify(payload)});
  if(response.ok){location.assign(returnTo);return;}
  document.querySelector("#error").textContent=await response.text();
});
</script></body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

function html(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font:16px system-ui;margin:3rem auto;max-width:40rem;padding:0 1rem"><h1>${title}</h1>${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

async function oauthConsent(request: Request): Promise<Response> {
  const origin = request.headers.get("Origin");
  if (request.method === "POST") {
    if (origin !== publicBaseUrl) {
      return html("Consent rejected", "<p>Submit this approval from the Stockroom sign-in page.</p>", 403);
    }
    const form = new URLSearchParams(await request.text());
    const oauthQuery = form.get("oauth_query") ?? "";
    const accept = form.get("accept");
    const { secret } = await auth.$context;
    if (
      !oauthQuery ||
      (accept !== "true" && accept !== "false") ||
      !(await verifyOAuthQueryParams(oauthQuery, secret))
    ) {
      return html("Invalid authorization request", "<p>Return to your MCP client and try connecting again.</p>", 400);
    }
    const result = await auth.api.oauth2Consent({
      body: { accept: accept === "true", oauth_query: oauthQuery },
      headers: request.headers,
    });
    return Response.redirect(result.url, 302);
  }

  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }

  const oauthQuery = getOAuthConsentQuery(new URL(request.url).searchParams);
  const { secret } = await auth.$context;
  if (!oauthQuery || !(await verifyOAuthQueryParams(oauthQuery, secret))) {
    return html("Invalid authorization request", "<p>Return to your MCP client and try connecting again.</p>", 400);
  }

  const params = new URLSearchParams(oauthQuery);
  const clientId = params.get("client_id");
  const redirectUri = params.get("redirect_uri");
  if (!clientId || !redirectUri) {
    return html("Invalid authorization request", "<p>The client request is missing required details.</p>", 400);
  }

  const client = await auth.api.getOAuthClientPublic({
    query: { client_id: clientId },
    headers: request.headers,
  });
  const clientName = client.client_name || "This MCP client";
  const clientHost = (() => {
    try {
      return new URL(clientId).host;
    } catch {
      return "client identity unavailable";
    }
  })();
  const redirectHost = (() => {
    try {
      return new URL(redirectUri).host || redirectUri;
    } catch {
      return redirectUri;
    }
  })();
  const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
  const scopeList = scopes.length
    ? `<ul>${scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join("")}</ul>`
    : "<p>No additional scopes requested.</p>";

  return html(
    "Allow MCP access?",
    `<p><strong>${escapeHtml(clientName)}</strong> (${escapeHtml(clientHost)}) is requesting access to Stockroom Inventory.</p><p>It will return to: <code>${escapeHtml(redirectHost)}</code></p><p>Requested permissions:</p>${scopeList}<form method="post" action="/consent"><input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}"><button name="accept" value="true">Allow</button> <button name="accept" value="false">Deny</button></form>`,
  );
}

export default {
  async fetch(request: Request, workerEnv: Env): Promise<Response> {
    const url = new URL(request.url);

    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/oauth2/") ||
      url.pathname.startsWith("/.well-known/")
    ) {
      return auth.handler(request);
    }

    if (url.pathname === "/") {
      return html(
        "Stockroom Inventory MCP",
        `<p>Stockroom Inventory is ready. Connect an MCP client to <code>${mcpResource}</code>.</p><p><a href="/sign-in">Sign in</a> · <a href="/sign-up">Create an account</a></p>`,
      );
    }
    if (url.pathname === "/sign-in") return authPage("sign-in", url);
    if (url.pathname === "/sign-up") return authPage("sign-up", url);
    if (url.pathname === "/consent") return oauthConsent(request);

    if (url.pathname === "/health") {
      return Response.json({ status: "ok", service: "stockroom-inventory", environment: workerEnv.ENVIRONMENT ?? "unknown" });
    }

    if (url.pathname === "/auth/migrate") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
      }
      if (!(await isMigrationAuthorized(request, workerEnv.MIGRATION_SECRET))) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      const migrations = await migrateAuthDatabase(auth.options);
      return Response.json({
        message:
          migrations.created.length === 0 && migrations.added.length === 0
            ? "No migrations needed"
            : "Auth schema migrated",
        ...migrations,
      });
    }

    if (url.pathname === "/ai/embed") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
      }
      if (!(await isMigrationAuthorized(request, workerEnv.MIGRATION_SECRET))) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
      }
      const parsed = z.object({
        texts: z.array(z.string().trim().min(1).max(4000)).min(1).max(50),
      }).safeParse(rawBody);
      if (!parsed.success) {
        return Response.json({ error: "Provide between 1 and 50 non-empty texts (maximum 4,000 characters each)." }, { status: 400 });
      }
      const embedder = createEmbedder({
        ai: workerEnv.AI,
        useTestEmbedder: workerEnv.USE_TEST_EMBEDDER === "true",
      });
      const data = await embedder(parsed.data.texts);
      return Response.json({ data });
    }

    if (url.pathname === "/mcp") {
      return protectedMcp(request);
    }

    return new Response("Not found", { status: 404 });
  },
};

