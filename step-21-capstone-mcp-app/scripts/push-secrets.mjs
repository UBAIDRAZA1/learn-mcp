import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readDotDevVars } from "./load-env.mjs";

const vars = await readDotDevVars();
if (!vars.BETTER_AUTH_SECRET || !vars.MIGRATION_SECRET) {
  throw new Error("BETTER_AUTH_SECRET and MIGRATION_SECRET must be set in .dev.vars.");
}

const wranglerJs = fileURLToPath(
  new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
);

const payloadObj = {
  BETTER_AUTH_SECRET: vars.BETTER_AUTH_SECRET,
  MIGRATION_SECRET: vars.MIGRATION_SECRET,
};
if (vars.REQUEST_STATE_SECRET) {
  payloadObj.REQUEST_STATE_SECRET = vars.REQUEST_STATE_SECRET;
}
if (vars.CONNECTOR_DATABASE_URL) {
  payloadObj.CONNECTOR_DATABASE_URL = vars.CONNECTOR_DATABASE_URL;
}
if (vars.ENTERPRISE_CONNECTOR_DATABASE_URL) {
  payloadObj.ENTERPRISE_CONNECTOR_DATABASE_URL =
    vars.ENTERPRISE_CONNECTOR_DATABASE_URL;
}
for (const key of [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PRICE_ID_PRO",
  "STRIPE_PRICE_ID_TEAM",
]) {
  if (vars[key] && !String(vars[key]).startsWith("replace")) {
    payloadObj[key] = vars[key];
  }
}

const payload = JSON.stringify(payloadObj);

const result = spawnSync(
  process.execPath,
  [wranglerJs, "secret", "bulk", "-", ...process.argv.slice(2)],
  {
    input: payload,
    stdio: ["pipe", "inherit", "inherit"],
    shell: false,
  },
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
