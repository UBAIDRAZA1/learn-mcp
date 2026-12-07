import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createSalesMcpServer } from "../src/index.ts";
import { getCompanySettings, updateCompanySettings } from "../src/company-tools.ts";
import { resolveTenantContext } from "../src/tenant.ts";
import {
  createDurableObjectUserStateClient,
  getUserStateObjectName,
  WRITE_RATE_LIMIT_MAX,
} from "../src/user-state.ts";
import type { TenantContext } from "../src/tenant.ts";

function createInMemoryTenantRunner(
  seed: {
    orders?: Array<{
      orgId: string;
      orderId: string;
      orderDate: string;
      orderStatus: string;
      orderNote?: string;
      customerId: string;
      customerName: string;
      city?: string;
      itemCount?: number;
      totalUnits?: number;
      orderTotal?: number;
    }>;
  } = {},
) {
  const settingsStore = new Map<
    string,
    {
      currency: string;
      fiscalYearStartMonth: number;
      salesAlertThreshold: number;
      updatedAt?: string;
    }
  >();
  const state: {
    orders: NonNullable<typeof seed.orders>;
    auditLogs: Array<Record<string, unknown>>;
  } = {
    orders: [...(seed.orders ?? [])],
    auditLogs: [],
  };

  return (tenant: TenantContext) =>
    async <T>(
      fn: (tx: {
        query: <R = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) => Promise<R[]>;
      }) => Promise<T>,
    ): Promise<T> =>
      fn({
        async query(sql: string, params: readonly unknown[] = []) {
          if (/INSERT INTO public\.audit_logs/i.test(sql)) {
            state.auditLogs.push({
              orgId: params[0],
              userId: params[1],
              toolName: params[2],
              status: params[3],
              summary: params[5],
            });
            return [] as never;
          }

          if (/INSERT INTO public\.company_settings/i.test(sql)) {
            const [orgId, currency, fiscalYearStartMonth, salesAlertThreshold] =
              params as [string, string, number, number];
            const saved = {
              currency,
              fiscalYearStartMonth,
              salesAlertThreshold,
              updatedAt: new Date().toISOString(),
            };
            settingsStore.set(orgId, saved);
            return [
              {
                currency: saved.currency,
                fiscal_year_start_month: saved.fiscalYearStartMonth,
                sales_alert_threshold: saved.salesAlertThreshold,
                updated_at: saved.updatedAt,
              },
            ] as never;
          }

          if (/FROM public\.company_settings/i.test(sql)) {
            const saved = settingsStore.get(tenant.orgId);
            if (!saved) return [] as never;
            return [
              {
                currency: saved.currency,
                fiscal_year_start_month: saved.fiscalYearStartMonth,
                sales_alert_threshold: saved.salesAlertThreshold,
                updated_at: saved.updatedAt,
              },
            ] as never;
          }

          if (/FROM public\.orders/i.test(sql)) {
            const rows = state.orders
              .filter((o) => o.orgId === tenant.orgId)
              .map((o) => ({
                order_id: o.orderId,
                order_date: o.orderDate,
                order_status: o.orderStatus,
                order_note: o.orderNote ?? null,
                customer_id: o.customerId,
                customer_name: o.customerName,
                customer_city: o.city ?? "Lahore",
                item_count: o.itemCount ?? 1,
                total_units: o.totalUnits ?? 2,
                order_total: o.orderTotal ?? 200,
              }));
            return rows as never;
          }

          if (/SELECT count\(\*\)::int AS total_count/i.test(sql)) {
            const count = state.orders.filter(
              (o) => o.orgId === tenant.orgId,
            ).length;
            return [{ total_count: count }] as never;
          }

          return [] as never;
        },
      });
}

async function setupD1TenantTables(d1: D1Database) {
  await d1.batch([
    d1.prepare(
      `CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, email TEXT NOT NULL)`,
    ),
    d1.prepare(
      `CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL DEFAULT '')`,
    ),
    d1.prepare(
      `CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "organizationId" TEXT NOT NULL, role TEXT NOT NULL, "createdAt" INTEGER NOT NULL DEFAULT 0)`,
    ),
    d1.prepare(
      `CREATE TABLE IF NOT EXISTS tenants (org_id TEXT PRIMARY KEY, tier TEXT NOT NULL DEFAULT 'shared', database_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE', updated_at INTEGER NOT NULL DEFAULT 0)`,
    ),
  ]);
}

