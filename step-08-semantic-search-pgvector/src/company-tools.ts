import { z } from "zod";
import type { TenantRunner } from "./db.ts";
import {
  COMPANY_CURRENCIES,
  RecoverableToolError,
  readCompanySettingsFromDb,
  upsertCompanySettingsInDb,
  type CompanyCurrency,
  type CompanySettings,
} from "./sales-queries.ts";
import {
  ensureTenantsTable,
  tenantKey,
  type D1DatabaseLike,
  type TenantContext,
} from "./tenant.ts";

export interface SettingsCacheStore {
  get<T = unknown>(key: string, type: "json"): Promise<T | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

const cachedSettingsSchema = z.object({
  currency: z.enum(COMPANY_CURRENCIES),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  salesAlertThreshold: z.number().min(0),
  updatedAt: z.string().optional(),
});

export async function listUserCompanies(
  db: D1DatabaseLike,
  ctx: TenantContext,
) {
  await ensureTenantsTable(db);
  const result = await db
    .prepare(
      `SELECT
         organization.id AS orgId,
         organization.name AS name,
         organization.slug AS slug,
         member.role AS role,
         coalesce(tenants.tier, 'shared') AS tier
       FROM member
       INNER JOIN organization ON organization.id = member."organizationId"
       LEFT JOIN tenants ON tenants.org_id = organization.id
       WHERE member."userId" = ?
       ORDER BY member."createdAt" ASC`,
    )
    .bind(ctx.userId)
    .all<{
      orgId: string;
      name: string;
      slug: string;
      role: string;
      tier: string;
    }>();

  const companies = result.results.map((row) => ({
    orgId: row.orgId,
    name: row.name,
    slug: row.slug,
    role: row.role,
    tier: row.tier === "enterprise" ? ("enterprise" as const) : ("shared" as const),
    active: row.orgId === ctx.orgId,
  }));

  return {
    activeOrgId: ctx.orgId,
    companies,
    switchingGuidance:
      "Tokens are bound to one company for their lifetime. To work in a different company, disconnect and reconnect your MCP client and authorize that company.",
  };
}

export async function getCompanySettings(
  forTenant: TenantRunner,
  cache: SettingsCacheStore,
  ctx: TenantContext,
): Promise<{ settings: CompanySettings; cacheHit: boolean }> {
  const key = tenantKey(ctx, "settings");
  const cached = await cache.get<unknown>(key, "json");
  if (cached !== null) {
    const parsed = cachedSettingsSchema.safeParse(cached);
    if (parsed.success) {
      return { settings: parsed.data, cacheHit: true };
    }
  }

  const settings = await forTenant((tx) =>
    readCompanySettingsFromDb(tx, ctx.orgId),
  );
  await cache.put(key, JSON.stringify(settings), { expirationTtl: 60 });
  return { settings, cacheHit: false };
}

export async function updateCompanySettings(
  forTenant: TenantRunner,
  cache: SettingsCacheStore,
  ctx: TenantContext,
  input: {
    currency: CompanyCurrency;
    fiscalYearStartMonth: number;
    salesAlertThreshold: number;
  },
): Promise<CompanySettings> {
  if (ctx.role !== "admin") {
    throw new RecoverableToolError(
      "Forbidden (403): only company admins may update company settings.",
    );
  }

  const updated = await forTenant((tx) =>
    upsertCompanySettingsInDb(tx, ctx.orgId, input),
  );
  await cache.delete(tenantKey(ctx, "settings"));
  return updated;
}

export async function inviteCompanyMember(
  db: D1DatabaseLike,
  ctx: TenantContext,
  input: { email: string; role: "member" | "admin" },
) {
  if (ctx.role !== "admin") {
    throw new RecoverableToolError(
      "Forbidden (403): only company admins may invite members.",
    );
  }

  const normalizedEmail = input.email.trim().toLowerCase();
  const existingMember = await db
    .prepare(
      `SELECT member.id
       FROM member
       INNER JOIN user ON user.id = member."userId"
       WHERE member."organizationId" = ? AND lower(user.email) = ?
       LIMIT 1`,
    )
    .bind(ctx.orgId, normalizedEmail)
    .first<{ id: string }>();

  if (existingMember) {
    throw new RecoverableToolError(
      `${normalizedEmail} is already a member of this company.`,
    );
  }

  const existingInvite = await db
    .prepare(
      `SELECT id
       FROM invitation
       WHERE "organizationId" = ? AND lower(email) = ? AND status = 'pending'
       LIMIT 1`,
    )
    .bind(ctx.orgId, normalizedEmail)
    .first<{ id: string }>();

  if (existingInvite) {
    throw new RecoverableToolError(
      `A pending invitation already exists for ${normalizedEmail}.`,
    );
  }

  const invitationId = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = now + 7 * 24 * 60 * 60 * 1000;

  await db
    .prepare(
      `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "createdAt", "inviterId")
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    )
    .bind(
      invitationId,
      ctx.orgId,
      normalizedEmail,
      input.role,
      expiresAt,
      now,
      ctx.userId,
    )
    .run();

  return {
    invitationId,
    email: normalizedEmail,
    role: input.role,
    status: "pending" as const,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export async function removeCompanyMember(
  db: D1DatabaseLike,
  ctx: TenantContext,
  input: { email: string },
) {
  if (ctx.role !== "admin") {
    throw new RecoverableToolError(
      "Forbidden (403): only company admins may remove members.",
    );
  }

  const normalizedEmail = input.email.trim().toLowerCase();
  const target = await db
    .prepare(
      `SELECT member.id AS memberId, member."userId" AS userId, member.role AS role, user.email AS email
       FROM member
       INNER JOIN user ON user.id = member."userId"
       WHERE member."organizationId" = ? AND lower(user.email) = ?
       LIMIT 1`,
    )
    .bind(ctx.orgId, normalizedEmail)
    .first<{ memberId: string; userId: string; role: string; email: string }>();

  if (!target) {
    throw new RecoverableToolError(
      `No member with email '${normalizedEmail}' was found in this company.`,
    );
  }

  if (target.userId === ctx.userId) {
    throw new RecoverableToolError(
      "Admins cannot remove themselves from the active company.",
    );
  }

  await db
    .prepare(
      `DELETE FROM member
       WHERE id = ? AND "organizationId" = ?`,
    )
    .bind(target.memberId, ctx.orgId)
    .run();

  return {
    removedEmail: target.email,
    removedRole: target.role,
    removed: true,
  };
}

export async function listCompanyMembers(
  db: D1DatabaseLike,
  ctx: TenantContext,
) {
  if (ctx.role !== "admin") {
    throw new RecoverableToolError(
      "Forbidden (403): only company admins may list company members.",
    );
  }

  const result = await db
    .prepare(
      `SELECT member."userId" AS userId, user.name, user.email, member.role
       FROM member
       INNER JOIN user ON user.id = member."userId"
       WHERE member."organizationId" = ?
       ORDER BY user.name ASC`,
    )
    .bind(ctx.orgId)
    .all<{ userId: string; name: string; email: string; role: string }>();

  return { members: result.results };
}
