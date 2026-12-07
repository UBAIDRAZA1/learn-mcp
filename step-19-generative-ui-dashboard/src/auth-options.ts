import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { jwt, organization } from "better-auth/plugins";

interface AuthOptionsInput {
  baseURL: string;
  secret: string;
  database?: D1Database;
}

const secureCimdTransport = async (
  url: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const target = new URL(
    typeof url === "string"
      ? url
      : url instanceof URL
        ? url.href
        : url.url,
  );
  if (target.protocol !== "https:" || target.username || target.password) {
    throw new Error("CIMD metadata URLs must use HTTPS without credentials.");
  }
  if (
    target.hostname === "localhost" ||
    target.hostname.endsWith(".localhost") ||
    target.hostname === "::1" ||
    target.hostname.startsWith("127.") ||
    target.hostname.startsWith("10.") ||
    target.hostname.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(target.hostname)
  ) {
    throw new Error("CIMD metadata URLs cannot target private addresses.");
  }

  return fetch(target, {
    ...init,
    redirect: "manual",
  });
};

export function createAuthOptions(input: AuthOptionsInput) {
  const { baseURL, secret, database } = input;
  const resource = `${baseURL.replace(/\/$/, "")}/mcp`;

  return {
    ...(database ? { database } : {}),
    secret,
    baseURL,
    trustedOrigins: [baseURL],
    emailAndPassword: {
      enabled: true,
    },
    ...(database
      ? {
          databaseHooks: {
            user: {
              create: {
                after: async (user: { id: string; name: string }) => {
                  const organizationId = crypto.randomUUID();
                  const now = Date.now();
                  await database
                    .prepare(
                      `CREATE TABLE IF NOT EXISTS tenants (
                         org_id TEXT PRIMARY KEY,
                         tier TEXT NOT NULL DEFAULT 'shared',
                         database_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE',
                         updated_at INTEGER NOT NULL
                       )`,
                    )
                    .run();
                  await database.batch([
                    database
                      .prepare(
                        `INSERT INTO organization (id, name, slug, "createdAt")
                         VALUES (?, ?, ?, ?)`,
                      )
                      .bind(
                        organizationId,
                        `${user.name}'s workspace`,
                        `personal-${user.id}`,
                        now,
                      ),
                    database
                      .prepare(
                        `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
                         VALUES (?, ?, ?, ?, ?)`,
                      )
                      .bind(
                        crypto.randomUUID(),
                        organizationId,
                        user.id,
                        "admin",
                        now,
                      ),
                    database
                      .prepare(
                        `INSERT OR IGNORE INTO tenants (org_id, tier, database_binding, updated_at)
                         VALUES (?, 'shared', 'HYPERDRIVE', ?)`,
                      )
                      .bind(organizationId, now),
                  ]);
                },
              },
            },
          },
        }
      : {}),
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
      }),
      organization(),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource,
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "mcp:read",
          "mcp:write",
        ],
        allowDynamicClientRegistration: true,
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !database) return {};

          let orgId =
            typeof referenceId === "string" ? referenceId : null;
          if (!orgId) {
            const membership = await database
              .prepare(
                `SELECT "organizationId" AS organizationId
                 FROM member
                 WHERE "userId" = ?
                 ORDER BY "createdAt" ASC
                 LIMIT 1`,
              )
              .bind(user.id)
              .first<{ organizationId: string }>();
            orgId = membership?.organizationId ?? null;
          }

          return orgId ? { org_id: orgId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource: secureCimdTransport,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  };
}
