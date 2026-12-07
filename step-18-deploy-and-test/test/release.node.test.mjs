import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("wrangler.jsonc defines isolated dev, staging, and production environments with observability", async () => {
  const wrangler = JSON.parse(
    await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
  );

  assert.equal(wrangler.name, "learn-mcp-step-18");
  assert.equal(wrangler.observability?.enabled, true);
  assert.equal(wrangler.observability?.logs?.enabled, true);
  assert.equal(wrangler.observability?.traces?.enabled, true);

  const staging = wrangler.env?.staging;
  const prod = wrangler.env?.production;
  assert.ok(staging, "staging environment must be configured");
  assert.ok(prod, "production environment must be configured");

  assert.equal(staging.name, "learn-mcp-step-18-staging");
  assert.equal(prod.name, "learn-mcp-step-18-prod");
  assert.notEqual(staging.vars?.BETTER_AUTH_URL, prod.vars?.BETTER_AUTH_URL);
  assert.notEqual(staging.vars?.BETTER_AUTH_URL, wrangler.vars?.BETTER_AUTH_URL);

  const stagingQueues = staging.queues?.producers?.map((q) => q.queue) ?? [];
  const prodQueues = prod.queues?.producers?.map((q) => q.queue) ?? [];
  assert.ok(stagingQueues.every((q) => q.endsWith("-staging")));
  assert.ok(prodQueues.every((q) => q.endsWith("-prod")));
  assert.notEqual(
    staging.workflows?.[0]?.name,
    prod.workflows?.[0]?.name,
  );
});

test("package.json, CI/CD workflow, and release runbooks define gated staging-to-production deployment and rollback", async () => {
  const pkg = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.ok(pkg.scripts["deploy:staging"]);
  assert.ok(pkg.scripts["deploy:production"]);
  assert.ok(pkg.scripts["rollback:production"]);
  assert.ok(pkg.scripts["versions:list"]);

  const cdYaml = await readFile(
    new URL("../../.github/workflows/step-18-cd.yml", import.meta.url),
    "utf8",
  );
  assert.match(cdYaml, /npm run typecheck/);
  assert.match(cdYaml, /npm test/);
  assert.match(cdYaml, /npm run evals/);
  assert.match(cdYaml, /deploy-staging/);
  assert.match(cdYaml, /deploy-production/);
  assert.match(cdYaml, /environment:\s*production/);

  for (const doc of [
    "../DEPLOYMENT.md",
    "../CROSS-CLIENT-TEST-PLAN.md",
    "../RELEASE-CHECKLIST.md",
  ]) {
    const content = await readFile(new URL(doc, import.meta.url), "utf8");
    assert.ok(content.length > 300, `${doc} must not be empty`);
  }
});
