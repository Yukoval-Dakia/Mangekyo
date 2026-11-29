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

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function extractIndependentRewards(
  entry: PlaybookEffectivenessEntryInput,
  item: PlaybookEffectivenessItem,
  distrusted: boolean,
): {
  readonly rewards: readonly number[];
  readonly excludedAssistedCount: number;
} {
  if (distrusted) return { rewards: [], excludedAssistedCount: 0 };
  const rewards: number[] = [];
  let excludedAssistedCount = 0;

  if (entry.liftInput && Array.isArray(entry.liftInput.interventions)) {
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
      if (pair.deliveredAt && post.occurredAt && post.occurredAt <= pair.deliveredAt) continue;
      if (typeof base.score !== 'number' || typeof post.score !== 'number') continue;
      if (!Number.isFinite(base.score) || !Number.isFinite(post.score)) continue;
      const gain = Math.max(-1, Math.min(1, post.score - base.score));
      rewards.push(clamp01((gain + 1) / 2));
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
      for (let i = 0; i < n; i++) rewards.push(meanReward);
    }
  }

  return { rewards, excludedAssistedCount };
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
    readonly rewards: readonly number[];
    readonly excludedAssistedCount: number;
  }[] = [];

  let totalIndependentSamples = 0;
  let totalExcludedAssistedCount = 0;
  let globalRewardSum = 0;

  for (const entry of entries) {
    const key = `${entry.playbookId}:${entry.version}:${entry.strategyId}`;
    const item = itemByKey.get(key);
    if (!item) continue;
    const { rewards, excludedAssistedCount } = extractIndependentRewards(entry, item, distrustedKeys.has(key));
    totalIndependentSamples += rewards.length;
    totalExcludedAssistedCount += excludedAssistedCount;
    for (const r of rewards) globalRewardSum += r;
    rawRows.push({ entry, item, rewards, excludedAssistedCount });
  }

  // Empirical hierarchical global prior centered at learner's own independent baseline (shrunk to 0.5 when sparse).
  const priorStrength = PRIOR_ALPHA + PRIOR_BETA;
  const globalMean =
    totalIndependentSamples >= PRIOR_ONLY_THRESHOLD
      ? (PRIOR_ALPHA + globalRewardSum) / (priorStrength + totalIndependentSamples)
      : 0.5;
  const pooledAlpha0 = Math.max(1.0, priorStrength * globalMean);
  const pooledBeta0 = Math.max(1.0, priorStrength * (1 - globalMean));

  const arms: PlaybookBanditArm[] = rawRows.map(({ item, rewards, excludedAssistedCount }) => {
    const n = rewards.length;
    const successes = rewards.reduce((sum, r) => sum + r, 0);
    // When global sample < PRIOR_ONLY_THRESHOLD (N=10), shrink arm update gently toward safe global prior.
    const shrinkage = totalIndependentSamples < PRIOR_ONLY_THRESHOLD ? 0.5 : 1.0;
    const alpha = pooledAlpha0 + successes * shrinkage;
    const beta = pooledBeta0 + (n - successes) * shrinkage;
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
