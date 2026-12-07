import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { migrateAuthDatabase } from "../src/auth-migrations";
import { isMigrationAuthorized } from "../src/migration-auth";

describe("Better Auth D1 migrations", () => {
  beforeAll(async () => {
    await migrateAuthDatabase(auth.options);
  });

  it("creates the core, organization, OAuth and JWT tables in local D1", async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all<{ name: string }>();
    const tables = new Set(
      result.results.map(({ name }) => name.toLowerCase().replaceAll("_", "")),
    );

    for (const table of [
      "user",
      "session",
      "account",
      "verification",
      "organization",
      "member",
      "invitation",
      "oauthClient",
      "oauthAccessToken",
      "jwks",
    ]) {
      expect(
        tables.has(table.toLowerCase().replaceAll("_", "")),
        `Expected Better Auth table ${table}`,
      ).toBe(true);
    }
  });

  it("uses Better Auth's D1 column names without Drizzle duplicates", async () => {
    const result = await env.DB.prepare('PRAGMA table_info("session")')
      .all<{ name: string }>();
    const columns = result.results.map(({ name }) => name);

    expect(columns).toContain("expiresAt");
    expect(columns).toContain("userId");
    expect(columns).not.toContain("expires_at");
    expect(columns).not.toContain("user_id");
  });

  it("is idempotent on a second migration run", async () => {
    const result = await migrateAuthDatabase(auth.options);
    expect(result.created).toEqual([]);
    expect(result.added).toEqual([]);
  });
});

describe("migration endpoint authorization", () => {
  it("rejects requests without the configured secret", async () => {
    const request = new Request("https://worker.example/auth/migrate", {
      method: "POST",
    });
    await expect(isMigrationAuthorized(request, "configured-secret"))
      .resolves.toBe(false);
    await expect(isMigrationAuthorized(request, undefined))
      .resolves.toBe(false);
  });

  it("accepts only the matching migration secret", async () => {
    const request = new Request("https://worker.example/auth/migrate", {
      method: "POST",
      headers: { "x-migration-secret": "correct-secret" },
    });
    await expect(isMigrationAuthorized(request, "correct-secret"))
      .resolves.toBe(true);
    await expect(isMigrationAuthorized(request, "different-secret"))
      .resolves.toBe(false);
  });
});
