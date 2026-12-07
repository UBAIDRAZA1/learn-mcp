export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export interface AiRunLike {
  run(
    model: string,
    inputs: { text: string | string[] },
  ): Promise<{ data?: number[][] } | unknown>;
}

export interface EmbedOptions {
  ai?: AiRunLike;
  useTestEmbedder?: boolean;
}

export type Embedder = (texts: string[]) => Promise<number[][]>;

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does",
  "for", "from", "get", "have", "how", "i", "if", "in", "is", "it", "my",
  "of", "on", "or", "our", "say", "so", "that", "the", "their", "them",
  "there", "these", "they", "this", "to", "us", "we", "what", "when",
  "where", "which", "who", "will", "with", "would", "you", "your",
]);

const SYNONYM_MAP: Record<string, string[]> = {
  discount: ["discount", "markdown", "rebate", "off", "deduction", "percent"],
  discounts: ["discount", "markdown", "rebate", "off"],
  rebate: ["discount", "rebate"],
  off: ["discount", "off"],
  percent: ["discount", "percent"],
  return: ["return", "refund", "sendback", "exchange"],
  returns: ["return", "refund", "sendback"],
  refund: ["return", "refund"],
  refunds: ["return", "refund"],
  opened: ["opened", "unsealed", "open", "used"],
  unsealed: ["opened", "unsealed"],
  unopened: ["unopened", "sealed"],
  defective: ["defective", "damaged", "broken", "faulty"],
  damaged: ["defective", "damaged", "broken"],
  restocking: ["restocking", "fee"],
  credit: ["credit", "net", "invoice", "payment", "terms"],
  invoice: ["credit", "invoice", "payment", "terms"],
  invoiced: ["credit", "invoice", "payment"],
  net: ["credit", "net", "terms"],
  payment: ["credit", "payment", "terms"],
  billing: ["credit", "payment", "terms"],
  overdue: ["late", "overdue", "fee", "interest"],
  late: ["late", "overdue", "fee"],
  cold: ["cold", "chilled", "refrigerated", "temperature", "vaccine", "insulated", "thermal"],
  vaccines: ["cold", "vaccine", "temperature", "insulated"],
  vaccine: ["cold", "vaccine", "temperature", "insulated"],
  chilled: ["cold", "chilled", "insulated"],
  temperature: ["cold", "temperature", "insulated"],
  thermal: ["cold", "thermal", "insulated", "printer"],
  tote: ["tote", "insulated", "cold", "bag"],
  printer: ["printer", "label", "thermal", "printing"],
  barcode: ["barcode", "scanner", "scan"],
  scanner: ["barcode", "scanner", "scan"],
  wireless: ["wireless", "pos", "terminal", "cordless"],
  pos: ["pos", "terminal", "checkout", "countertop"],
  boxes: ["boxes", "corrugated", "packaging", "shipping"],
  tape: ["tape", "tamper", "packing", "packaging"],
  labels: ["labels", "label", "shipping", "roll"],
  label: ["labels", "label", "shipping", "roll"],
  clearance: ["clearance", "sale"],
  manager: ["manager", "approval", "supervisor"],
  approval: ["manager", "approval", "approve"],
  approve: ["manager", "approval", "approve"],
  bulk: ["bulk", "volume", "large"],
  volume: ["bulk", "volume", "large"],
};

function fnv1a(input: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

function addFeature(vector: Float64Array, feature: string, weight: number): void {
  const index = fnv1a(feature, 2166136261) % EMBEDDING_DIMENSIONS;
  const sign = (fnv1a(feature, 16777619) & 1) === 0 ? 1 : -1;
  vector[index] = (vector[index] ?? 0) + sign * weight;
}

/**
 * Deterministic local embedder used in CI and unit tests when USE_TEST_EMBEDDER=true.
 * Expands domain synonyms and character/word n-grams into a unit-normalized
 * 1,024-dimensional vector so semantic queries match while unrelated queries abstain.
 */
export function deterministicTestEmbed(text: string): number[] {
  const vector = new Float64Array(EMBEDDING_DIMENSIONS);
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const tokens = rawTokens.filter((t) => !STOP_WORDS.has(t));
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    addFeature(vector, `w:${token}`, 2.0);
    const synonyms = SYNONYM_MAP[token];
    if (synonyms) {
      for (const syn of synonyms) {
        addFeature(vector, `syn:${syn}`, 1.5);
      }
    }
    if (token.length >= 4) {
      for (let j = 0; j <= token.length - 3; j += 1) {
        addFeature(vector, `g3:${token.slice(j, j + 3)}`, 0.35);
      }
    }
    if (i + 1 < tokens.length) {
      addFeature(vector, `bi:${token}_${tokens[i + 1]}`, 1.4);
    }
  }

  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const val = vector[i] ?? 0;
    norm += val * val;
  }
  norm = Math.sqrt(norm);
  if (norm === 0) {
    vector[0] = 1;
    return Array.from(vector);
  }
  return Array.from(vector, (v) => Number((v / norm).toFixed(6)));
}

export function assertValidEmbeddings(
  vectors: unknown,
  expectedCount: number,
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} embedding vector(s), received ${
        Array.isArray(vectors) ? vectors.length : typeof vectors
      }.`,
    );
  }

  return vectors.map((vec, index) => {
    if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding at index ${index} must have ${EMBEDDING_DIMENSIONS} dimensions, received ${
          Array.isArray(vec) ? vec.length : typeof vec
        }.`,
      );
    }
    for (let i = 0; i < vec.length; i += 1) {
      if (typeof vec[i] !== "number" || !Number.isFinite(vec[i])) {
        throw new Error(
          `Embedding at index ${index} contains a non-finite value at position ${i}.`,
        );
      }
    }
    return vec as number[];
  });
}

export async function embedTexts(
  texts: string[],
  options: EmbedOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  if (options.useTestEmbedder) {
    return assertValidEmbeddings(
      texts.map((t) => deterministicTestEmbed(t)),
      texts.length,
    );
  }

  if (!options.ai) {
    throw new Error(
      "Workers AI binding (AI) is required to run @cf/baai/bge-m3 unless USE_TEST_EMBEDDER=true.",
    );
  }

  const response = (await options.ai.run(EMBEDDING_MODEL, {
    text: texts,
  })) as { data?: unknown };

  return assertValidEmbeddings(response?.data, texts.length);
}

export function createEmbedder(options: EmbedOptions): Embedder {
  return (texts: string[]) => embedTexts(texts, options);
}

export function toPgVectorLiteral(embedding: readonly number[]): string {
  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Vector literal must have ${EMBEDDING_DIMENSIONS} dimensions, received ${embedding.length}.`,
    );
  }
  return `[${embedding.join(",")}]`;
}

export interface PolicyPassageInput {
  line: number;
  content: string;
}

/**
 * Splits a policy document into one passage per rule, keeping its exact 1-based
 * line number so search citations always map back to the source line.
 */
export function splitDocumentIntoPassages(
  rawContent: string,
): PolicyPassageInput[] {
  const lines = rawContent.split(/\r?\n/);
  const passages: PolicyPassageInput[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    passages.push({
      line: index + 1,
      content: trimmed,
    });
  }

  return passages;
}
