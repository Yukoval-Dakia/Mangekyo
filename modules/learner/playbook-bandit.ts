import type { FactId, Revision } from '@mangekyo/kernel';
import type {
  PlaybookEffectivenessEntryInput,
  PlaybookEffectivenessItem,
  PlaybookEffectivenessReport,
} from './playbook-effectiveness.ts';

export type PlaybookBanditStatus =
  | 'care_paused'
  | 'insufficient_sample'
  | 'explore_with_guard'
  | 'exploit_verified';

export type PlaybookBanditArm = {
  readonly playbookId: FactId;
  readonly version: Revision;
  readonly strategyId: string;
  readonly title: string;
  readonly bucket: PlaybookEffectivenessItem['bucket'];
  readonly independentSamples: number;
  readonly excludedAssistedCount: number;
  readonly posteriorMean: number;
  readonly credibleInterval: readonly [number, number];
  readonly ucbScore: number;
  readonly eligibleForExploration: boolean;
  readonly rationale: string;
};

export type PlaybookBanditPolicy = {
  readonly status: PlaybookBanditStatus;
  readonly policyMethod: 'hierarchical-beta-ucb@1';
  readonly memoryLayerBoundary: 'read_only_proposal';
  readonly promotesVerifiedPlaybook: false;
  readonly totalIndependentSamples: number;
  readonly totalExcludedAssistedCount: number;
  readonly priorOnlyThreshold: number;
  readonly recommendedArm: PlaybookBanditArm | null;
  readonly arms: readonly PlaybookBanditArm[];
  readonly headline: string;
  readonly guardNote: string;
};

const PRIOR_ALPHA = 2.0;
const PRIOR_BETA = 2.0;
const PRIOR_ONLY_THRESHOLD = 10;
const UCB_Z = 1.28;
const CI90_Z = 1.645;
const ORDER_DISCOUNT_GAMMA = 0.92;
const TIME_DECAY_HALF_LIFE_DAYS = 45;
const MS_PER_DAY = 86_400_000;
const EXPLORE_UCB_MARGIN = 0.05;

type WeightedSample = { readonly reward: number; readonly occurredAtMs: number | null };

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Hake / Marx-Cummings normalized change in [-1, 1] mapped to [0, 1] reward to remove ceiling bias. */
function hakeNormalizedReward(baseScore: number, postScore: number): number {
  const b = clamp01(baseScore);
  const p = clamp01(postScore);
  let gain = 0;
  if (p > b) gain = Math.min(1, (p - b) / Math.max(0.05, 1 - b));
  else if (p < b) gain = Math.max(-1, (p - b) / Math.max(0.05, b));
  return clamp01((gain + 1) / 2);
}

function extractIndependentRewards(
  entry: PlaybookEffectivenessEntryInput,
  item: PlaybookEffectivenessItem,
  distrusted: boolean,
): {
  readonly samples: readonly WeightedSample[];
  readonly excludedAssistedCount: number;
} {
  if (distrusted) return { samples: [], excludedAssistedCount: 0 };
  const samples: WeightedSample[] = [];
  let excludedAssistedCount = 0;

  if (entry.liftInput && Array.isArray(entry.liftInput.interventions)) {
    const asOfMs = Date.parse(entry.liftInput.asOf);
    const seenInterventions = new Set<string>();
    const seenSubmissions = new Set<string>();
    for (const pair of entry.liftInput.interventions) {
      const ivId = pair.intervention?.id;
      if (typeof ivId !== 'string' || !ivId || seenInterventions.has(ivId)) continue;
      seenInterventions.add(ivId);
      const base = pair.baseline;
      const post = pair.posttest;
      if (!post || !base) continue;
      const baseSubId = base.submission?.id;
      const postSubId = post.submission?.id;
      if (
        typeof baseSubId !== 'string' || !baseSubId ||
        typeof postSubId !== 'string' || !postSubId ||
        baseSubId === postSubId ||
        seenSubmissions.has(baseSubId) ||
        seenSubmissions.has(postSubId)
      ) continue;
      seenSubmissions.add(baseSubId);
      seenSubmissions.add(postSubId);
      if (post.independence !== 'independent' || base.independence !== 'independent') {
        excludedAssistedCount += 1;
        continue;
      }
      if (post.novelty !== 'isomorphic' && post.novelty !== 'transfer') continue;
      if (!base.item || !post.item || base.item === post.item) continue;
      if (pair.comparisonKey && (base.comparisonKey !== pair.comparisonKey || post.comparisonKey !== pair.comparisonKey)) continue;
      const deliveredMs = Date.parse(pair.deliveredAt);
      const baseMs = Date.parse(base.occurredAt);
      const postMs = Date.parse(post.occurredAt);
      if (!Number.isFinite(deliveredMs) || !Number.isFinite(baseMs) || !Number.isFinite(postMs)) continue;
      if (baseMs >= deliveredMs || postMs <= deliveredMs) continue;
      if (Number.isFinite(asOfMs) && deliveredMs > asOfMs) continue;
      if (typeof base.score !== 'number' || typeof post.score !== 'number') continue;
      if (!Number.isFinite(base.score) || !Number.isFinite(post.score)) continue;
      samples.push({ reward: hakeNormalizedReward(base.score, post.score), occurredAtMs: postMs });
    }
  } else if (
    item.lift.kind === 'value' &&
    item.lift.value.eligible > 0 &&
    item.posttestCompletedCount > 0 &&
    item.lift.value.verificationRefs.length > 0
  ) {
    // Fallback when only precomputed verified Lift summary is available (never uses quick-answer-only counts).
    const quickOnly = entry.usage.deliveredCount > 0 && (entry.usage.quickAnswerOnlyCount ?? 0) >= entry.usage.deliveredCount;
    if (!quickOnly) {
      const n = Math.min(item.lift.value.eligible, item.posttestCompletedCount);
      const meanReward = clamp01((Math.max(-1, Math.min(1, item.lift.value.pairedMean)) + 1) / 2);
      for (let i = 0; i < n; i++) samples.push({ reward: meanReward, occurredAtMs: null });
    }
  }

  return { samples, excludedAssistedCount };
}

