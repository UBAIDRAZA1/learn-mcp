import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadEnvVar } from "./load-env.mjs";

const { Pool } = pg;
const migrationsDir = fileURLToPath(new URL("../db/migrations/", import.meta.url));

async function migrateOneDatabase(label, connectionString, files) {
  const pool = new Pool({ connectionString });
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const appliedResult = await pool.query(
      "SELECT filename, checksum FROM public.schema_migrations",
    );
    const applied = new Map(
      appliedResult.rows.map((row) => [row.filename, row.checksum]),
    );

    let appliedCount = 0;
    for (const file of files) {
      const existingChecksum = applied.get(file.filename);
      if (existingChecksum) {
        if (existingChecksum !== file.checksum) {
          throw new Error(
            `[${label}] Migration ${file.filename} was modified after it was applied.`,
          );
        }
        console.log(`[${label}] skip  ${file.filename}`);
        continue;
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(file.sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)",
          [file.filename, file.checksum],
        );
        await client.query("COMMIT");
        appliedCount += 1;
        console.log(`[${label}] apply ${file.filename}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    console.log(
      `[${label}] ${appliedCount === 0 ? "Up to date." : `Applied ${appliedCount} migration(s).`}`,
    );
  } finally {
    await pool.end();
  }
}

const entries = (await readdir(migrationsDir))
  .filter((name) => name.endsWith(".sql"))
  .sort((a, b) => a.localeCompare(b));

const files = await Promise.all(
  entries.map(async (filename) => {
    const sql = await readFile(
      new URL(filename, new URL("../db/migrations/", import.meta.url)),
      "utf8",
    );
    const checksum = createHash("sha256").update(sql).digest("hex");
    return { filename, sql, checksum };
  }),
);

const sharedUrl = await loadEnvVar("DATABASE_URL");
if (!sharedUrl) {
  throw new Error("DATABASE_URL must be set to migrate the shared tenant database.");
}

const targets = [{ label: "shared", url: sharedUrl }];
const enterpriseUrl = await loadEnvVar("ENTERPRISE_DATABASE_URL");
if (enterpriseUrl && !enterpriseUrl.includes("ep-enterprise.us-east-2")) {
  targets.push({ label: "enterprise", url: enterpriseUrl });
} else {
  console.log("Note: ENTERPRISE_DATABASE_URL not set; migrating shared database only.");
}

for (const target of targets) {
  await migrateOneDatabase(target.label, target.url, files);
}
