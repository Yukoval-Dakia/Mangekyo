import { queryLinkEmbeddingCandidates } from '@mangekyo/kernel';
import { cosineSimilarity } from './ranking.ts';
import { asReadTx, type ConclusionTier, type RetrievalTransaction } from './types.ts';

export const LINK_MERGE_COSINE = 0.88;
export const LINK_DISPUTE_COSINE = 0.82;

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
  const { rows, hnswUsed } = await queryLinkEmbeddingCandidates(asReadTx(tx), {
    factTypes,
    model: embedding.model,
    vector: embedding.vector,
    limit: 5,
    fallbackLimit: 64,
  });
  const candidates: LinkCandidateRow[] = rows.map(r => ({
    id: r.id,
    rev: r.rev,
    type: r.type,
    text: r.text,
    similarity: hnswUsed ? Number(r.similarity) : Math.max(0, cosineSimilarity(embedding.vector, r.vec ?? [])),
    ...(r.conclusionTier ? { conclusionTier: r.conclusionTier } : {}),
    ...(r.sourceIds ? { sourceIds: r.sourceIds } : {}),
  }));
  return hnswUsed ? candidates : candidates.sort((a, b) => b.similarity - a.similarity).slice(0, 5);
}