export function buildCarePausedBanditPolicy(): PlaybookBanditPolicy {
  return {
    status: 'care_paused',
    policyMethod: 'hierarchical-beta-ucb@1',
    memoryLayerBoundary: 'read_only_proposal',
    promotesVerifiedPlaybook: false,
    totalIndependentSamples: 0,
    totalExcludedAssistedCount: 0,
    priorOnlyThreshold: PRIOR_ONLY_THRESHOLD,
    recommendedArm: null,
    arms: [],
    headline: '关怀熔断期间暂停教法 Bandit 探索与推荐。',
    guardNote: '仅在恢复常规学习且具备独立变式后测证据后才提供只读探索建议。',
  };
}

/**
 * Single-learner sample-efficient Hierarchical Beta-UCB contextual bandit proposal.
 * Strictly ignores assisted/hinted outcomes and quick-answer-only usage; never promotes
 * verified playbooks (formal promotion remains solely gated by intervention-lift@1).
 */
export function buildPlaybookBanditPolicy(
  entries: readonly PlaybookEffectivenessEntryInput[],
  report: Omit<PlaybookEffectivenessReport, 'banditPolicy'>,
  distrustedKeys: ReadonlySet<string> = new Set(),
): PlaybookBanditPolicy {
  const itemByKey = new Map<string, PlaybookEffectivenessItem>();
  for (const item of [...report.verifiedPlaybooks, ...report.demotedStrategies, ...report.inconclusive]) {
    itemByKey.set(`${item.playbookId}:${item.version}:${item.strategyId}`, item);
  }

  const rawRows: {
    readonly entry: PlaybookEffectivenessEntryInput;
    readonly item: PlaybookEffectivenessItem;
    readonly samples: readonly WeightedSample[];
    readonly excludedAssistedCount: number;
  }[] = [];

  let totalIndependentSamples = 0;
  let totalExcludedAssistedCount = 0;
  let refMs: number | null = null;

  for (const entry of entries) {
    const key = `${entry.playbookId}:${entry.version}:${entry.strategyId}`;
    const item = itemByKey.get(key);
    if (!item) continue;
    const { samples, excludedAssistedCount } = extractIndependentRewards(entry, item, distrustedKeys.has(key));
    totalIndependentSamples += samples.length;
    totalExcludedAssistedCount += excludedAssistedCount;
    for (const s of samples) {
      if (s.occurredAtMs !== null && (refMs === null || s.occurredAtMs > refMs)) refMs = s.occurredAtMs;
    }
    rawRows.push({ entry, item, samples, excludedAssistedCount });
  }

  // Non-stationary discounting: event-order exponential gamma=0.92 multiplied by 45-day half-life time decay.
  let globalWeightSum = 0;
  let globalWeightedRewardSum = 0;
  const discountedRows = rawRows.map(row => {
    const ordered = [...row.samples].sort((a, b) => (a.occurredAtMs ?? -Infinity) - (b.occurredAtMs ?? -Infinity));
    let effectiveN = 0;
    let effectiveSuccesses = 0;
    for (let k = 0; k < ordered.length; k++) {
      const sample = ordered[k]!;
      const orderWeight = ORDER_DISCOUNT_GAMMA ** (ordered.length - 1 - k);
      const timeWeight = refMs !== null && sample.occurredAtMs !== null
        ? 2 ** (-Math.max(0, refMs - sample.occurredAtMs) / (TIME_DECAY_HALF_LIFE_DAYS * MS_PER_DAY))
        : 1;
      const weight = orderWeight * timeWeight;
      effectiveN += weight;
      effectiveSuccesses += weight * sample.reward;
    }
    globalWeightSum += effectiveN;
    globalWeightedRewardSum += effectiveSuccesses;
    return { ...row, effectiveN, effectiveSuccesses };
  });

  // Empirical hierarchical global prior centered at learner's own independent baseline (shrunk to 0.5 when sparse).
  const priorStrength = PRIOR_ALPHA + PRIOR_BETA;
  const globalMean =
    totalIndependentSamples >= PRIOR_ONLY_THRESHOLD && globalWeightSum > 0
      ? (PRIOR_ALPHA + globalWeightedRewardSum) / (priorStrength + globalWeightSum)
      : 0.5;
  const pooledAlpha0 = Math.max(1.0, priorStrength * globalMean);
  const pooledBeta0 = Math.max(1.0, priorStrength * (1 - globalMean));

  const arms: PlaybookBanditArm[] = discountedRows.map(({ item, samples, effectiveN, effectiveSuccesses, excludedAssistedCount }) => {
    const n = samples.length;
    // When global sample < PRIOR_ONLY_THRESHOLD (N=10), shrink arm update gently toward safe global prior.
    const shrinkage = totalIndependentSamples < PRIOR_ONLY_THRESHOLD ? 0.5 : 1.0;
    const alpha = pooledAlpha0 + effectiveSuccesses * shrinkage;
    const beta = pooledBeta0 + Math.max(0, effectiveN - effectiveSuccesses) * shrinkage;
    const denom = alpha + beta;
    const mean = alpha / denom;
    const std = Math.sqrt((alpha * beta) / (denom * denom * (denom + 1)));
    const low = clamp01(mean - CI90_Z * std);
    const high = clamp01(mean + CI90_Z * std);
    const ucb = clamp01(mean + UCB_Z * std);
    const negativeLift = item.lift.kind === 'value' && item.lift.value.verdict === 'negative';
    const eligibleForExploration = !negativeLift && item.bucket !== 'demoted';
    const rationale = !eligibleForExploration
      ? '负向后测或已降级策略，已从安全探索臂中剔除'
      : n === 0
        ? '尚无独立变式后测样本，保持安全先验探索边界'
        : totalIndependentSamples < PRIOR_ONLY_THRESHOLD
          ? `已有 ${n} 条独立后测（总样本 < ${PRIOR_ONLY_THRESHOLD}，走安全先验收缩探索）`
          : `基于 ${n} 条独立后测，后验均值 ${Math.round(mean * 100)}%（90% 置信区间 ${Math.round(low * 100)}%–${Math.round(high * 100)}%）`;
    return {
      playbookId: item.playbookId,
      version: item.version,
      strategyId: item.strategyId,
      title: item.title,
      bucket: item.bucket,
      independentSamples: n,
      excludedAssistedCount,
      posteriorMean: round3(mean),
      credibleInterval: [round3(low), round3(high)] as const,
      ucbScore: round3(ucb),
      eligibleForExploration,
      rationale,
    };
  });

  if (totalIndependentSamples === 0 || arms.length === 0) {
    return {
      status: 'insufficient_sample',
      policyMethod: 'hierarchical-beta-ucb@1',
      memoryLayerBoundary: 'read_only_proposal',
      promotesVerifiedPlaybook: false,
      totalIndependentSamples: 0,
      totalExcludedAssistedCount,
      priorOnlyThreshold: PRIOR_ONLY_THRESHOLD,
      recommendedArm: null,
      arms,
      headline: '尚无独立变式后测样本，保持保守全局先验，不输出胜出教法。',
      guardNote:
        totalExcludedAssistedCount > 0
          ? `已自动剔除 ${totalExcludedAssistedCount} 条受助/非独立样本，防止掌握幻觉污染教法探索。`
          : '仅采信独立变式/迁移后测奖励；正式晋升仍由 intervention-lift@1 严格门禁把关。',
    };
  }

  const verifiedArms = arms
    .filter(arm => arm.bucket === 'verified' && arm.eligibleForExploration)
    .sort((a, b) => b.posteriorMean - a.posteriorMean || b.ucbScore - a.ucbScore || a.strategyId.localeCompare(b.strategyId));

  const explorativeArms = arms
    .filter(arm => arm.eligibleForExploration)
    .sort((a, b) => b.ucbScore - a.ucbScore || b.posteriorMean - a.posteriorMean || a.strategyId.localeCompare(b.strategyId));

  if (verifiedArms.length > 0) {
    const best = verifiedArms[0]!;
    const challenger = explorativeArms.find(
      arm => arm !== best && arm.ucbScore > best.posteriorMean + EXPLORE_UCB_MARGIN,
    );
    if (challenger) {
      return {
        status: 'explore_with_guard',
        policyMethod: 'hierarchical-beta-ucb@1',
        memoryLayerBoundary: 'read_only_proposal',
        promotesVerifiedPlaybook: false,
        totalIndependentSamples,
        totalExcludedAssistedCount,
        priorOnlyThreshold: PRIOR_ONLY_THRESHOLD,
        recommendedArm: challenger,
        arms: [challenger, ...arms.filter(a => a !== challenger)],
        headline: `已有实证教法「${best.title}」（后验 ${Math.round(best.posteriorMean * 100)}%），但候选教法「${challenger.title}」探索上界更高（UCB ${Math.round(challenger.ucbScore * 100)}%），建议受控试探。`,
        guardNote: '只读探索提案，不自动写入 verified playbook；正式晋升仍由 intervention-lift@1 严格门禁把关。',
      };
    }
    return {
      status: 'exploit_verified',
      policyMethod: 'hierarchical-beta-ucb@1',
      memoryLayerBoundary: 'read_only_proposal',
      promotesVerifiedPlaybook: false,
      totalIndependentSamples,
      totalExcludedAssistedCount,
      priorOnlyThreshold: PRIOR_ONLY_THRESHOLD,
      recommendedArm: best,
      arms: [...verifiedArms, ...arms.filter(a => !verifiedArms.includes(a))],
      headline: `优先沿用已实证教法「${best.title}」（后验均值 ${Math.round(best.posteriorMean * 100)}%，90% 区间 ${Math.round(best.credibleInterval[0] * 100)}%–${Math.round(best.credibleInterval[1] * 100)}%）。`,
      guardNote: '只读探索提案；受助作答不产生正奖励，正式晋升/退场仍由 intervention-lift@1 独立确认门禁把关。',
    };
  }

  const nextExplore = explorativeArms[0] ?? null;
  if (!nextExplore) {
    return {
      status: 'insufficient_sample',
      policyMethod: 'hierarchical-beta-ucb@1',
      memoryLayerBoundary: 'read_only_proposal',
      promotesVerifiedPlaybook: false,
      totalIndependentSamples,
      totalExcludedAssistedCount,
      priorOnlyThreshold: PRIOR_ONLY_THRESHOLD,
      recommendedArm: null,
      arms,
      headline: '当前无满足安全边界的可探索教法臂。',
      guardNote: '已剔除负向/降级策略；等待新教法或新独立后测样本。',
    };
  }

  return {
    status: 'explore_with_guard',
    policyMethod: 'hierarchical-beta-ucb@1',
    memoryLayerBoundary: 'read_only_proposal',
    promotesVerifiedPlaybook: false,
    totalIndependentSamples,
    totalExcludedAssistedCount,
    priorOnlyThreshold: PRIOR_ONLY_THRESHOLD,
    recommendedArm: nextExplore,
    arms: [...explorativeArms, ...arms.filter(a => !explorativeArms.includes(a))],
    headline:
      totalIndependentSamples < PRIOR_ONLY_THRESHOLD
        ? `独立样本尚少（${totalIndependentSamples}/${PRIOR_ONLY_THRESHOLD}），按安全先验建议优先试探「${nextExplore.title}」（UCB ${Math.round(nextExplore.ucbScore * 100)}%）。`
        : `暂无正式晋升教法，按贝叶斯 UCB 建议优先探索「${nextExplore.title}」（后验 ${Math.round(nextExplore.posteriorMean * 100)}%，UCB ${Math.round(nextExplore.ucbScore * 100)}%）。`,
    guardNote: '只读探索提案，不自动写入 verified playbook；正式晋升仍由 intervention-lift@1 严格门禁把关。',
  };
}

