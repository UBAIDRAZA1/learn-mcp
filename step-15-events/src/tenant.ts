import { z } from "zod";

export const TENANT_TIERS = ["shared", "enterprise"] as const;
export type TenantTier = (typeof TENANT_TIERS)[number];

export interface TenantContext {
  orgId: string;
  userId: string;
  role: "member" | "admin";
  tier: TenantTier;
  databaseBinding: string;
  email?: string;
}

export const tenantEnvelopeSchema = z.object({
  orgId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
});

export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

export interface D1PreparedLike {
  bind(...values: unknown[]): {
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    run(): Promise<unknown>;
  };
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedLike;
}

function assertSafeSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (!trimmed || trimmed !== segment || /[:\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid ${label} segment for tenant scope.`);
  }
  return trimmed;
}

function extractOrgId(ctxOrOrgId: Pick<TenantContext, "orgId"> | string): string {
  const raw = typeof ctxOrOrgId === "string" ? ctxOrOrgId : ctxOrOrgId.orgId;
  return assertSafeSegment(raw, "orgId");
}

/**
 * Builds a tenant-scoped KV or cache key: `org:<orgId>:<part1>:<part2>...`.
 * Every later step uses this helper so two companies can never share a key.
 */
export function tenantKey(
  ctxOrOrgId: Pick<TenantContext, "orgId"> | string,
  ...parts: string[]
): string {
  const orgId = extractOrgId(ctxOrOrgId);
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key segment.");
  }
  const safeParts = parts.map((part) => assertSafeSegment(part, "key"));
  return `org:${orgId}:${safeParts.join(":")}`;
}

/**
 * Builds a deterministic Durable Object name scoped to a company or to one
 * user inside a company: `org:<orgId>:user:<userId>` or `org:<orgId>:company`.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user",
  suffix?: string,
): string {
  const orgId = extractOrgId(ctx);
  const base =
    scope === "company"
      ? `org:${orgId}:company`
      : `org:${orgId}:user:${assertSafeSegment(ctx.userId, "userId")}`;
  return suffix ? `${base}:${assertSafeSegment(suffix, "suffix")}` : base;
}

/**
 * Builds the tenant envelope carried by queue messages, Workflow runs, tasks,
 * and events so background handlers always re-verify the caller's authority.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId: string = crypto.randomUUID(),
): TenantEnvelope {
  return tenantEnvelopeSchema.parse({
    orgId: extractOrgId(ctx),
    userId: assertSafeSegment(ctx.userId, "userId"),
    requestId: assertSafeSegment(requestId, "requestId"),
  });
}

let tenantsTableReady = false;

export async function ensureTenantsTable(db: D1DatabaseLike): Promise<void> {
  if (tenantsTableReady) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS tenants (
         org_id TEXT PRIMARY KEY,
         tier TEXT NOT NULL DEFAULT 'shared',
         database_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE',
         updated_at INTEGER NOT NULL
       )`,
    )
    .bind()
    .run();
  tenantsTableReady = true;
}

export function resetTenantsTableCacheForTests(): void {
  tenantsTableReady = false;
}

/**
 * Resolves the active TenantContext once per request from the verified OAuth
 * token claims, re-checking current membership, role, and isolation tier in D1
 * so removals, demotions, and tier upgrades take effect on the next call.
 */
export async function resolveTenantContext(
  claims: Record<string, unknown>,
  db: D1DatabaseLike,
): Promise<TenantContext> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const claimedOrgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!userId) {
    throw new Error("The access token has no subject.");
  }

  let orgId = claimedOrgId;
  if (!orgId) {
    const earliest = await db
      .prepare(
        `SELECT "organizationId" AS organizationId
         FROM member
         WHERE "userId" = ?
         ORDER BY "createdAt" ASC
         LIMIT 1`,
      )
      .bind(userId)
      .first<{ organizationId: string }>();
    orgId = earliest?.organizationId ?? "";
  }
  if (!orgId) {
    throw new Error("The user has no company membership.");
  }

  const membership = await db
    .prepare(
      `SELECT member.role, user.email
       FROM member
       INNER JOIN user ON user.id = member."userId"
       WHERE member."userId" = ? AND member."organizationId" = ?
       LIMIT 1`,
    )
    .bind(userId, orgId)
    .first<{ role: string; email: string }>();

  if (!membership) {
    throw new Error("The user is no longer a member of this company.");
  }

  await ensureTenantsTable(db);
  const tenantRow = await db
    .prepare(
      `SELECT tier, database_binding
       FROM tenants
       WHERE org_id = ?
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{ tier: string; database_binding: string }>();

  const tier: TenantTier =
    tenantRow?.tier === "enterprise" ? "enterprise" : "shared";
  const databaseBinding =
    tenantRow?.database_binding ||
    (tier === "enterprise" ? "ENTERPRISE_HYPERDRIVE" : "HYPERDRIVE");

  return {
    orgId,
    userId,
    role: membership.role === "admin" ? "admin" : "member",
    tier,
    databaseBinding,
    email: membership.email,
  };
}
