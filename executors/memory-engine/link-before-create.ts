import { cosineSimilarity } from './ranking.ts';
import type { ConclusionTier, RetrievalTransaction } from './types.ts';

export const LINK_MERGE_COSINE = 0.88;
export const LINK_DISPUTE_COSINE = 0.82;

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const NEGATION_PATTERN = /(不要|别再|不再|不擅长|不想|拒绝|禁止|并非|不是|从不|切忌|反感|\bnot\b|\bnever\b|\bstop\b|\bdon't\b)/iu;

export type LinkCandidateRow = {
  readonly id: string;
  readonly rev: number;
  readonly type: string;
  readonly text: string;
  readonly similarity: number;
  readonly conclusionTier?: ConclusionTier;
  readonly sourceIds?: readonly string[];
};

export type LinkBeforeCreateDecision =
  | {
      readonly decision: 'merge';
      readonly targetId: string;
      readonly targetRev: number;
      readonly similarity: number;
      readonly reinforcementDelta: 1;
      readonly mergedSourceIds: readonly string[];
    }
  | {
      readonly decision: 'supersede_win';
      readonly targetId: string;
      readonly targetRev: number;
      readonly similarity: number;
      readonly winner: 'incoming';
      readonly targetState: 'disputed';
      readonly conclusionTier: 'explicit';
    }
  | {
      readonly decision: 'dispute';
      readonly targetId: string;
      readonly targetRev: number;
      readonly similarity: number;
      readonly cognitiveState: 'disputed';
      readonly conclusionTier: 'contradiction';
    }
  | {
      readonly decision: 'create';
      readonly similarity: number;
      readonly conclusionTier: ConclusionTier;
    };

export function hasOppositePolarity(incomingText: string, existingText: string): boolean {
  return NEGATION_PATTERN.test(incomingText) !== NEGATION_PATTERN.test(existingText);
}

/**
 * Pure Link-Before-Create classifier:
 * - cos >= 0.88 & same polarity -> MERGE into existing fact (append source_ids, +1 reinforcement)
 * - cos >= 0.82 & opposite polarity -> if explicit learner declaration, learner immediately wins
 *   (`supersede_win`); otherwise mark `disputed` / `conclusion_tier = 'contradiction'`
 * - else -> CREATE new fact
 */
export function classifyLinkCandidate(input: {
  readonly incomingText: string;
  readonly incomingTier: ConclusionTier;
  readonly incomingSourceIds?: readonly string[];
  readonly candidates: readonly LinkCandidateRow[];
  readonly explicitPolarityOpposite?: boolean;
}): LinkBeforeCreateDecision {
  const sorted = [...input.candidates].sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));
  const best = sorted[0];
  if (!best) {
    return { decision: 'create', similarity: 0, conclusionTier: input.incomingTier };
  }
  const opposite = input.explicitPolarityOpposite ?? hasOppositePolarity(input.incomingText, best.text);
  if (!opposite && best.similarity >= LINK_MERGE_COSINE) {
    const mergedSourceIds = [...new Set([...(best.sourceIds ?? []), ...(input.incomingSourceIds ?? [])])];
    return {
      decision: 'merge',
      targetId: best.id,
      targetRev: best.rev,
      similarity: best.similarity,
      reinforcementDelta: 1,
      mergedSourceIds,
    };
  }
  if (opposite && best.similarity >= LINK_DISPUTE_COSINE) {
    if (input.incomingTier === 'explicit') {
      return {
        decision: 'supersede_win',
        targetId: best.id,
        targetRev: best.rev,
        similarity: best.similarity,
        winner: 'incoming',
        targetState: 'disputed',
        conclusionTier: 'explicit',
      };
    }
    return {
      decision: 'dispute',
      targetId: best.id,
      targetRev: best.rev,
      similarity: best.similarity,
      cognitiveState: 'disputed',
      conclusionTier: 'contradiction',
    };
  }
  return { decision: 'create', similarity: best.similarity, conclusionTier: input.incomingTier };
}

/**
 * Executes pgvector halfvec(512) top-5 same-learner, same-domain lookup before creating a new
 * long-term memory (`companion.claim`, `companion.memoryAssertion`, `learner.preference`).
 * Falls back cleanly to JS cosine when pgvector is absent or embedding dim != 512.
 */