// ---------------------------------------------------------------------------
// MAN-23 thin pure ranking head. The legacy hierarchical-beta-ucb report shim
// above stays for backward compatibility only; new consumers rank with
// rankPlaybooksForContext, where anti_pattern entries are first-class landmine
// warnings hard-pinned ahead of every effective candidate, and fragile states
// (care_paused / tired_night / exam_cram / confusion_spiral) force zero
// exploration — pure exploitation of verified craft.

export type PlaybookFragileState = 'care_paused' | 'tired_night' | 'exam_cram' | 'confusion_spiral' | 'none';

export type PlaybookRankCandidate = {
  readonly playbookId: FactId;
  readonly version: Revision;
  readonly strategyId: string;
  readonly polarity: 'effective' | 'anti_pattern';
  readonly status: 'candidate' | 'verified' | 'disputed' | 'stale_review' | 'demoted';
  readonly muHat: number;
  readonly probPositive: number;
  readonly nEff: number;
  readonly pinned?: boolean;
  readonly scope?: { readonly subject?: string; readonly context?: string; readonly triggerConcepts?: readonly string[] };
};

export type PlaybookRankContext = {
  readonly fragileState?: PlaybookFragileState;
  readonly subject?: string;
  readonly conceptIds?: readonly string[];
  readonly maxEffective?: number;
  readonly maxAntiPattern?: number;
};

