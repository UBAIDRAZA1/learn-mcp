import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadDatabaseUrl } from "./load-env.mjs";

const isEnterprise = process.argv.includes("--enterprise");
const envKey = isEnterprise
  ? "ENTERPRISE_CONNECTOR_DATABASE_URL"
  : "CONNECTOR_DATABASE_URL";
const configName = isEnterprise
  ? "learn-mcp-step-07-enterprise-db"
  : "learn-mcp-step-07-shared-db";
const bindingName = isEnterprise ? "ENTERPRISE_HYPERDRIVE" : "HYPERDRIVE";

const connectorUrl = await loadDatabaseUrl(envKey);
const parsed = new URL(connectorUrl);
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
    configName,
    `--connection-string=${parsed.toString()}`,
    "--caching-disabled=true",
    "--sslmode=require",
    `--binding=${bindingName}`,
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
