import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { loadDatabaseUrl, loadEnvVar } from "./load-env.mjs";
import {
  assertValidEmbeddings,
  splitDocumentIntoPassages,
  toPgVectorLiteral,
} from "../src/embeddings.ts";

const { Pool } = pg;
const DEFAULT_COMPANIES = [
  "684287e4-ccc4-4e78-96b1-fd5fa52d73dd",
  "ccee3054-93dc-40d8-9a34-0ef5d028189e",
];
const configuredOrgIds = (await loadEnvVar("INVENTORY_ORG_IDS"))
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
if (configuredOrgIds.length > 0 && configuredOrgIds.length !== DEFAULT_COMPANIES.length) {
  throw new Error(
    `INVENTORY_ORG_IDS must contain exactly ${DEFAULT_COMPANIES.length} comma-separated company IDs.`,
  );
}
const companies = configuredOrgIds.length > 0 ? configuredOrgIds : DEFAULT_COMPANIES;
const isEnterprise = process.argv.includes("--enterprise");

const migrationSecret = await loadEnvVar("MIGRATION_SECRET");
const workerBaseUrl =
  process.env.EMBED_WORKER_URL ||
  (await loadEnvVar("BETTER_AUTH_URL")) ||
  "http://localhost:8787";
const embedEndpoint =
  process.env.EMBED_ENDPOINT ||
  `${workerBaseUrl.replace(/\/$/, "")}/ai/embed`;

if (!migrationSecret) throw new Error("MIGRATION_SECRET is required.");

async function embedViaWorker(texts) {
  const res = await fetch(embedEndpoint, {
    method: "POST",
    headers: {
      "x-migration-secret": migrationSecret,
      "content-type": "application/json",
    },
    body: JSON.stringify({ texts }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Embed failed (${res.status}): ${JSON.stringify(json)}`);
  return assertValidEmbeddings(json.data, texts.length);
}

const pool = new Pool({
  connectionString: await loadDatabaseUrl(
    isEnterprise ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL",
  ),
});
const policyDir = new URL("../policies/", import.meta.url);
const policyFiles = (await readdir(policyDir)).filter((f) => f.endsWith(".md")).sort();

try {
  const docs = [];
  for (const file of policyFiles) {
    const raw = await readFile(new URL(file, policyDir), "utf8");
    const passages = splitDocumentIntoPassages(raw);
    const title = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? file;
    docs.push({ file, raw, title, passages });
  }

  for (const orgId of companies) {
    await pool.query("BEGIN");
    await pool.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    let passageCount = 0;
    for (const d of docs) {
      await pool.query(
        `INSERT INTO public.inv_policy_documents (org_id, document_id, title, source_text, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, source_text = EXCLUDED.source_text`,
        [orgId, d.file, d.title, d.raw],
      );
      await pool.query(
        "DELETE FROM public.inv_policy_passages WHERE org_id = $1 AND document_id = $2",
        [orgId, d.file],
      );
      const vectors = await embedViaWorker(d.passages.map((p) => p.content));
      for (let i = 0; i < d.passages.length; i += 1) {
        const p = d.passages[i];
        await pool.query(
          `INSERT INTO public.inv_policy_passages (org_id, passage_id, document_id, line_number, content, embedding)
           VALUES ($1, $2, $3, $4, $5, $6::vector)`,
          [orgId, `${d.file}#L${p.line}`, d.file, p.line, p.content, toPgVectorLiteral(vectors[i])],
        );
        passageCount += 1;
      }
    }

    const prods = await pool.query(
      "SELECT product_id, sku, name, category, description FROM public.inv_products WHERE org_id = $1",
      [orgId],
    );
    if (prods.rows.length > 0) {
      const pTexts = prods.rows.map((r) => `${r.sku} ${r.name} (${r.category}): ${r.description}`);
      const pVecs = await embedViaWorker(pTexts);
      for (let i = 0; i < prods.rows.length; i += 1) {
        await pool.query(
          "UPDATE public.inv_products SET embedding = $3::vector WHERE org_id = $1 AND product_id = $2",
          [orgId, prods.rows[i].product_id, toPgVectorLiteral(pVecs[i])],
        );
      }
    }

    await pool.query("COMMIT");
    console.log(`Embedded ${docs.length} policy docs (${passageCount} passages) and ${prods.rows.length} inventory SKUs for org=${orgId}`);
  }
} finally {
  await pool.end();
}
