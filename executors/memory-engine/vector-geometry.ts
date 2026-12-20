import { isRecord } from '@mangekyo/kernel';
import { normalizeVector } from './embedding-client.ts';
import { cosineSimilarity, MIN_SEMANTIC_SIMILARITY } from './ranking.ts';

export const DEFAULT_CONFLICT_COSINE_CEILING = MIN_SEMANTIC_SIMILARITY;
export const DEFAULT_NEAR_DUPLICATE_COSINE_FLOOR = 0.88;
export const INLINE_EMBEDDING_MODEL = 'inline';

export type NormalizedEmbedding = Readonly<{
  model: string;
  vector: readonly number[];
}>;

function parseVectorCarrier(raw: unknown): NormalizedEmbedding | undefined {
  if (Array.isArray(raw)) {
    const vector = normalizeVector(raw);
    return vector ? { model: INLINE_EMBEDDING_MODEL, vector } : undefined;
  }
  if (!isRecord(raw)) return undefined;
  const vector = normalizeVector(raw.vector);
  if (!vector) return undefined;
  const model = typeof raw.model === 'string' && raw.model.trim()
    ? raw.model.trim()
    : INLINE_EMBEDDING_MODEL;
  return { model, vector };
}

/** Extract and L2-normalize an embedding stored on an authorized fact payload. */
export function extractFactEmbedding(data: unknown): NormalizedEmbedding | undefined {
  if (!isRecord(data)) return undefined;
  const direct = parseVectorCarrier(data.embedding);
  if (direct) return direct;
  if (isRecord(data.entity)) return parseVectorCarrier(data.entity.embedding);
  return undefined;
}

/** Compute cosine similarity only when both normalized vectors share model and dimension. */
export function compatibleCosine(
  left: NormalizedEmbedding,
  right: NormalizedEmbedding,
): number | null {
  if (left.model !== right.model || left.vector.length !== right.vector.length) return null;
  if (!left.vector.length) return null;
  const score = cosineSimilarity(left.vector, right.vector);
  return Number.isFinite(score) ? Math.max(-1, Math.min(1, score)) : null;
}

/** Compute an L2-normalized centroid when all inputs share the same model and dimension. */
export function centroidEmbedding(
  embeddings: readonly NormalizedEmbedding[],
): NormalizedEmbedding | undefined {
  if (!embeddings.length) return undefined;
  const first = embeddings[0]!;
  const dim = first.vector.length;
  if (!dim) return undefined;
  const acc = new Array<number>(dim).fill(0);
  for (const item of embeddings) {
    if (item.model !== first.model || item.vector.length !== dim) return undefined;
    for (let i = 0; i < dim; i += 1) acc[i] = acc[i]! + item.vector[i]!;
  }
  const vector = normalizeVector(acc);
  return vector ? { model: first.model, vector } : undefined;
}
