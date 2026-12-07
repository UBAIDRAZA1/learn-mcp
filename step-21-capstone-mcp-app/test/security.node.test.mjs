import assert from "node:assert/strict";
import test from "node:test";
import {
  assertToolAuthorized,
  redactSecrets,
  sealConfirmationToken,
  verifyAccessTokenClaims,
  verifyConfirmationToken,
} from "../src/security.ts";
import { sanitizeUntrustedText } from "../src/inventory-queries.ts";

const expectedClaims = {
  issuer: "https://inventory.example/api/auth",
  audience: "https://inventory.example/mcp",
  nowSeconds: 100,
};

test("access tokens must match issuer, audience, subject and expiry", () => {
  const claims = {
    sub: "user-1",
    iss: "https://inventory.example/api/auth/",
    aud: ["https://inventory.example/mcp"],
    exp: 101,
    scope: "mcp:read",
  };
  assert.deepEqual(verifyAccessTokenClaims(claims, expectedClaims).scopes, ["mcp:read"]);
  assert.throws(
    () => verifyAccessTokenClaims({ ...claims, aud: "https://other.example/mcp" }, expectedClaims),
    { reason: "invalid_audience" },
  );
  assert.throws(
    () => verifyAccessTokenClaims({ ...claims, exp: 100 }, expectedClaims),
    { reason: "expired" },
  );
  assert.throws(
    () => {
      const { exp: _exp, ...withoutExpiry } = claims;
      verifyAccessTokenClaims(withoutExpiry, expectedClaims);
    },
    { reason: "expired" },
  );
});

test("each tool requires its declared scope and role", () => {
  assert.throws(
    () => assertToolAuthorized({ toolName: "record_stock_movement", grantedScopes: [], role: "member" }),
    { requiredScope: "mcp:write" },
  );
  assert.throws(
    () => assertToolAuthorized({ toolName: "list_inventory", grantedScopes: ["mcp:write"], role: "member" }),
    { requiredScope: "mcp:read" },
  );
  assert.throws(
    () => assertToolAuthorized({ toolName: "list_audit_logs", grantedScopes: ["mcp:read"], role: "member" }),
    /requires company manager\/admin role/,
  );
  assert.doesNotThrow(
    () => assertToolAuthorized({ toolName: "record_stock_movement", grantedScopes: ["mcp:write"], role: "member" }),
  );
});

test("confirmation tokens are bound to user, company, tool, arguments and expiry", async () => {
  const token = await sealConfirmationToken("test-secret", {
    orgId: "org-a",
    userId: "user-a",
    toolName: "create_purchase_order",
    argsDigest: "digest-a",
    expectedText: "CREATE PO SUP-1 45.00",
    nowSeconds: 100,
  });
  const expected = {
    orgId: "org-a",
    userId: "user-a",
    toolName: "create_purchase_order",
    argsDigest: "digest-a",
    typedConfirmation: "CREATE PO SUP-1 45.00",
    nowSeconds: 101,
  };
  assert.deepEqual(await verifyConfirmationToken("test-secret", token, expected), { valid: true });
  assert.equal((await verifyConfirmationToken("test-secret", token, { ...expected, userId: "user-b" })).valid, false);
  assert.equal((await verifyConfirmationToken("test-secret", token, { ...expected, argsDigest: "digest-b" })).valid, false);
  assert.equal((await verifyConfirmationToken("test-secret", token, { ...expected, nowSeconds: 401 })).valid, false);
});

test("untrusted text is bounded and secret-bearing errors are redacted", () => {
  assert.equal(sanitizeUntrustedText("  vendor\u0000 note\n with   spacing  ", 30), "vendor note with spacing");
  const clean = redactSecrets(
    "postgresql://app:db-password@db.example/neon Bearer abc.def.ghi sk_test_12345678",
    ["local-secret-value"],
  );
  assert.doesNotMatch(clean, /db-password|abc\.def\.ghi|sk_test_12345678|local-secret-value/);
});
