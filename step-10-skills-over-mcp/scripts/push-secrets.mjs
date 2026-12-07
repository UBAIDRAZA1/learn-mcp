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

const payload = JSON.stringify({
  BETTER_AUTH_SECRET: vars.BETTER_AUTH_SECRET,
  MIGRATION_SECRET: vars.MIGRATION_SECRET,
});

const result = spawnSync(process.execPath, [wranglerJs, "secret", "bulk", "-"], {
  input: payload,
  stdio: ["pipe", "inherit", "inherit"],
  shell: false,
});

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
