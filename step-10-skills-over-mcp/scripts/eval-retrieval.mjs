import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { loadEnvVar } from "./load-env.mjs";
import {
  EMBEDDING_MODEL,
  assertValidEmbeddings,
  deterministicTestEmbed,
  splitDocumentIntoPassages,
} from "../src/embeddings.ts";
import { searchSalesPolicy } from "../src/retrieval.ts";

const { Client } = pg;

function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

async function createEvalEmbedder(useTestOnly) {
  const accountId = await loadEnvVar("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = await loadEnvVar("CLOUDFLARE_API_TOKEN");
  const migrationSecret = await loadEnvVar("MIGRATION_SECRET");
  const workerEmbedUrl =
    (await loadEnvVar("EMBED_WORKER_URL")) ||
    "https://learn-mcp-step-10.ubaid-raza.workers.dev/ai/embed";

  if (!useTestOnly && accountId && apiToken) {
    return {
      mode: EMBEDDING_MODEL,
      embed: async (texts) => {
        const response = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${apiToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ text: texts }),
          },
        );
        const payload = await response.json();
        if (!response.ok || !payload?.success) {
          throw new Error(`Workers AI error: ${JSON.stringify(payload)}`);
        }
        return assertValidEmbeddings(payload.result?.data, texts.length);
      },
    };
  }

  if (!useTestOnly && migrationSecret) {
    return {
      mode: `${EMBEDDING_MODEL} (via Worker AI)`,
      embed: async (texts) => {
        const response = await fetch(workerEmbedUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-migration-secret": migrationSecret,
          },
          body: JSON.stringify({ texts }),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload?.data) {
          throw new Error(`Worker /ai/embed error (${response.status})`);
        }
        return assertValidEmbeddings(payload.data, texts.length);
      },
    };
  }

  return {
    mode: "test-embedder",
    embed: async (texts) =>
      assertValidEmbeddings(
        texts.map((t) => deterministicTestEmbed(t)),
        texts.length,
      ),
  };
}

async function loadLocalPassages(company, embed) {
  const dir = new URL(`../policies/${company}/`, import.meta.url);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const passages = [];
  for (const file of files) {
    const raw = await readFile(new URL(file, dir), "utf8");
    const items = splitDocumentIntoPassages(raw);
    const vectors = await embed(items.map((i) => i.content));
    for (let idx = 0; idx < items.length; idx += 1) {
      passages.push({
        documentId: file,
        line: items[idx].line,
        content: items[idx].content,
        embedding: vectors[idx],
      });
    }
  }
  return passages;
}

const evalConfig = JSON.parse(
  await readFile(new URL("../evals/retrieval.json", import.meta.url), "utf8"),
);
const threshold = Number(evalConfig.threshold ?? 0.38);
const forceLocal =
  process.argv.includes("--local") ||
  process.argv.includes("--test-embedder") ||
  (await loadEnvVar("USE_TEST_EMBEDDER")) === "true";

const sharedUrl = await loadEnvVar("CONNECTOR_DATABASE_URL");
const enterpriseUrl = await loadEnvVar("ENTERPRISE_CONNECTOR_DATABASE_URL");
const useLiveDb =
  !forceLocal &&
  Boolean(sharedUrl) &&
  !sharedUrl.includes("ep-shared.us-east-2");

const { mode, embed } = await createEvalEmbedder(forceLocal || !useLiveDb);
console.log(
  `Running retrieval eval (${evalConfig.questions.length} questions, threshold=${threshold}, mode=${mode}, target=${useLiveDb ? "live-pgvector" : "local-ci"})`,
);

let answerableTotal = 0;
let foundInTop3 = 0;
let abstainTotal = 0;
let correctAbstentions = 0;

const localIndex = !useLiveDb
  ? {
      shared: await loadLocalPassages("shared", embed),
      enterprise: await loadLocalPassages("enterprise", embed),
    }
  : null;

for (const q of evalConfig.questions) {
  let result;
  if (useLiveDb) {
    const connUrl =
      q.company === "enterprise" &&
      enterpriseUrl &&
      !enterpriseUrl.includes("ep-enterprise.us-east-2")
        ? enterpriseUrl
        : sharedUrl;
    const client = new Client({ connectionString: connUrl });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [q.orgId]);
      result = await searchSalesPolicy(
        {
          query: async (sql, params = []) =>
            (await client.query(sql, [...params])).rows,
        },
        q.orgId,
        embed,
        q.query,
        3,
        threshold,
      );
      await client.query("COMMIT");
    } finally {
      await client.end();
    }
  } else {
    const [qVec] = await embed([q.query]);
    const ranked = localIndex[q.company]
      .map((p) => ({
        ...p,
        similarity: Number(cosineSimilarity(qVec, p.embedding).toFixed(4)),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);
    const qualifying = ranked.filter((p) => p.similarity >= threshold);
    result = {
      abstained: qualifying.length === 0,
      topSimilarity: ranked[0]?.similarity ?? 0,
      passages: qualifying,
    };
  }

  if (q.abstain) {
    abstainTotal += 1;
    const ok = result.abstained === true;
    if (ok) correctAbstentions += 1;
    console.log(
      `${ok ? "PASS" : "FAIL"} [${q.id}] expected=ABSTAIN abstained=${result.abstained} topSim=${result.topSimilarity}`,
    );
  } else {
    answerableTotal += 1;
    const hit = result.passages.some(
      (p) => p.documentId === q.expectedDocumentId && p.line === q.expectedLine,
    );
    if (hit) foundInTop3 += 1;
    const top = result.passages[0];
    console.log(
      `${hit ? "PASS" : "FAIL"} [${q.id}] expected=${q.expectedDocumentId}:${q.expectedLine} got=${top ? `${top.documentId}:${top.line}` : "ABSTAINED"} topSim=${result.topSimilarity}`,
    );
  }
}

const hitRate = answerableTotal ? foundInTop3 / answerableTotal : 0;
const abstainRate = abstainTotal ? correctAbstentions / abstainTotal : 0;
console.log(
  `\nSummary: foundInTop3=${foundInTop3}/${answerableTotal} (${(hitRate * 100).toFixed(1)}%), correctAbstentions=${correctAbstentions}/${abstainTotal} (${(abstainRate * 100).toFixed(1)}%)`,
);

if (foundInTop3 < answerableTotal || correctAbstentions < abstainTotal) {
  console.error("Retrieval evaluation failed: accuracy or abstention dropped below 100%.");
  process.exit(1);
}
