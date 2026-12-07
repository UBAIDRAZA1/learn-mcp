import { loadEnvVar } from "./load-env.mjs";

const secret = await loadEnvVar("MIGRATION_SECRET");
if (!secret) throw new Error("MIGRATION_SECRET is required.");
const baseUrl =
  (await loadEnvVar("BETTER_AUTH_URL")) ||
  "https://learn-mcp-step-21.ubaid-raza.workers.dev";

const url = `${baseUrl.replace(/\/$/, "")}/auth/migrate`;
const res = await fetch(url, {
  method: "POST",
  headers: { "x-migration-secret": secret },
});
const body = await res.json().catch(() => ({}));
if (!res.ok) {
  throw new Error(`Auth migration failed (${res.status}): ${JSON.stringify(body)}`);
}
console.log("Step 21 D1 auth migration result:", body);
