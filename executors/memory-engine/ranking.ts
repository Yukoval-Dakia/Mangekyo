import { rrfFuse } from '@mangekyo/kernel';
import type { ConclusionTier, RetrievalChannel } from './types.ts';

export { cosineSimilarity } from '@mangekyo/kernel';

export type Tier = 'hot' | 'warm' | 'cold';
export type RankingCandidate = {
  readonly id: string;
  readonly summary: string;
  readonly concepts: readonly string[];
  readonly cluster?: string;
  readonly memoryType?: string;
  readonly tier: Tier;
  readonly occurredAt: number;
  readonly lastUsedAt?: number | null;
  readonly importanceFloor: number;
  readonly pedagogicalValue: number;
  readonly hits: number;
  readonly misses: number;
  readonly missStreak: number;
  readonly conclusionTier?: ConclusionTier;
  readonly stale?: boolean;
  readonly pprScore?: number;
  readonly lexical?: number;
  readonly semantic?: number;
};

export function ngrams(text: string) {
  const grams = new Set<string>();
  for (const word of text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const points = [...word];
    if (points.length === 1) grams.add(word);
    for (let index = 1; index < points.length; index++) grams.add(points[index - 1]! + points[index]!);
  }
  return grams;
}

export function dice(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  if (!left.size || !right.size) return 0;
  return 2 * [...left].filter(gram => right.has(gram)).length / (left.size + right.size);
}

export const lexicalNgramDice = (left: string, right: string) => dice(ngrams(left), ngrams(right));

// Only the relevance weights are fitted. Eligibility and diversity stay explicit policy.
export const reranker = {
  version: 'memory-engine@2',
  // node evals/fit-memory-reranker.mjs
  weights: {
    support: 0.265158, freshness: 0.018302, tier: 0.065687,
    lexical: 0.085595, semantic: 0.158379, utility: 0.060686,
    confidence: 0.118711, pedagogy: 0.110375, graph: 0.117107,
  },
  confidence: {
    explicit: 1, deductive: 0.75, contradiction: 0.5, inductive: 0.25,
  } satisfies Record<ConclusionTier, number>,
  tier: { hot: 1, warm: 0.5, cold: 0 } satisfies Record<Tier, number>,
  focus: { cap: 4, concept: 0.35, cluster: 0.35 },
  broad: { cap: 2, concept: 0.9, cluster: 0.85 },
  relevanceShare: 0.9, anchorBoost: 1.3,
  semanticFloor: 0.65, coldMargin: 0.03, lexicalFloor: 0.07, tokenMatch: 0.35, overlap: 0.2,
  graphPrior: { floor: 0.35, pedagogy: 0.72 }, examBonus: 0.15,
} as const;
type Features = Readonly<Record<keyof typeof reranker.weights, number>>;
const featureKeys = Object.keys(reranker.weights) as (keyof Features)[];
const unit = (value: number) => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
const day = 86_400_000;
const channels = ['R1', 'R2', 'R3', 'R4'] as const;

export function utilizationPrior(hits: number, misses: number, missStreak: number) {
  // Beta(1,1) posterior mean with continuous attenuation for consecutive misses.
  return (hits + 1) / (hits + misses + 2) / Math.sqrt(1 + missStreak);
}

export const MIN_SEMANTIC_SIMILARITY = reranker.semanticFloor;

export function coldPoolPunctureThreshold(topActiveCosines: readonly number[]): number {
  const sorted = [...topActiveCosines].filter(Number.isFinite).sort((a, b) => b - a);
  const cosTop3 = sorted[2] ?? sorted.at(-1) ?? 0;
  return Math.max(MIN_SEMANTIC_SIMILARITY, cosTop3 - reranker.coldMargin);
}

export function halfLifeDays(memoryType?: string): number {
  switch (memoryType) {
    case 'companion.mistakeCrystal':
    case 'mistakeCrystal':
    case 'misconception':
      return 45;
    case 'learner.playbook':
      return 60;
    case 'content.asset':
    case 'content.knowledgeName':
    case 'knowledgeName':
    case 'activity.workspaceEntry':
      return 60;
    case 'learner.studyMark':
    case 'studyMark':
      return 21;
    case 'activity.workbookAttempt':
    case 'workbookAttempt':
      return 10;
    default:
      return 14;
  }
}

