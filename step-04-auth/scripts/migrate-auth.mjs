import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const secretsPath = fileURLToPath(
  new URL("../.wrangler-secrets.json", import.meta.url),
);
let localSecrets = {};
try {
  localSecrets = JSON.parse(await readFile(secretsPath, "utf8"));
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

const baseUrl = process.env.BETTER_AUTH_URL ?? localSecrets.BETTER_AUTH_URL;
const secret = process.env.MIGRATION_SECRET ?? localSecrets.MIGRATION_SECRET;

if (!baseUrl) {
  throw new Error("Set BETTER_AUTH_URL to the deployed Worker URL.");
}

if (!secret) {
  throw new Error("Set MIGRATION_SECRET to the secret configured on the Worker.");
}

const workerUrl = new URL(baseUrl);
if (
  workerUrl.protocol !== "https:" ||
  workerUrl.username ||
  workerUrl.password ||
  workerUrl.hostname !== "learn-mcp-step-04.ubaid-raza.workers.dev"
) {
  throw new Error(
    "BETTER_AUTH_URL must be the configured HTTPS URL for learn-mcp-step-04.",
  );
}

const response = await fetch(new URL("/auth/migrate", workerUrl), {
  method: "POST",
  headers: {
    "x-migration-secret": secret,
  },
  redirect: "manual",
});

const text = await response.text();
if (!response.ok) {
  throw new Error(`Migration failed (${response.status}): ${text}`);
}

console.log(text);
