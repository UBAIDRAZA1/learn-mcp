import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadDatabaseUrl, loadEnvVar } from "./load-env.mjs";

const { Pool } = pg;
const ROLE_NAME = "stockroom_app";
const isEnterprise = process.argv.includes("--enterprise");

function quoteLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

async function upsertDevVars(updates) {
  const varsPath = fileURLToPath(new URL("../.dev.vars", import.meta.url));
  let existing = "";
  try {
    existing = await readFile(varsPath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const lines = existing ? existing.split(/\r?\n/) : [];
  const handled = new Set();
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) {
      return line;
    }
    const key = trimmed.slice(0, trimmed.indexOf("=")).trim();
    if (Object.hasOwn(updates, key)) {
      handled.add(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });

  for (const [key, value] of Object.entries(updates)) {
    if (!handled.has(key)) {
      nextLines.push(`${key}=${value}`);
    }
  }

  await writeFile(
    varsPath,
    `${nextLines.filter((l, i, arr) => i < arr.length - 1 || l !== "").join("\n")}\n`,
    "utf8",
  );
}

const ownerUrl = await loadDatabaseUrl(
  isEnterprise ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL",
);
let password = await loadEnvVar("CONNECTOR_ROLE_PASSWORD");
if (!password || password.startsWith("replace-with")) {
  password = randomBytes(24).toString("base64url");
}

const pool = new Pool({ connectionString: ownerUrl });
try {
  const existsRes = await pool.query(
    "SELECT 1 FROM pg_roles WHERE rolname = $1",
    [ROLE_NAME],
  );

  if (existsRes.rowCount === 0) {
    await pool.query(
      `CREATE ROLE ${ROLE_NAME} WITH LOGIN PASSWORD ${quoteLiteral(password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
    );
    console.log(`Created role ${ROLE_NAME} with NOBYPASSRLS.`);
  } else {
    await pool.query(
      `ALTER ROLE ${ROLE_NAME} WITH LOGIN PASSWORD ${quoteLiteral(password)} NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
    );
    console.log(`Updated role ${ROLE_NAME} with NOBYPASSRLS.`);
  }

  await pool.query(`
    GRANT USAGE ON SCHEMA public, staging TO ${ROLE_NAME};
    REVOKE ALL ON ALL TABLES IN SCHEMA public, staging FROM ${ROLE_NAME};
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.customers,
      public.categories,
      public.products,
      public.orders,
      public.order_items,
      public.tenants,
      public.company_settings,
      public.policy_documents,
      public.policy_passages,
      public.company_playbooks,
      public.imports,
      public.import_row_results,
      public.sales_reports,
      public.domain_events,
      public.event_subscriptions,
      public.audit_logs,
      public.company_billing,
      public.stripe_checkout_sessions,
      public.stripe_webhook_events
    TO ${ROLE_NAME};
    GRANT SELECT ON public.billing_plans, staging.flat_sales TO ${ROLE_NAME};
    GRANT EXECUTE ON FUNCTION public.resolve_org_for_stripe_webhook(text, text, text) TO ${ROLE_NAME};
    REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM ${ROLE_NAME};
    REVOKE CREATE ON SCHEMA public, staging FROM ${ROLE_NAME};
  `);

  const check = await pool.query(
    `SELECT
       rolname,
       rolsuper,
       rolcreaterole,
       rolbypassrls,
       has_table_privilege($1, 'public.orders', 'SELECT') AS can_select_orders,
       has_table_privilege($1, 'public.company_settings', 'UPDATE') AS can_update_settings,
       has_table_privilege($1, 'public.orders', 'TRUNCATE') AS can_truncate_orders,
       has_schema_privilege($1, 'public', 'CREATE') AS can_create_in_public
     FROM pg_roles
     WHERE rolname = $1`,
    [ROLE_NAME],
  );

  console.log("Role privileges:", check.rows[0]);

  const connectorUrl = new URL(ownerUrl);
  connectorUrl.username = ROLE_NAME;
  connectorUrl.password = password;
  connectorUrl.searchParams.delete("channel_binding");
  if (!connectorUrl.searchParams.has("sslmode")) {
    connectorUrl.searchParams.set("sslmode", "require");
  }

  const targetVar = isEnterprise
    ? "ENTERPRISE_CONNECTOR_DATABASE_URL"
    : "CONNECTOR_DATABASE_URL";

  await upsertDevVars({
    CONNECTOR_ROLE_PASSWORD: password,
    [targetVar]: connectorUrl.toString(),
  });

  console.log(
    `Saved CONNECTOR_ROLE_PASSWORD and ${targetVar} (user=${ROLE_NAME}, host=${connectorUrl.hostname}) to .dev.vars.`,
  );
} finally {
  await pool.end();
}
