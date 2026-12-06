import type { ConclusionTier, RetrievalChannel } from './types.ts';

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
  readonly estimatedTokens?: number;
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

export function cosineSimilarity(left: readonly number[], right: readonly number[]) {
  if (!left.length || left.length !== right.length) return 0;
  let dot = 0, normLeft = 0, normRight = 0;
  for (const [index, value] of left.entries()) {
    const other = right[index]!;
    dot += value * other;
    normLeft += value * value;
    normRight += other * other;
  }
  const score = dot / (Math.sqrt(normLeft) * Math.sqrt(normRight));
  return Number.isFinite(score) ? Math.max(-1, Math.min(1, score)) : 0;
}

export function utilizationPrior(hits: number, misses: number, missStreak: number) {
  return ((hits + 1) / (hits + misses + 2)) * (missStreak >= 5 ? 0.5 : 1);
}

/** Cold-pool relative marginal puncture threshold: max(0.65, cos_top3 - 0.03). */
export function coldPoolPunctureThreshold(topActiveCosines: readonly number[]): number {
  const sorted = [...topActiveCosines].filter(Number.isFinite).sort((a, b) => b - a);
  const cosTop3 = sorted[2] ?? sorted.at(-1);
  return cosTop3 === undefined ? 0.65 : Math.max(0.65, cosTop3 - 0.03);
}

export function estimateSummaryTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let score = 0;
  for (const ch of trimmed) score += ch.charCodeAt(0) > 0x7f ? 1.5 : 0.35;
  return Math.max(1, Math.ceil(score));
}

const day = 86_400_000;
const RRF_K = 12;
const tierBoost: Readonly<Record<Tier, number>> = { hot: 1, warm: 0.55, cold: 0.1 };
const conclusionTierBonus: Readonly<Record<ConclusionTier, number>> = {
  explicit: 0.04,
  deductive: 0.025,
  contradiction: 0.015,
  inductive: 0,
};
const channels = ['R1', 'R2', 'R3', 'R4'] as const;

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

type SoftQuotaBucket = 'pitfall' | 'playbook' | 'concept';
function quotaBucketFor(memoryType?: string): SoftQuotaBucket {
  if (memoryType === 'learner.playbook') return 'playbook';
  if (memoryType === 'companion.mistakeCrystal' || memoryType === 'misconception' || memoryType === 'companion.memoryAssertion') return 'pitfall';
  return 'concept';
}

export function rankRetrieval<Candidate extends RankingCandidate>(
  lanes: Readonly<Record<RetrievalChannel, readonly Candidate[]>>,
  anchored: boolean,
  now: number,
  limit = 6,
  options?: {
    readonly singleConceptFocus?: boolean;
    readonly tokenBudget?: number;
    readonly enforceSoftQuotas?: boolean;
  },
) {
  const weights = anchored ? { R1: 1.3, R2: 1, R3: 1.1, R4: 0.9 } : { R1: 1, R2: 1.3, R3: 1.25, R4: 0.9 };
  const joined = new Map<string, { candidate: Candidate; rrf: number; hits: { channel: RetrievalChannel; contribution: number }[] }>();
  for (const channel of channels) {
    const seen = new Set<string>();
    for (const [index, candidate] of lanes[channel].entries()) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      const entry = joined.get(candidate.id) ?? { candidate, rrf: 0, hits: [] };
      const contribution = weights[channel] / (RRF_K + index);
      entry.rrf += contribution;
      entry.hits.push({ channel, contribution });
      joined.set(candidate.id, entry);
    }
  }
  const fused = [...joined.values()].sort((left, right) => right.rrf - left.rrf || left.candidate.id.localeCompare(right.candidate.id)).slice(0, 40);
  const maximum = Object.values(weights).reduce((sum, weight) => sum + weight / RRF_K, 0);
  const available = fused.map(({ candidate, rrf, hits }) => {
    const baseDecay = 2 ** (-Math.max(0, now - candidate.occurredAt) / (halfLifeDays(candidate.memoryType) * day));
    const actr = candidate.lastUsedAt != null && Number.isFinite(candidate.lastUsedAt)
      ? Math.min(1, ((1 + Math.max(0, now - candidate.lastUsedAt) / day) ** -0.5) * (0.5 + 0.25 * Math.log1p(Math.max(0, candidate.hits))))
      : 0;
    const recency = Math.max(candidate.importanceFloor, 1 - (1 - baseDecay) * (1 - 0.65 * actr));
    const tierBonus = candidate.conclusionTier ? conclusionTierBonus[candidate.conclusionTier] : 0;
    const pprBoost = candidate.pprScore ? Math.min(0.06, candidate.pprScore * 0.15) : 0;
    const stalePenalty = candidate.stale ? 0.18 : 0;
    const score = 0.45 * rrf / maximum + 0.20 * candidate.pedagogicalValue + 0.15 * recency +
      0.10 * utilizationPrior(candidate.hits, candidate.misses, candidate.missStreak) +
      0.10 * tierBoost[candidate.tier] + tierBonus + pprBoost - stalePenalty;
    const tokens = candidate.estimatedTokens ?? estimateSummaryTokens(candidate.summary);
    return {
      candidate, rrf, score, tokens, grams: ngrams(candidate.summary),
      channels: hits.sort((left, right) => right.contribution - left.contribution).map(hit => hit.channel),
    };
  });

  const singleFocus = options?.singleConceptFocus === true;
  const conceptCap = singleFocus ? 4 : 2;
  const sameConceptPenalty = singleFocus ? 0.35 : 0.9;
  const sameClusterPenalty = singleFocus ? 0.35 : 0.85;
  const maxItems = options?.tokenBudget ? Math.max(limit, 12) : Math.min(6, limit);
  const tokenBudget = options?.tokenBudget;
  const enforceQuotas = options?.enforceSoftQuotas === true;
  const quotaCounts: Record<SoftQuotaBucket, number> = { pitfall: 0, playbook: 0, concept: 0 };

  const picked: typeof available = [];
  const counts = new Map<string, number>();
  let usedTokens = 0;

  while (picked.length < maxItems && available.length) {
    let index = -1, best = -Infinity;
    for (const [at, entry] of available.entries()) {
      if (entry.candidate.concepts.some(id => (counts.get(id) ?? 0) >= conceptCap)) continue;
      if (enforceQuotas && quotaCounts[quotaBucketFor(entry.candidate.memoryType)] >= 2) continue;
      if (tokenBudget !== undefined && picked.length > 0 && usedTokens + entry.tokens > tokenBudget) continue;
      const similarity = Math.max(0, ...picked.map(previous => Math.max(
        entry.candidate.concepts.some(id => previous.candidate.concepts.includes(id)) ? sameConceptPenalty : 0,
        entry.candidate.cluster && entry.candidate.cluster === previous.candidate.cluster ? sameClusterPenalty : 0,
        dice(entry.grams, previous.grams),
      )));
      const mmr = 0.72 * entry.score - 0.28 * similarity;
      if (mmr > best) {
        best = mmr;
        index = at;
      }
    }
    if (index < 0) break;
    const [selected] = available.splice(index, 1);
    for (const id of new Set(selected!.candidate.concepts)) counts.set(id, (counts.get(id) ?? 0) + 1);
    if (enforceQuotas) quotaCounts[quotaBucketFor(selected!.candidate.memoryType)] += 1;
    usedTokens += selected!.tokens;
    picked.push(selected!);
  }
  return picked.map(({ grams: _grams, ...entry }) => entry);
}
