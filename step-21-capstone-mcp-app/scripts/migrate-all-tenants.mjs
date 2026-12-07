import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { loadDatabaseUrl, loadEnvVar } from "./load-env.mjs";

const { Pool } = pg;

async function migrateTarget(label, connStr) {
  const pool = new Pool({ connectionString: connStr });
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public._step21_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const migDir = new URL("../db/migrations/", import.meta.url);
    const files = (await readdir(migDir)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const done = await pool.query(
        "SELECT 1 FROM public._step21_migrations WHERE filename = $1",
        [file],
      );
      if (done.rowCount > 0) continue;
      const sql = await readFile(new URL(file, migDir), "utf8");
      console.log(`[${label}] apply ${file}`);
      await pool.query(sql);
      await pool.query("INSERT INTO public._step21_migrations (filename) VALUES ($1)", [file]);
    }
    console.log(`[${label}] Inventory schema migrations up to date.`);
  } finally {
    await pool.end();
  }
}

await migrateTarget("shared", await loadDatabaseUrl("DATABASE_URL"));
const enterpriseUrl = await loadEnvVar("ENTERPRISE_DATABASE_URL");
if (enterpriseUrl) {
  await migrateTarget("enterprise", enterpriseUrl);
}
