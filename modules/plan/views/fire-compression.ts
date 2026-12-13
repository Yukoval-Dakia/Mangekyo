import { MASTERY_CROSSING_PROBABILITY } from '@mangekyo/module-learner/views/mastery';
import {
  buildCognitionInputsFromSnap, collectGraphConceptSources, type FlowGraphSnapshot,
} from '@mangekyo/module-learner/views/record-flow';
import { propagationLinks, type FireCreditInput, type FireCreditSummary, type VerifiedPrereqEdge } from './fire-credit.ts';
import { DAY_MS, roundTo } from './validation.ts';

export const compressionGapDays = 7;
export const compressionMinCovered = 3;

type CompressionNodeSnapshot = {
  readonly conceptId: string;
  readonly retention: number | null;
  readonly mastery: 'unknown' | 'fragile' | 'developing' | 'solid';
  readonly due?: boolean;
  readonly linkedQuestionCount?: number;
  readonly title: string;
};
type CompressionInputs = {
  readonly nodes: readonly CompressionNodeSnapshot[];
  readonly edges: readonly VerifiedPrereqEdge[];
};
export type CompressionMotifSelection = {
  readonly motifConceptId: string;
  readonly coveredPrereqIds: readonly string[];
  readonly coveredCount: number;
  readonly leverageScore: number;
  readonly badgeLabel: string;
  readonly minMinutes: 3;
};

/** 只从同一已授权快照投影概念与边，复用认知图谱的端点、方向和权重。 */
export function collectCompressionInputs(
  snap: FlowGraphSnapshot, now: string, sources = collectGraphConceptSources(snap),
): CompressionInputs {
  const { conceptGraph } = buildCognitionInputsFromSnap(snap, { asOfAt: now });
  return {
    edges: conceptGraph.edges.map(edge => ({
      edgeId: edge.ref.id, kind: edge.kind, fromConceptId: edge.from_kc_id, toConceptId: edge.to_kc_id,
      weight: edge.weight, verified: edge.verified,
    })),
    nodes: sources.map(source => ({
      conceptId: source.id, title: source.title, mastery: source.masteryLevel, retention: source.retrievability,
      linkedQuestionCount: source.linkedQuestionCount,
      ...(source.errorStageCount > 0 ? { due: true } : {}),
    })),
  };
}

function isDue(node: CompressionNodeSnapshot) {
  return node.due ?? (node.mastery === 'fragile' ||
    (node.retention !== null && node.retention < MASTERY_CROSSING_PROBABILITY));
}

export function selectCompressionMotif(input: CompressionInputs & {
  readonly requirePractice?: boolean;
  readonly lastOpenedAt: string;
  readonly now: string;
}): CompressionMotifSelection | null {
  const gap = Date.parse(input.now) - Date.parse(input.lastOpenedAt);
  if (!Number.isFinite(gap) || gap < compressionGapDays * DAY_MS) return null;
  const nodes = new Map(input.nodes.map(node => [node.conceptId, node]));
  let best: CompressionMotifSelection | null = null;
  for (const [motifConceptId, links] of propagationLinks(input.edges).byHigher) {
    const motif = nodes.get(motifConceptId);
    if (!motif || (input.requirePractice && (!motif.linkedQuestionCount || motif.mastery === 'unknown'))) continue;
    const covered = links.filter(({ prereqId }) => {
      const node = nodes.get(prereqId);
      return node && isDue(node);
    });
    const coveredCount = covered.length;
    if (coveredCount < compressionMinCovered) continue;
    const weight = covered.reduce((sum, link) => sum + link.weight, 0);
    const score = weight - (motif.mastery === 'solid' ? 0.5 : 0) + (1 - (motif.retention ?? 1)) * 0.25;
    const leverageScore = roundTo(score, 10_000);
    if (best && (leverageScore < best.leverageScore ||
      (leverageScore === best.leverageScore && motifConceptId.localeCompare(best.motifConceptId) >= 0))) continue;
    best = {
      motifConceptId, coveredCount, leverageScore, minMinutes: 3,
      coveredPrereqIds: covered.map(link => link.prereqId),
      badgeLabel: `省力清盘 · 1 题带过 ${coveredCount} 个旧点`,
    };
  }
  return best;
}