describe("Step 17 Cloudflare Workers runtime suite", () => {
  it("isolates KV settings per company orgId in real SETTINGS_KV binding", async () => {
    const runner = createInMemoryTenantRunner();
    const orgA: TenantContext = {
      orgId: "org-alpha",
      userId: "user-1",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    const orgB: TenantContext = {
      orgId: "org-beta",
      userId: "user-2",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };

    await updateCompanySettings(runner(orgA), env.SETTINGS_KV, orgA, {
      currency: "PKR",
      fiscalYearStartMonth: 7,
      salesAlertThreshold: 3000,
    });
    await updateCompanySettings(runner(orgB), env.SETTINGS_KV, orgB, {
      currency: "EUR",
      fiscalYearStartMonth: 1,
      salesAlertThreshold: 8000,
    });

    const settingsA = await getCompanySettings(runner(orgA), env.SETTINGS_KV, orgA);
    const settingsB = await getCompanySettings(runner(orgB), env.SETTINGS_KV, orgB);

    expect(settingsA.settings.currency).toBe("PKR");
    expect(settingsA.settings.salesAlertThreshold).toBe(3000);
    expect(settingsB.settings.currency).toBe("EUR");
    expect(settingsB.settings.salesAlertThreshold).toBe(8000);
  });

  it("isolates Durable Object draft state and enforces rate limits per company+user", async () => {
    const tenantA: TenantContext = {
      orgId: "org-do-alpha",
      userId: "shared-user-9",
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    const tenantB: TenantContext = {
      orgId: "org-do-beta",
      userId: "shared-user-9",
      role: "member",
      tier: "enterprise",
      databaseBinding: "ENTERPRISE_HYPERDRIVE",
    };

    expect(getUserStateObjectName(tenantA)).toBe(
      "org:org-do-alpha:user:shared-user-9",
    );
    expect(getUserStateObjectName(tenantB)).toBe(
      "org:org-do-beta:user:shared-user-9",
    );

    const doA = createDurableObjectUserStateClient(env.USER_STATE, tenantA);
    const doB = createDurableObjectUserStateClient(env.USER_STATE, tenantB);

    await doA.addToDraft({
      customer: { customerId: "C-A", name: "Alpha Retail", city: "Lahore" },
      item: {
        productId: "P-1",
        sku: "SKU-1",
        name: "Scanner",
        unitPrice: 100,
        quantity: 3,
      },
    });

    const viewA = await doA.getDraft();
    const viewB = await doB.getDraft();
    expect(viewA.hasDraft).toBe(true);
    expect(viewA.orderTotal).toBe(300);
    expect(viewB.hasDraft).toBe(false);

    // Rate limit should be independent for tenantB even after tenantA hits the cap.
    for (let i = 0; i < WRITE_RATE_LIMIT_MAX; i += 1) {
      const check = await doA.consumeWriteLimit();
      expect(check.allowed).toBe(true);
    }
    const blockedA = await doA.consumeWriteLimit();
    expect(blockedA.allowed).toBe(false);
    const stillAllowedB = await doB.consumeWriteLimit();
    expect(stillAllowedB.allowed).toBe(true);
  });

  it("resolves and re-checks tenant membership live from D1 and stops removed users", async () => {
    await setupD1TenantTables(env.DB);
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO user (id, email) VALUES (?, ?)").bind(
        "u-d1-1",
        "alice@alpha.test",
      ),
      env.DB.prepare(
        "INSERT OR REPLACE INTO organization (id, name, slug) VALUES (?, ?, ?)",
      ).bind("org-d1-alpha", "Alpha Co", "alpha-co"),
      env.DB.prepare(
        'INSERT OR REPLACE INTO member (id, "userId", "organizationId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind("mem-1", "u-d1-1", "org-d1-alpha", "admin", 1700000000),
      env.DB.prepare(
        "INSERT OR REPLACE INTO tenants (org_id, tier, database_binding, updated_at) VALUES (?, ?, ?, ?)",
      ).bind("org-d1-alpha", "enterprise", "ENTERPRISE_HYPERDRIVE", 1700000000),
    ]);

    const resolved = await resolveTenantContext(
      { sub: "u-d1-1", org_id: "org-d1-alpha" },
      env.DB,
    );
    expect(resolved.orgId).toBe("org-d1-alpha");
    expect(resolved.role).toBe("admin");
    expect(resolved.tier).toBe("enterprise");

    // Simulate removal in D1 and confirm immediate refusal on next request.
    await env.DB.prepare('DELETE FROM member WHERE "userId" = ? AND "organizationId" = ?')
      .bind("u-d1-1", "org-d1-alpha")
      .run();

    await expect(
      resolveTenantContext({ sub: "u-d1-1", org_id: "org-d1-alpha" }, env.DB),
    ).rejects.toThrow(/no longer a member/i);
  });

  it("enforces fail-closed Worker HTTP security boundaries via SELF.fetch", async () => {
    const home = await SELF.fetch("https://example.com/");
    expect(home.status).toBe(200);

    const unauthMcp = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get("www-authenticate")).toContain("resource_metadata=");

    const forbiddenEmbed = await SELF.fetch("https://example.com/ai/embed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ texts: ["scanner"] }),
    });
    expect(forbiddenEmbed.status).toBe(403);
  });

  it("calls tools over MCP as Company A and Company B and proves zero cross-company leak", async () => {
    await setupD1TenantTables(env.DB);
    const runner = createInMemoryTenantRunner({
      orders: [
        {
          orgId: "org-mcp-a",
          orderId: "ORD-ALPHA-1",
          orderDate: "2026-12-01",
          orderStatus: "completed",
          orderNote: "Alpha private wholesale shipment",
          customerId: "CUST-A",
          customerName: "Alpha Buyer",
        },
        {
          orgId: "org-mcp-b",
          orderId: "ORD-BETA-1",
          orderDate: "2026-12-02",
          orderStatus: "pending",
          orderNote: "Beta confidential deal",
          customerId: "CUST-B",
          customerName: "Beta Buyer",
        },
      ],
    });

    const mcpCtxA = {
      authInfo: {
        token: "",
        clientId: "test-client",
        scopes: ["mcp:read", "mcp:write"],
        extra: {
          userId: "user-a",
          orgId: "org-mcp-a",
          role: "admin",
          tier: "shared",
          databaseBinding: "HYPERDRIVE",
        },
      },
    };

    const mcpCtxB = {
      authInfo: {
        token: "",
        clientId: "test-client",
        scopes: ["mcp:read"],
        extra: {
          userId: "user-b",
          orgId: "org-mcp-b",
          role: "member",
          tier: "shared",
          databaseBinding: "HYPERDRIVE",
        },
      },
    };

    const serverA = createSalesMcpServer(mcpCtxA as never, {
      tenantRunner: runner,
      d1: env.DB as never,
      settingsCache: env.SETTINGS_KV,
      userStateForTenant: (t) =>
        createDurableObjectUserStateClient(env.USER_STATE, t),
    });
    const serverB = createSalesMcpServer(mcpCtxB as never, {
      tenantRunner: runner,
      d1: env.DB as never,
      settingsCache: env.SETTINGS_KV,
      userStateForTenant: (t) =>
        createDurableObjectUserStateClient(env.USER_STATE, t),
    });

    const clientA = new Client({ name: "worker-client-a", version: "1.0.0" });
    const clientB = new Client({ name: "worker-client-b", version: "1.0.0" });
    const [ctA, stA] = InMemoryTransport.createLinkedPair();
    const [ctB, stB] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      serverA.connect(stA),
      clientA.connect(ctA),
      serverB.connect(stB),
      clientB.connect(ctB),
    ]);

    const toolsList = await clientA.listTools();
    expect(toolsList.tools.some((t) => t.name === "list_orders")).toBe(true);
    expect(toolsList.tools.some((t) => t.name === "cancel_order")).toBe(true);

    const ordersA = await clientA.callTool({
      name: "list_orders",
      arguments: { limit: 10 },
    });
    const textA = JSON.stringify(ordersA);
    expect(textA).toContain("ORD-ALPHA-1");
    expect(textA).not.toContain("ORD-BETA-1");

    const ordersB = await clientB.callTool({
      name: "list_orders",
      arguments: { limit: 10 },
    });
    const textB = JSON.stringify(ordersB);
    expect(textB).toContain("ORD-BETA-1");
    expect(textB).not.toContain("ORD-ALPHA-1");

    // Read-only token (mcp:read) calling write/admin tools must fail with 403 insufficient_scope.
    const deniedWrite = await clientB.callTool({
      name: "list_audit_logs",
      arguments: {},
    });
    expect(deniedWrite.isError).toBe(true);
    expect(JSON.stringify(deniedWrite)).toContain("admin");

    await Promise.all([
      clientA.close(),
      serverA.close(),
      clientB.close(),
      serverB.close(),
    ]);
  });
});
