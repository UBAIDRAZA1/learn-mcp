import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function parseArg(name) {
  const argv = process.argv.slice(2);
  const idx = argv.indexOf(name);
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1].trim();
  const eq = argv.find((arg) => arg.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1).trim() : "";
}

const orgId = parseArg("--org-id");
const tier = parseArg("--tier") || "shared";
if (!orgId || orgId.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(orgId)) {
  throw new Error(
    "Pass --org-id <company-id> using letters, numbers, underscores, or hyphens (max 128 characters).",
  );
}
if (tier !== "shared" && tier !== "enterprise") {
  throw new Error("Tier must be 'shared' or 'enterprise'.");
}

const binding = tier === "enterprise" ? "ENTERPRISE_HYPERDRIVE" : "HYPERDRIVE";
const sql = `CREATE TABLE IF NOT EXISTS tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared',
  database_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE',
  updated_at INTEGER NOT NULL
);
INSERT INTO tenants (org_id, tier, database_binding, updated_at)
VALUES ('${orgId}', '${tier}', '${binding}', ${Date.now()})
ON CONFLICT(org_id) DO UPDATE SET
  tier = excluded.tier,
  database_binding = excluded.database_binding,
  updated_at = excluded.updated_at;`;

const wranglerJs = fileURLToPath(
  new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
);
const result = spawnSync(
  process.execPath,
  [
    wranglerJs,
    "d1",
    "execute",
    "learn-mcp-step-21-auth",
    "--remote",
    "--command",
    sql,
  ],
  { stdio: "inherit", shell: false },
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