export function rankRetrieval<Candidate extends RankingCandidate>(
  lanes: Readonly<Record<RetrievalChannel, readonly Candidate[]>>,
  anchored: boolean,
  now: number,
  limit = 6,
  options?: { readonly singleConceptFocus?: boolean; readonly weights?: Features },
) {
  const weights = options?.weights ?? reranker.weights;
  const laneWeights = { R1: anchored ? reranker.anchorBoost : 1, R2: 1, R3: 1, R4: 1 };
  const joined = new Map<string, { candidate: Candidate; rrf: number; hits: { channel: RetrievalChannel; contribution: number }[] }>();
  for (const channel of channels) {
    const unique = new Map<string, Candidate>();
    for (const candidate of lanes[channel]) {
      if (!unique.has(candidate.id)) unique.set(candidate.id, candidate);
    }
    for (const [id, score] of rrfFuse([[...unique.keys()]])) {
      const candidate = unique.get(id)!;
      const entry = joined.get(id) ?? { candidate, rrf: 0, hits: [] };
      const contribution = laneWeights[channel] * score;
      entry.rrf += contribution;
      entry.hits.push({ channel, contribution });
      joined.set(candidate.id, entry);
    }
  }
  const fused = [...joined.values()].sort((left, right) => right.rrf - left.rrf || left.candidate.id.localeCompare(right.candidate.id)).slice(0, 40);
  const bestRank = rrfFuse([['first']]).get('first')!;
  const maximum = Object.values(laneWeights).reduce((sum, weight) => sum + weight * bestRank, 0);
  const available = fused.map(({ candidate, rrf, hits }) => {
    const last = Math.max(candidate.occurredAt, candidate.lastUsedAt ?? candidate.occurredAt);
    const ageDays = Math.max(0, now - last) / day;
    const features: Features = {
      support: unit(rrf / maximum),
      lexical: unit(candidate.lexical ?? 0),
      semantic: unit(candidate.semantic ?? 0),
      freshness: unit(Math.max(candidate.importanceFloor, 2 ** (-ageDays / halfLifeDays(candidate.memoryType)))),
      confidence: candidate.stale ? 0 : reranker.confidence[candidate.conclusionTier ?? 'inductive'],
      utility: unit(utilizationPrior(candidate.hits, candidate.misses, candidate.missStreak)),
      tier: reranker.tier[candidate.tier],
      pedagogy: unit(candidate.pedagogicalValue),
      graph: unit(candidate.pprScore ?? 0),
    };
    const score = featureKeys.reduce((sum, key) => sum + weights[key] * features[key], 0);
    return {
      candidate, rrf, score, features, grams: ngrams(candidate.summary),
      channels: hits.sort((left, right) => right.contribution - left.contribution).map(hit => hit.channel),
    };
  });

  const diversity = options?.singleConceptFocus ? reranker.focus : reranker.broad;
  const picked: typeof available = [];
  const counts = new Map<string, number>();

  while (picked.length < limit && available.length) {
    let index = -1, best = -Infinity;
    for (const [at, entry] of available.entries()) {
      if (entry.candidate.concepts.some(id => (counts.get(id) ?? 0) >= diversity.cap)) continue;
      const similarity = Math.max(0, ...picked.map(previous => Math.max(
        entry.candidate.concepts.some(id => previous.candidate.concepts.includes(id)) ? diversity.concept : 0,
        entry.candidate.cluster && entry.candidate.cluster === previous.candidate.cluster ? diversity.cluster : 0,
        dice(entry.grams, previous.grams),
      )));
      const mmr = reranker.relevanceShare * entry.score - (1 - reranker.relevanceShare) * similarity;
      if (mmr > best) {
        best = mmr;
        index = at;
      }
    }
    if (index < 0) break;
    const [selected] = available.splice(index, 1);
    for (const id of new Set(selected!.candidate.concepts)) counts.set(id, (counts.get(id) ?? 0) + 1);
    picked.push(selected!);
  }
  return picked.map(({ grams: _grams, ...entry }) => entry);
}
