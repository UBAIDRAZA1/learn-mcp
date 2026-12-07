import {
  splitDocumentIntoPassages,
  toPgVectorLiteral,
  type Embedder,
} from "./embeddings.ts";
import { RecoverableToolError, type QueryExecutor } from "./sales-queries.ts";
import type { TenantContext } from "./tenant.ts";

export const DEFAULT_SIMILARITY_THRESHOLD = 0.46;
export const MAX_POLICY_DOCUMENT_CHARS = 20_000;
export const MAX_POLICY_PASSAGES = 100;

export interface PolicySearchMatch {
  documentId: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export async function searchSalesPolicy(
  db: QueryExecutor,
  orgId: string,
  embed: Embedder,
  query: string,
  limit = 3,
  threshold = DEFAULT_SIMILARITY_THRESHOLD,
) {
  const [queryVector] = await embed([query]);
  const vectorLiteral = toPgVectorLiteral(queryVector!);

  const rows = await db.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT
       p.document_id,
       d.title,
       p.line,
       p.content,
       round((1 - (p.embedding <=> $1::vector))::numeric, 4)::float8 AS similarity
     FROM public.policy_passages p
     INNER JOIN public.policy_documents d
       ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $2
     ORDER BY p.embedding <=> $1::vector ASC, p.document_id ASC, p.line ASC
     LIMIT $3`,
    [vectorLiteral, orgId, limit],
  );

  const qualifying = rows
    .filter((row) => Number(row.similarity) >= threshold)
    .map((row) => ({
      documentId: row.document_id,
      title: row.title,
      line: row.line,
      content: row.content,
      similarity: Number(row.similarity),
    }));

  if (qualifying.length === 0) {
    return {
      abstained: true,
      threshold,
      topSimilarity: rows[0] ? Number(rows[0].similarity) : 0,
      passages: [] as PolicySearchMatch[],
      message:
        "No company sales policy passage met the similarity threshold. Tell the user clearly that the company's policies do not cover this question.",
    };
  }

  return {
    abstained: false,
    threshold,
    topSimilarity: qualifying[0]!.similarity,
    passages: qualifying,
    message: qualifying
      .map(
        (p) =>
          `[${p.documentId}:${p.line}] (similarity ${p.similarity.toFixed(3)}) ${p.content}`,
      )
      .join("\n"),
  };
}

export async function findProductsByMeaning(
  db: QueryExecutor,
  orgId: string,
  embed: Embedder,
  query: string,
  limit = 5,
) {
  const [queryVector] = await embed([query]);
  const vectorLiteral = toPgVectorLiteral(queryVector!);

  const rows = await db.query<{
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    description: string;
    unit_price: number;
    semantic_similarity: number;
    keyword_rank: number;
    combined_score: number;
  }>(
    `SELECT
       p.product_id,
       p.sku,
       p.name,
       c.name AS category_name,
       p.description,
       p.unit_price::float8 AS unit_price,
       round(coalesce(1 - (p.description_embedding <=> $1::vector), 0)::numeric, 4)::float8 AS semantic_similarity,
       round(ts_rank(p.search_tsv, plainto_tsquery('english', $2))::numeric, 4)::float8 AS keyword_rank,
       round((
         coalesce(1 - (p.description_embedding <=> $1::vector), 0) * 0.8 +
         least(ts_rank(p.search_tsv, plainto_tsquery('english', $2)), 1.0) * 0.2 +
         CASE WHEN lower(p.sku) = lower($2) OR lower($2) LIKE '%' || lower(p.sku) || '%' THEN 0.5 ELSE 0 END
       )::numeric, 4)::float8 AS combined_score
     FROM public.products p
     INNER JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $3
       AND (p.description_embedding IS NOT NULL OR p.search_tsv @@ plainto_tsquery('english', $2))
     ORDER BY combined_score DESC, p.product_id ASC
     LIMIT $4`,
    [vectorLiteral, query, orgId, limit],
  );

  return {
    products: rows.map((row) => ({
      productId: row.product_id,
      sku: row.sku,
      name: row.name,
      categoryName: row.category_name,
      description: row.description,
      unitPrice: Number(row.unit_price),
      semanticSimilarity: Number(row.semantic_similarity),
      keywordRank: Number(row.keyword_rank),
      combinedScore: Number(row.combined_score),
    })),
  };
}

export async function addPolicyDocument(
  db: QueryExecutor,
  ctx: Pick<TenantContext, "orgId" | "role">,
  embed: Embedder,
  input: { documentId: string; title: string; content: string },
) {
  if (ctx.role !== "admin") {
    throw new RecoverableToolError(
      "Forbidden (403): only company admins may add or replace policy documents.",
    );
  }

  if (input.content.length > MAX_POLICY_DOCUMENT_CHARS) {
    throw new RecoverableToolError(
      `Document exceeds maximum length of ${MAX_POLICY_DOCUMENT_CHARS} characters.`,
    );
  }

  const passages = splitDocumentIntoPassages(input.content);
  if (passages.length === 0) {
    throw new RecoverableToolError(
      "Document contains no searchable passages. Include at least one non-heading rule line.",
    );
  }
  if (passages.length > MAX_POLICY_PASSAGES) {
    throw new RecoverableToolError(
      `Document exceeds maximum of ${MAX_POLICY_PASSAGES} passages.`,
    );
  }

  const vectors = await embed(passages.map((p) => p.content));

  const docRows = await db.query<{ version: number; updated_at: string }>(
    `INSERT INTO public.policy_documents (org_id, document_id, title, version, updated_at)
     VALUES ($1, $2, $3, 1, now())
     ON CONFLICT (org_id, document_id) DO UPDATE SET
       title = EXCLUDED.title,
       version = public.policy_documents.version + 1,
       updated_at = now()
     RETURNING version, updated_at::text AS updated_at`,
    [ctx.orgId, input.documentId, input.title],
  );

  await db.query(
    `DELETE FROM public.policy_passages
     WHERE org_id = $1 AND document_id = $2`,
    [ctx.orgId, input.documentId],
  );

  for (let i = 0; i < passages.length; i += 1) {
    const passage = passages[i]!;
    const vectorLiteral = toPgVectorLiteral(vectors[i]!);
    await db.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [ctx.orgId, input.documentId, passage.line, passage.content, vectorLiteral],
    );
  }

  const docMeta = docRows[0]!;
  return {
    documentId: input.documentId,
    title: input.title,
    version: docMeta.version,
    passageCount: passages.length,
    updatedAt: docMeta.updated_at,
  };
}
