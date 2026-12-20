import { isRecord, listLiveFactRows, queryLinkEmbeddingCandidates } from '@mangekyo/kernel';
import { normalizeVector } from './embedding-client.ts';
import { cosineSimilarity, MIN_SEMANTIC_SIMILARITY } from './ranking.ts';
import { asReadTx, type ConclusionTier, type RetrievalTransaction } from './types.ts';

// Canonical keys supplied by a structured judge. Text and cosine alone cannot establish equivalence.
export type Proposition = Readonly<{
  subject: string; predicate: string; scope: string; condition: string; polarity: 'affirm' | 'deny';
}>;
type Pair = { incoming: Proposition; existing: Proposition };
type Judge = (text: string, candidate: LinkCandidateRow) => Pair | undefined;

export type LinkCandidateRow = {
  readonly id: string;
  readonly rev: number;
  readonly type: string;
  readonly text: string;
  readonly similarity: number;
  readonly conclusionTier?: ConclusionTier;
  readonly sourceIds?: readonly string[];
};

type LinkedTarget = { readonly targetId: string; readonly targetRev: number; readonly similarity: number };
export type LinkBeforeCreateDecision =
  | (LinkedTarget & {
      readonly decision: 'merge';
      readonly reinforcementDelta: 1;
      readonly mergedSourceIds: readonly string[];
    })
  | (LinkedTarget & {
      readonly decision: 'supersede_win';
      readonly winner: 'incoming';
      readonly targetState: 'disputed';
      readonly conclusionTier: 'explicit';
    })
  | (LinkedTarget & {
      readonly decision: 'dispute';
      readonly cognitiveState: 'disputed';
      readonly conclusionTier: 'contradiction';
    })
  | {
      readonly decision: 'create';
      readonly similarity: number;
      readonly conclusionTier: ConclusionTier;
    };

function relation(pair: Pair) {
  const { incoming, existing } = pair;
  if (!incoming || !existing) return;
  for (const key of ['subject', 'predicate', 'condition', 'scope'] as const) {
    const value = incoming[key];
    if (typeof value !== 'string' || !value.trim() || value === 'unknown' || value !== existing[key]) return;
  }
  if (![incoming, existing].every(item => item.polarity === 'affirm' || item.polarity === 'deny')) return;
  return incoming.polarity === existing.polarity ? 'equivalent' : 'opposite';
}

export function classifyLinkCandidate(input: {
  readonly incomingText: string;
  readonly incomingTier: ConclusionTier;
  readonly incomingSourceIds?: readonly string[];
  readonly candidates: readonly LinkCandidateRow[];
  readonly explicitPolarityOpposite?: boolean;
  readonly judge?: Judge;
}): LinkBeforeCreateDecision {
  const sorted = input.candidates.filter(c => Number.isFinite(c.similarity) && c.similarity > 0)
    .map(c => c.similarity > 1 ? { ...c, similarity: 1 } : c)
    .sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));
  const links = sorted.flatMap(row => {
    if (row.similarity < MIN_SEMANTIC_SIMILARITY || !input.incomingText.trim() || !row.text.trim()) return [];
    const pair = input.judge?.(input.incomingText, row);
    // The legacy opposite bit is not bound to a target when several candidates are present.
    const opposite = input.explicitPolarityOpposite === true;
    const verdict = pair ? relation(pair) : !input.judge && opposite && input.candidates.length === 1
      ? 'opposite' : undefined;
    if (!verdict || (opposite && verdict !== 'opposite')) return [];
    return [{ row, verdict }];
  });
  const hasEquivalent = links.some(link => link.verdict === 'equivalent');
  const hasOpposite = links.some(link => link.verdict === 'opposite');
  if (hasEquivalent && hasOpposite) {
    const conflict = links.find(link => link.verdict === 'opposite')!;
    return {
      decision: 'dispute',
      targetId: conflict.row.id,
      targetRev: conflict.row.rev,
      similarity: conflict.row.similarity,
      cognitiveState: 'disputed',
      conclusionTier: 'contradiction',
    };
  }
  const selected = links[0];
  if (!selected) return {
    decision: 'create', similarity: sorted[0]?.similarity ?? 0, conclusionTier: input.incomingTier,
  };
  if (selected.verdict === 'equivalent' && links.length > 1 && links[1]!.row.similarity === selected.row.similarity) {
    return { decision: 'create', similarity: selected.row.similarity, conclusionTier: input.incomingTier };
  }
  const best = selected.row;
  if (selected.verdict === 'equivalent') {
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

// A directive must be the full, verbatim general preference. Never compare a truncated index excerpt.
function exactStatement(value: unknown, type: string, preference: boolean) {
  if (!isRecord(value)) return;
  const steps = value.strategy_steps;
  if (type === 'learner.playbook' && Array.isArray(steps) && steps.length === 1 &&
      !value.scope && !value.polarity && !value.condition &&
      value.withdrawn !== true && value.status !== 'retired' && value.status !== 'disputed') return steps[0];
  if (preference && type === 'companion.claim' && value.category === 'preference' &&
      value.authority === 'directive' && value.action !== 'forget' && value.sticky !== true &&
      isRecord(value.scope) && value.scope.kind === 'general' &&
      !value.valid_until && !value.refusal && value.signals === undefined) return value.text;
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
    readonly judge?: Judge;
    readonly generalPreference?: boolean;
  },
): Promise<LinkBeforeCreateDecision> {
  if (!input.embedding?.vector.length || !input.factTypes.length) {
    return { decision: 'create', similarity: 0, conclusionTier: input.incomingTier };
  }

  const candidates = await readLinkCandidates(tx, input.factTypes, input.embedding, input.incomingSourceIds);
  const statements = input.judge || input.explicitPolarityOpposite ? [] : await listLiveFactRows(asReadTx(tx), {
    types: ['learner.playbook', 'companion.claim'], purpose: 'teaching', ids: candidates.map(row => row.id),
  });
  const judge: Judge = (text, row) => {
    const current = statements.find(s => s.id === row.id && s.currentRev === row.rev && s.type === row.type);
    if (!current || exactStatement(current.data, row.type, !!input.generalPreference) !== text) return;
    const verbatim: Proposition = {
      subject: tx.learner, scope: row.type, predicate: text, condition: 'unconditional', polarity: 'affirm',
    };
    return { incoming: verbatim, existing: verbatim };
  };
  return classifyLinkCandidate({
    incomingText: input.text,
    ...(input.judge ? { judge: input.judge } : input.explicitPolarityOpposite ? {} : { judge }),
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
  incomingSources: readonly string[] = [],
): Promise<readonly LinkCandidateRow[]> {
  const vector = normalizeVector(embedding.vector);
  if (!vector || !factTypes.length) return [];
  const { rows, hnswUsed } = await queryLinkEmbeddingCandidates(asReadTx(tx), {
    factTypes,
    model: embedding.model,
    vector,
    incomingSources,
    limit: 5,
    fallbackLimit: 64,
  });
  const candidates: LinkCandidateRow[] = rows.map(r => ({
    id: r.id,
    rev: r.rev,
    type: r.type,
    text: r.text,
    similarity: hnswUsed ? Number(r.similarity)
      : Math.min(1, Math.max(0, cosineSimilarity(embedding.vector, r.vec ?? []))),
    ...(r.conclusionTier ? { conclusionTier: r.conclusionTier } : {}),
    ...(r.sourceIds ? { sourceIds: r.sourceIds } : {}),
  }));
  return hnswUsed ? candidates : candidates.sort((a, b) => b.similarity - a.similarity).slice(0, 5);
}
