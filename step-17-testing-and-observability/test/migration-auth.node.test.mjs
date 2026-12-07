import assert from "node:assert/strict";
import { test } from "node:test";
import { isMigrationAuthorized } from "../src/migration-auth.ts";

test("migration endpoint authorization requires the configured secret", async () => {
  const missing = new Request("https://worker.example/auth/migrate", {
    method: "POST",
  });
  assert.equal(await isMigrationAuthorized(missing, "configured-secret"), false);
  assert.equal(await isMigrationAuthorized(missing, undefined), false);
});

test("migration endpoint authorization accepts only a matching secret", async () => {
  const request = new Request("https://worker.example/auth/migrate", {
    method: "POST",
    headers: { "x-migration-secret": "correct-secret" },
  });
  assert.equal(await isMigrationAuthorized(request, "correct-secret"), true);
  assert.equal(await isMigrationAuthorized(request, "different-secret"), false);
});
