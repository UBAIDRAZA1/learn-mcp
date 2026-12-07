import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadDatabaseUrl } from "./load-env.mjs";

const connectorUrl = await loadDatabaseUrl("CONNECTOR_DATABASE_URL");
const parsed = new URL(connectorUrl);
// Hyperdrive connects directly to Postgres; drop Neon's -pooler suffix if present.
if (parsed.hostname.includes("-pooler.")) {
  parsed.hostname = parsed.hostname.replace("-pooler.", ".");
}
parsed.searchParams.delete("channel_binding");

const wranglerJs = fileURLToPath(
  new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
);

const result = spawnSync(
  process.execPath,
  [
    wranglerJs,
    "hyperdrive",
    "create",
    "learn-mcp-step-06-db",
    `--connection-string=${parsed.toString()}`,
    "--caching-disabled=true",
    "--sslmode=require",
    "--binding=HYPERDRIVE",
    "--update-config",
  ],
  {
    stdio: "inherit",
    shell: false,
  },
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
