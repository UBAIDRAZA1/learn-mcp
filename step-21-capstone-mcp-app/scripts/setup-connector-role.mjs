import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadDatabaseUrl, loadEnvVar } from "./load-env.mjs";

const { Pool } = pg;
const ROLE = "stockroom_app";
const isEnterprise = process.argv.includes("--enterprise");

function quoteLit(v) {
  return `'${v.replaceAll("'", "''")}'`;
}

async function upsertDevVars(updates) {
  const p = fileURLToPath(new URL("../.dev.vars", import.meta.url));
  const raw = await readFile(p, "utf8").catch(() => "");
  const lines = raw ? raw.split(/\r?\n/) : [];
  const handled = new Set();
  const next = lines.map((line) => {
    const idx = line.indexOf("=");
    if (idx === -1 || line.trim().startsWith("#")) return line;
    const k = line.slice(0, idx).trim();
    if (Object.hasOwn(updates, k)) {
      handled.add(k);
      return `${k}=${updates[k]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(updates)) {
    if (!handled.has(k)) next.push(`${k}=${v}`);
  }
  await writeFile(p, `${next.filter((l, i, a) => i < a.length - 1 || l !== "").join("\n")}\n`, "utf8");
}

const ownerUrl = await loadDatabaseUrl(isEnterprise ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL");
let password = await loadEnvVar("CONNECTOR_ROLE_PASSWORD");
if (!password || password.startsWith("replace-with")) {
  password = randomBytes(24).toString("base64url");
}

const pool = new Pool({ connectionString: ownerUrl });
try {
  const exists = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [ROLE]);
  if (exists.rowCount === 0) {
    await pool.query(
      `CREATE ROLE ${ROLE} WITH LOGIN PASSWORD ${quoteLit(password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
    );
  } else {
    await pool.query(
      `ALTER ROLE ${ROLE} WITH LOGIN PASSWORD ${quoteLit(password)} NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
    );
  }
  await pool.query(`
    GRANT USAGE ON SCHEMA public TO ${ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.inv_company_settings,
      public.inv_company_playbooks,
      public.inv_suppliers,
      public.inv_products,
      public.inv_purchase_orders,
      public.inv_po_items,
      public.inv_stock_movements,
      public.inv_policy_documents,
      public.inv_policy_passages,
      public.inv_audit_logs
    TO ${ROLE};
    REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM ${ROLE};
    REVOKE CREATE ON SCHEMA public FROM ${ROLE};
  `);
  const connUrl = new URL(ownerUrl);
  connUrl.username = ROLE;
  connUrl.password = password;
  connUrl.searchParams.delete("channel_binding");
  if (!connUrl.searchParams.has("sslmode")) connUrl.searchParams.set("sslmode", "require");

  const varName = isEnterprise ? "ENTERPRISE_CONNECTOR_DATABASE_URL" : "CONNECTOR_DATABASE_URL";
  await upsertDevVars({ CONNECTOR_ROLE_PASSWORD: password, [varName]: connUrl.toString() });
  console.log(`Configured ${ROLE} (NOBYPASSRLS) and saved ${varName}.`);
} finally {
  await pool.end();
}