// 只压缩已经过记忆队列资格筛选的卡，避免绕开积压态的新卡与冰盒限制。
export function compressReviewCards<T extends { readonly conceptId?: string }>(
  cards: readonly T[], selection: CompressionMotifSelection,
): readonly T[] {
  const motif = cards.find(card => card.conceptId === selection.motifConceptId);
  if (!motif) return cards;
  const covered = new Set(selection.coveredPrereqIds);
  covered.add(selection.motifConceptId);
  return [motif, ...cards.filter(card => !card.conceptId || !covered.has(card.conceptId))];
}

type CompressionOutcomeResolution =
  | { readonly kind: 'credit'; readonly beliefState: 'prior_belief'; readonly fireInput: FireCreditInput }
  | {
      readonly kind: 'fallback';
      readonly fallbackPrereqId: string;
      readonly fallbackReason: string;
      readonly zeroPenalty: true;
    }
  | { readonly kind: 'none' };

/** 仅提供 FIRe 输入，不写画像，不将隐式信用升级为独立观测。 */
export function resolveCompressionOutcome(input: CompressionInputs & {
  readonly selection: CompressionMotifSelection;
  readonly outcome: 'correct' | 'partial' | 'incorrect';
  readonly helpLevel: 'independent' | 'hinted' | 'solution_seen';
  readonly submissionId: string;
  readonly submissionRev: number;
  readonly stepIds?: readonly string[];
}): CompressionOutcomeResolution {
  const { motifConceptId, coveredPrereqIds } = input.selection;
  const ids = new Set(coveredPrereqIds);
  const covered = input.nodes.filter(node => ids.has(node.conceptId) && isDue(node));
  if (covered.length < compressionMinCovered) return { kind: 'none' };
  if (input.outcome === 'correct' && input.helpLevel === 'independent') {
    if (!input.stepIds?.length) return { kind: 'none' };
    const allowed = new Set(covered.map(node => node.conceptId));
    const edges = input.edges.filter(edge => allowed.has(edge.kind === 'encompasses' ? edge.toConceptId : edge.fromConceptId));
    return {
      kind: 'credit', beliefState: 'prior_belief',
      fireInput: {
        edges,
        conceptLabels: Object.fromEntries(input.nodes.map(node => [node.conceptId, node.title])),
        evidence: [{
          submissionId: input.submissionId, submissionRev: input.submissionRev, conceptId: motifConceptId,
          outcome: input.outcome,
          helpLevel: input.helpLevel, stepIds: input.stepIds,
        }],
      },
    };
  }
  const rank = { fragile: 0, unknown: 1, developing: 2, solid: 3 };
  const weakest = covered.sort((a, b) =>
    rank[a.mastery] - rank[b.mastery] || (a.retention ?? 0.25) - (b.retention ?? 0.25) || a.conceptId.localeCompare(b.conceptId),
  )[0]!;
  return {
    kind: 'fallback', fallbackPrereqId: weakest.conceptId, zeroPenalty: true,
    fallbackReason: `这道综合题先放一放，先练「${weakest.title}」就好。这次不扣分，也不算欠账。`,
  };
}

export function projectCompressionReceipt(summary: FireCreditSummary) {
  const points = summary.credits
    .filter(c => c.savedReviews > 0 && c.beliefEffect === 'implicit_fire' && c.promotesToObserved === false)
    .map(c => ({ prereqConceptId: c.prereqConceptId, label: c.prereqLabel }));
  if (!points.length) return null;
  return {
    headline: `这道综合题顺带稳住了 ${points.length} 个关联基础点，它们这周都不用单独复习了`,
    stabilizedCount: points.length,
    points,
    priorBeliefOnly: true,
    promotesToObserved: false,
  } as const;
}