export async function evaluateLinkBeforeCreate(
  tx: RetrievalTransaction,
  input: {
    readonly text: string;
    readonly factTypes: readonly string[];
    readonly incomingTier: ConclusionTier;
    readonly incomingSourceIds?: readonly string[];
    readonly embedding?: { readonly model: string; readonly vector: readonly number[] };
    readonly explicitPolarityOpposite?: boolean;
  },
): Promise<LinkBeforeCreateDecision> {
  if (!input.embedding?.vector.length || !input.factTypes.length) {
    return { decision: 'create', similarity: 0, conclusionTier: input.incomingTier };
  }

  const candidates = await readLinkCandidates(tx, input.factTypes, input.embedding);
  return classifyLinkCandidate({
    incomingText: input.text,
    incomingTier: input.incomingTier,
    ...(input.incomingSourceIds ? { incomingSourceIds: input.incomingSourceIds } : {}),
    candidates,
    ...(input.explicitPolarityOpposite !== undefined ? { explicitPolarityOpposite: input.explicitPolarityOpposite } : {}),
  });
}

/** Read candidate similarities using the same C4 index for domain-specific link policy. */
export async function readLinkCandidates(
  tx: RetrievalTransaction,
  factTypes: readonly string[],
  embedding: { readonly model: string; readonly vector: readonly number[] },
): Promise<readonly LinkCandidateRow[]> {
  const { rows: extRows } = await tx.query<{ nspname: string | null; has_iter: boolean }>(
    `SELECT
       (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector' LIMIT 1) AS nspname,
       EXISTS (SELECT 1 FROM pg_settings WHERE name='hnsw.iterative_scan') AS has_iter`,
  ).catch(() => ({ rows: [] as { nspname: string | null; has_iter: boolean }[] }));
  const ext = extRows[0]?.nspname;
  const hasIter = Boolean(extRows[0]?.has_iter);
  const teachingGuard = `i.fact_type=ANY($2::text[]) AND i.cognitive_state<>'resolved' AND i.invalid_at IS NULL
    AND f.retracted_rev IS NULL
    AND f.purpose && ARRAY['teaching','all']::text[]
    AND r.purpose && ARRAY['teaching','all']::text[]
    AND r.kind='value'
    AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)`;

  let candidates: LinkCandidateRow[] = [];
  if (ext && IDENT_RE.test(ext) && embedding.vector.length === 512) {
    if (hasIter) {
      await tx.query('SET LOCAL hnsw.iterative_scan = relaxed_order').catch(() => {});
    }
    const vecLit = `[${embedding.vector.map(v => (Number.isFinite(v) ? v : 0)).join(',')}]`;
    const { rows } = await tx.query<{
      id: string; rev: number; type: string; text: string; similarity: number;
      conclusion_tier: ConclusionTier | null; source_ids: string[] | null;
    }>(
      `SELECT i.fact_id AS id, i.rev, i.fact_type AS type,
              COALESCE(NULLIF(btrim(i.embed_text), ''), i.alias_text) AS text,
              GREATEST(0::real, (1 - (e.vec_half OPERATOR(${ext}.<=>) $4::${ext}.halfvec(512)))::real) AS similarity,
              i.conclusion_tier, i.source_ids
       FROM retrieval_embeddings e
       JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=(e.learner_id,e.fact_id,e.rev)
       JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE e.learner_id=$1 AND e.model=$3 AND e.vec_half IS NOT NULL AND ${teachingGuard}
       ORDER BY e.vec_half OPERATOR(${ext}.<=>) $4::${ext}.halfvec(512) ASC
       LIMIT 5`,
      [tx.learner, [...factTypes], embedding.model, vecLit],
    );
    candidates = rows.map(r => ({
      id: r.id, rev: r.rev, type: r.type, text: r.text, similarity: Number(r.similarity),
      ...(r.conclusion_tier ? { conclusionTier: r.conclusion_tier } : {}),
      ...(r.source_ids ? { sourceIds: r.source_ids } : {}),
    }));
  } else {
    const { rows } = await tx.query<{
      id: string; rev: number; type: string; text: string; vec: number[];
      conclusion_tier: ConclusionTier | null; source_ids: string[] | null;
    }>(
      `SELECT i.fact_id AS id, i.rev, i.fact_type AS type,
              COALESCE(NULLIF(btrim(i.embed_text), ''), i.alias_text) AS text,
              e.vec, i.conclusion_tier, i.source_ids
       FROM retrieval_embeddings e
       JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=(e.learner_id,e.fact_id,e.rev)
       JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE e.learner_id=$1 AND e.model=$3 AND ${teachingGuard}
       ORDER BY i.occurred_at DESC
       LIMIT 64`,
      [tx.learner, [...factTypes], embedding.model],
    );
    candidates = rows
      .map(r => ({
        id: r.id, rev: r.rev, type: r.type, text: r.text,
        similarity: Math.max(0, cosineSimilarity(embedding.vector, r.vec)),
        ...(r.conclusion_tier ? { conclusionTier: r.conclusion_tier } : {}),
        ...(r.source_ids ? { sourceIds: r.source_ids } : {}),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 5);
  }

  return candidates;
}
