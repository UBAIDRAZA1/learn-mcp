import pg from "pg";
import { loadDatabaseUrl } from "./load-env.mjs";
import { deterministicTestEmbed, toPgVectorLiteral } from "../src/embeddings.ts";

const { Client } = pg;
const orgId = "684287e4-ccc4-4e78-96b1-fd5fa52d73dd";
const url = await loadDatabaseUrl("CONNECTOR_DATABASE_URL");
const vecLiteral = toPgVectorLiteral(
  deterministicTestEmbed("discount without manager approval"),
);

const client = new Client({ connectionString: url });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

  console.log("=== EXPLAIN (default planner on small table) ===");
  const seqPlan = await client.query(
    `EXPLAIN (ANALYZE, COSTS OFF)
     SELECT document_id, line
     FROM public.policy_passages
     WHERE org_id = $1
     ORDER BY embedding <=> $2::vector
     LIMIT 3`,
    [orgId, vecLiteral],
  );
  for (const row of seqPlan.rows) {
    console.log(row["QUERY PLAN"]);
  }

  console.log("\n=== EXPLAIN (enable_seqscan = off to verify HNSW index usage) ===");
  await client.query("SET LOCAL enable_seqscan = off");
  const idxPlan = await client.query(
    `EXPLAIN (ANALYZE, COSTS OFF)
     SELECT document_id, line
     FROM public.policy_passages
     WHERE org_id = $1
     ORDER BY embedding <=> $2::vector
     LIMIT 3`,
    [orgId, vecLiteral],
  );
  for (const row of idxPlan.rows) {
    console.log(row["QUERY PLAN"]);
  }

  await client.query("ROLLBACK");
} finally {
  await client.end();
}