export type RankedPlaybook = PlaybookRankCandidate & {
  readonly score: number;
  readonly scopeMatched: boolean;
  readonly rationale: string;
};

export type PlaybookRanking = {
  readonly antiPatterns: readonly RankedPlaybook[];
  readonly effective: readonly RankedPlaybook[];
  readonly explorationAllowed: boolean;
  readonly fragileState: PlaybookFragileState;
};

function isFragileRankState(state: PlaybookFragileState | undefined): state is Exclude<PlaybookFragileState, 'none'> {
  return state === 'care_paused' || state === 'tired_night' || state === 'exam_cram' || state === 'confusion_spiral';
}

function rankScopeBonus(candidate: PlaybookRankCandidate, context: PlaybookRankContext): number {
  let score = 0;
  if (context.subject && candidate.scope?.subject === context.subject) score += 0.15;
  const concepts = candidate.scope?.triggerConcepts;
  if (concepts?.length && context.conceptIds?.length) {
    const overlap = concepts.filter(id => context.conceptIds!.includes(id)).length;
    score += Math.min(0.25, 0.1 * overlap);
  }
  return score;
}

// Pure exploitation ordering: posterior mean weighted by promotion certainty
// plus a small scope bonus. C5 recall returns up to 3 effective + 2
// anti_pattern entries with no hard <1 truncation. Disputed and demoted
// entries never outrank verified craft; in fragile states only verified
// entries are eligible at all.
export function rankPlaybooksForContext(
  candidates: readonly PlaybookRankCandidate[],
  context: PlaybookRankContext = {},
): PlaybookRanking {
  const fragileState = context.fragileState ?? 'none';
  const fragile = isFragileRankState(fragileState);
  const maxEffective = Math.max(0, Math.min(3, context.maxEffective ?? 3));
  const maxAntiPattern = Math.max(0, Math.min(2, context.maxAntiPattern ?? 2));
  const ranked = candidates.map(candidate => {
    const bonus = rankScopeBonus(candidate, context);
    const base = candidate.muHat * candidate.probPositive;
    const pinnedBonus = candidate.pinned === true ? 0.05 : 0;
    const score = Math.round((base + bonus + pinnedBonus) * 1000) / 1000;
    const scopeMatched = bonus > 0;
    const rationale = [
      candidate.polarity === 'anti_pattern' ? '雷区硬置顶' : '实证加权排序',
      scopeMatched ? '情境匹配' : '',
      candidate.pinned === true ? '本人置顶' : '',
    ].filter(Boolean).join('，');
    return { ...candidate, score, scopeMatched, rationale };
  });
  const antiPatterns = ranked
    .filter(item => item.polarity === 'anti_pattern' && item.status !== 'demoted')
    .sort((a, b) => b.score - a.score || (a.playbookId < b.playbookId ? -1 : 1))
    .slice(0, maxAntiPattern);
  const pool = ranked.filter(item => {
    if (item.polarity !== 'effective') return false;
    if (item.status === 'demoted' || item.status === 'disputed') return false;
    if (fragile) return item.status === 'verified';
    return item.status === 'verified' || item.status === 'stale_review' || item.status === 'candidate';
  });
  const effective = pool
    .sort((a, b) => {
      const statusRank = (item: RankedPlaybook) => item.status === 'verified' ? 0 : item.status === 'stale_review' ? 1 : 2;
      return statusRank(a) - statusRank(b) || b.score - a.score || (a.playbookId < b.playbookId ? -1 : 1);
    })
    .slice(0, maxEffective);
  return { antiPatterns, effective, explorationAllowed: !fragile, fragileState };
}
