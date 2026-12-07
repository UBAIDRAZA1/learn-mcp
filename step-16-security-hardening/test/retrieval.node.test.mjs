import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import pg from "pg";
import { loadEnvVar } from "../scripts/load-env.mjs";
import {
  EMBEDDING_DIMENSIONS,
  assertValidEmbeddings,
  createEmbedder,
  deterministicTestEmbed,
  embedTexts,
  splitDocumentIntoPassages,
} from "../src/embeddings.ts";
import {
  DEFAULT_SIMILARITY_THRESHOLD,
  MAX_POLICY_DOCUMENT_CHARS,
  addPolicyDocument,
  findProductsByMeaning,
  searchSalesPolicy,
} from "../src/retrieval.ts";
import { RecoverableToolError } from "../src/sales-queries.ts";

const { Client } = pg;

test("embedTexts returns 1,024-dim vectors and fails loudly on wrong dimensions", async () => {
  const vectors = await embedTexts(["discount rule"], { useTestEmbedder: true });
  assert.equal(vectors.length, 1);
  assert.equal(vectors[0].length, EMBEDDING_DIMENSIONS);

  assert.throws(() => assertValidEmbeddings([[0.1, 0.2]], 1), /1024 dimensions/);
  assert.throws(() => assertValidEmbeddings([new Array(1024).fill(Number.NaN)], 1), /non-finite/);

  const mockAi = {
    async run() {
      return { data: [new Array(512).fill(0.1)] };
    },
  };
  await assert.rejects(() => embedTexts(["test"], { ai: mockAi }), /1024 dimensions/);
});

test("splitDocumentIntoPassages preserves exact 1-based rule line numbers", () => {
  const doc = `# Title\n\n1. First rule.\n2. Second rule.\n`;
  assert.deepEqual(splitDocumentIntoPassages(doc), [
    { line: 3, content: "1. First rule." },
    { line: 4, content: "2. Second rule." },
  ]);
});

test("searchSalesPolicy returns cited passages above threshold and abstains below threshold", async () => {
  const embedder = createEmbedder({ useTestEmbedder: true });

  const citedDb = {
    async query(sql, params) {
      assert.match(sql, /org_id\s*=\s*\$2/i);
      assert.equal(params[1], "org-shared");
      return [
        {
          document_id: "discount-policy.md",
          title: "Standard Distributor Discount Policy",
          line: 3,
          content: "1. Standard sales reps may grant up to a 10% discount.",
          similarity: 0.7821,
        },
      ];
    },
  };

  const hit = await searchSalesPolicy(
    citedDb,
    "org-shared",
    embedder,
    "What discount can a sales rep approve?",
    3,
    DEFAULT_SIMILARITY_THRESHOLD,
  );
  assert.equal(hit.abstained, false);
  assert.equal(hit.passages[0].documentId, "discount-policy.md");
  assert.equal(hit.passages[0].line, 3);

  const lowSimDb = {
    async query() {
      return [
        {
          document_id: "discount-policy.md",
          title: "Standard Distributor Discount Policy",
          line: 3,
          content: "1. Standard sales reps may grant up to a 10% discount.",
          similarity: 0.12,
        },
      ];
    },
  };

  const abstained = await searchSalesPolicy(
    lowSimDb,
    "org-shared",
    embedder,
    "What is the dental insurance enrollment window?",
    3,
    DEFAULT_SIMILARITY_THRESHOLD,
  );
  assert.equal(abstained.abstained, true);
  assert.deepEqual(abstained.passages, []);
  assert.match(abstained.message, /do not cover/i);
});

test("findProductsByMeaning passes embedding and text query scoped to caller orgId", async () => {
  const embedder = createEmbedder({ useTestEmbedder: true });
  const calls = [];
  const db = {
    async query(sql, params) {
      calls.push({ sql, params });
      return [
        {
          product_id: "SKU-CLD-01",
          sku: "SKU-CLD-01",
          name: "Insulated Thermal Tote",
          category_name: "Cold Chain",
          description: "Insulated Thermal Tote engineered for cold-chain delivery, keeping vaccines cold.",
          unit_price: 36,
          semantic_similarity: 0.72,
          keyword_rank: 0.25,
          combined_score: 0.626,
        },
      ];
    },
  };

  const res = await findProductsByMeaning(
    db,
    "org-shared",
    embedder,
    "something for keeping vaccines cold",
    5,
  );
  assert.equal(res.products.length, 1);
  assert.equal(res.products[0].sku, "SKU-CLD-01");
  assert.equal(calls[0].params[2], "org-shared");
});

test("addPolicyDocument enforces admin role, size limits, and transactional replacement", async () => {
  const embedder = createEmbedder({ useTestEmbedder: true });
  const calls = [];
  const db = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (/INSERT INTO public\.policy_documents/i.test(sql)) {
        return [{ version: 2, updated_at: "2026-12-03T00:00:00Z" }];
      }
      return [];
    },
  };

  await assert.rejects(
    () =>
      addPolicyDocument(
        db,
        { orgId: "org-shared", role: "member" },
        embedder,
        { documentId: "doc.md", title: "Doc", content: "1. Rule one." },
      ),
    /Forbidden/,
  );

  await assert.rejects(
    () =>
      addPolicyDocument(
        db,
        { orgId: "org-shared", role: "admin" },
        embedder,
        {
          documentId: "big.md",
          title: "Big",
          content: "a".repeat(MAX_POLICY_DOCUMENT_CHARS + 1),
        },
      ),
    RecoverableToolError,
  );

  const saved = await addPolicyDocument(
    db,
    { orgId: "org-shared", role: "admin" },
    embedder,
    {
      documentId: "shipping-policy.md",
      title: "Shipping Policy",
      content: "# Shipping Policy\n\n1. Same-day dispatch before 2 PM.\n2. Cold-chain orders ship priority.",
    },
  );
  assert.equal(saved.version, 2);
  assert.equal(saved.passageCount, 2);
  assert.equal(calls.length, 4);
});

test("migration 0007 enables pgvector, HNSW indexes, and forced RLS on policy tables", async () => {
  const m7 = await readFile(
    new URL("../db/migrations/0007_pgvector_policies_and_products.sql", import.meta.url),
    "utf8",
  );
  assert.match(m7, /CREATE EXTENSION IF NOT EXISTS vector/i);
  assert.match(m7, /embedding vector\(1024\) NOT NULL/i);
  assert.match(m7, /ALTER TABLE public\.policy_documents FORCE ROW LEVEL SECURITY/i);
  assert.match(m7, /ALTER TABLE public\.policy_passages FORCE ROW LEVEL SECURITY/i);
  assert.match(m7, /USING hnsw \(embedding vector_cosine_ops\)/i);
});

const sharedConnectorUrl = await loadEnvVar("CONNECTOR_DATABASE_URL");
test(
  "live pgvector isolation: Company A search never returns Company B passages",
  { skip: sharedConnectorUrl ? false : "CONNECTOR_DATABASE_URL not set." },
  async () => {
    const ORG_A = "684287e4-ccc4-4e78-96b1-fd5fa52d73dd";
    const client = new Client({ connectionString: sharedConnectorUrl });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
      const vec = `[${deterministicTestEmbed("enterprise 25% discount").join(",")}]`;
      // Query intentionally omits WHERE org_id; RLS must enforce isolation.
      const res = await client.query(
        `SELECT org_id FROM public.policy_passages ORDER BY embedding <=> $1::vector LIMIT 5`,
        [vec],
      );
      assert.ok(res.rows.length > 0);
      for (const row of res.rows) {
        assert.equal(row.org_id, ORG_A);
      }
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  },
);
