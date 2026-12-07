import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getOAuthAuthorizationRedirect,
  getOAuthConsentQuery,
} from "../src/oauth-flow.ts";

test("sign-in resumes a valid OAuth authorization request", () => {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: "https://client.example/metadata.json",
    redirect_uri: "https://client.example/callback",
    scope: "openid mcp:read",
    state: "state-123",
    code_challenge: "challenge-123",
    code_challenge_method: "S256",
  });

  assert.equal(
    getOAuthAuthorizationRedirect(params),
    "/api/auth/oauth2/authorize?response_type=code&client_id=https%3A%2F%2Fclient.example%2Fmetadata.json&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback&scope=openid+mcp%3Aread&state=state-123&code_challenge=challenge-123&code_challenge_method=S256",
  );
});

test("sign-in does not treat an incomplete OAuth query as a continuation", () => {
  assert.equal(
    getOAuthAuthorizationRedirect(new URLSearchParams("redirect=https://elsewhere.example")),
    null,
  );
  assert.equal(
    getOAuthAuthorizationRedirect(
      new URLSearchParams("response_type=code&redirect_uri=https://client.example/callback"),
    ),
    null,
  );
});

test("consent POST sends only the signed OAuth query", () => {
  const params = new URLSearchParams(
    "response_type=code&client_id=https%3A%2F%2Fclient.example%2Fmetadata.json&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback&scope=openid+mcp%3Aread&state=state-123&sig=signed-value&ba_param=client_id&ba_param=redirect_uri&ba_param=scope",
  );

  assert.equal(
    getOAuthConsentQuery(params),
    "client_id=https%3A%2F%2Fclient.example%2Fmetadata.json&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback&scope=openid+mcp%3Aread&sig=signed-value&ba_param=client_id&ba_param=redirect_uri&ba_param=scope",
  );
  assert.equal(
    getOAuthConsentQuery(new URLSearchParams("response_type=code")),
    null,
  );
});
