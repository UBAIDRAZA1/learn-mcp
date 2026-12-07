import { readFile } from "node:fs/promises";
import pg from "pg";
import { loadDatabaseUrl, loadEnvVar } from "./load-env.mjs";
import { searchSupplierPolicy } from "../src/inventory-queries.ts";
import { assertValidEmbeddings } from "../src/embeddings.ts";

const { Pool } = pg;
const isEnterprise = process.argv.includes("--enterprise");
const configuredOrgIds = (await loadEnvVar("INVENTORY_ORG_IDS"))
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
const ORG_ID =
  (await loadEnvVar("INVENTORY_EVAL_ORG_ID")) ||
  configuredOrgIds[0] ||
  "684287e4-ccc4-4e78-96b1-fd5fa52d73dd";
const evalSet = JSON.parse(
  await readFile(new URL("../evals/retrieval.json", import.meta.url), "utf8"),
);
const connStr = await loadDatabaseUrl(
  isEnterprise ? "ENTERPRISE_CONNECTOR_DATABASE_URL" : "CONNECTOR_DATABASE_URL",
);
const migrationSecret = await loadEnvVar("MIGRATION_SECRET");
if (!migrationSecret) throw new Error("MIGRATION_SECRET is required.");
const workerBaseUrl =
  process.env.EMBED_WORKER_URL ||
  (await loadEnvVar("BETTER_AUTH_URL")) ||
  "http://localhost:8787";
const embedEndpoint =
  process.env.EMBED_ENDPOINT ||
  `${workerBaseUrl.replace(/\/$/, "")}/ai/embed`;

const embedRes = await fetch(embedEndpoint, {
  method: "POST",
  headers: {
    "x-migration-secret": migrationSecret,
    "content-type": "application/json",
  },
  body: JSON.stringify({ texts: evalSet.questions.map((q) => q.query) }),
});
if (!embedRes.ok) {
  throw new Error(`Embedding request failed (${embedRes.status}): ${await embedRes.text()}`);
}
const embedJson = await embedRes.json();
const vectors = assertValidEmbeddings(embedJson.data, evalSet.questions.length);

const pool = new Pool({ connectionString: connStr });
let answerablePass = 0;
let answerableTotal = 0;
let abstainPass = 0;
let abstainTotal = 0;

try {
  for (let i = 0; i < evalSet.questions.length; i += 1) {
    const q = evalSet.questions[i];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_ID]);
      const out = await searchSupplierPolicy(
        { query: async (sql, p = []) => (await client.query(sql, [...p])).rows },
        ORG_ID,
        vectors[i],
        { limit: 3, minScore: evalSet.threshold },
      );
      await client.query("ROLLBACK");

      if (q.shouldAbstain) {
        abstainTotal += 1;
        const ok = out.abstained === true;
        if (ok) abstainPass += 1;
        console.log(`${ok ? "PASS" : "FAIL"} [${q.id}] expected=ABSTAIN abstained=${out.abstained} topSim=${out.topScore}`);
      } else {
        answerableTotal += 1;
        const ok =
          !out.abstained &&
          out.matches.some(
            (m) => m.documentId === q.expectedDocId && m.lineNumber === q.expectedLine,
          );
        if (ok) answerablePass += 1;
        const got = out.matches[0]?.citation ?? "abstained";
        console.log(`${ok ? "PASS" : "FAIL"} [${q.id}] expected=${q.expectedDocId}:${q.expectedLine} got=${got} topSim=${out.topScore}`);
      }
    } finally {
      client.release();
    }
  }
} finally {
  await pool.end();
}

console.log(
  `\nInventory retrieval summary: foundInTop3=${answerablePass}/${answerableTotal}, correctAbstentions=${abstainPass}/${abstainTotal}`,
);
if (answerablePass < answerableTotal || abstainPass < abstainTotal) process.exit(1);
