import type { TenantRunner } from "./db.ts";
import {
  RecoverableToolError,
  readInvCompanySettings,
  upsertInvCompanySettings,
  type CompanyCurrency,
} from "./inventory-queries.ts";
import { tenantKey, type D1DatabaseLike, type TenantContext } from "./tenant.ts";

export interface SettingsCacheStore {
  get<T = unknown>(key: string, type: "json"): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export async function getInvCompanySettings(
  forTenant: TenantRunner,
  cache: SettingsCacheStore,
  ctx: TenantContext,
) {
  const key = tenantKey(ctx, "inv_settings");
  const cached = await cache.get<{
    currency: CompanyCurrency;
    autoApprovePoUnder: number;
    defaultLeadDays: number;
  }>(key, "json");
  if (cached && typeof cached.autoApprovePoUnder === "number") {
    return { settings: cached, cacheHit: true };
  }
  const settings = await forTenant((tx) => readInvCompanySettings(tx, ctx.orgId));
  await cache.put(key, JSON.stringify(settings), { expirationTtl: 60 });
  return { settings, cacheHit: false };
}

export async function updateInvCompanySettings(
  forTenant: TenantRunner,
  cache: SettingsCacheStore,
  ctx: TenantContext,
  input: {
    currency: CompanyCurrency;
    autoApprovePoUnder: number;
    defaultLeadDays: number;
  },
) {
  if (ctx.role !== "admin") {
    throw new RecoverableToolError(
      "Forbidden (403): only company managers/admins may update inventory settings.",
    );
  }
  const updated = await forTenant((tx) =>
    upsertInvCompanySettings(tx, ctx.orgId, input),
  );
  await cache.delete(tenantKey(ctx, "inv_settings"));
  return updated;
}

export async function listUserCompanies(db: D1DatabaseLike, ctx: TenantContext) {
  const res = await db
    .prepare(
      `SELECT organization.id AS orgId, organization.name AS name, member.role AS role
       FROM member
       INNER JOIN organization ON organization.id = member."organizationId"
       WHERE member."userId" = ?`,
    )
    .bind(ctx.userId)
    .all<{ orgId: string; name: string; role: string }>();

  return {
    activeOrgId: ctx.orgId,
    companies: res.results.map((r) => ({
      ...r,
      active: r.orgId === ctx.orgId,
    })),
  };
}

export async function listCompanyMembers(db: D1DatabaseLike, ctx: TenantContext) {
  if (ctx.role !== "admin") {
    throw new RecoverableToolError(
      "Forbidden (403): only company managers/admins can list members.",
    );
  }
  const res = await db
    .prepare(
      `SELECT user.id AS userId, user.email AS email, member.role AS role
       FROM member
       INNER JOIN user ON user.id = member."userId"
       WHERE member."organizationId" = ?`,
    )
    .bind(ctx.orgId)
    .all<{ userId: string; email: string; role: string }>();
  return res.results;
}

export async function inviteCompanyMember(
  db: D1DatabaseLike,
  ctx: TenantContext,
  input: { email: string; role: "member" | "admin" },
) {
  if (ctx.role !== "admin") {
    throw new RecoverableToolError("Forbidden (403): manager/admin role required.");
  }
  const normalized = input.email.trim().toLowerCase();
  const userRow = await db
    .prepare("SELECT id FROM user WHERE lower(email) = ? LIMIT 1")
    .bind(normalized)
    .first<{ id: string }>();
  if (!userRow) {
    throw new RecoverableToolError(`No registered user found with email ${normalized}.`);
  }
  await db
    .prepare(
      `INSERT INTO member (id, "userId", "organizationId", role, "createdAt")
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .bind(crypto.randomUUID(), userRow.id, ctx.orgId, input.role, Date.now())
    .run();
  return { added: true, email: normalized, role: input.role };
}

export async function removeCompanyMember(
  db: D1DatabaseLike,
  ctx: TenantContext,
  email: string,
) {
  if (ctx.role !== "admin") {
    throw new RecoverableToolError("Forbidden (403): manager/admin role required.");
  }
  const normalized = email.trim().toLowerCase();
  const target = await db
    .prepare(
      `SELECT member.id, member."userId" AS userId
       FROM member
       INNER JOIN user ON user.id = member."userId"
       WHERE member."organizationId" = ? AND lower(user.email) = ?
       LIMIT 1`,
    )
    .bind(ctx.orgId, normalized)
    .first<{ id: string; userId: string }>();
  if (!target) {
    throw new RecoverableToolError(`Member ${normalized} not found in this company.`);
  }
  if (target.userId === ctx.userId) {
    throw new RecoverableToolError("You cannot remove your own active admin account.");
  }
  await db.prepare("DELETE FROM member WHERE id = ?").bind(target.id).run();
  return { removed: true, email: normalized };
}
