import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadDatabaseUrl } from "./load-env.mjs";

const { Pool } = pg;
const migrationsDir = fileURLToPath(new URL("../db/migrations/", import.meta.url));
const databaseUrl = await loadDatabaseUrl("DATABASE_URL");
const pool = new Pool({ connectionString: databaseUrl });

try {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  const entries = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const appliedResult = await pool.query(
    "SELECT filename, checksum FROM public.schema_migrations",
  );
  const applied = new Map(
    appliedResult.rows.map((row) => [row.filename, row.checksum]),
  );

  let appliedCount = 0;

  for (const filename of entries) {
    const sql = await readFile(
      new URL(filename, new URL("../db/migrations/", import.meta.url)),
      "utf8",
    );
    const checksum = createHash("sha256").update(sql).digest("hex");

    const existingChecksum = applied.get(filename);
    if (existingChecksum) {
      if (existingChecksum !== checksum) {
        throw new Error(
          `Migration ${filename} was modified after it was already applied.`,
        );
      }
      console.log(`skip  ${filename}`);
      continue;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(
        "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)",
        [filename, checksum],
      );
      await client.query("COMMIT");
      appliedCount += 1;
      console.log(`apply ${filename}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  console.log(
    appliedCount === 0
      ? "No pending migrations."
      : `Applied ${appliedCount} migration(s).`,
  );
} finally {
  await pool.end();
}
