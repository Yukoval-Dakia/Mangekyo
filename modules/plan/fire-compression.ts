import { computeFireCredit, type FireCreditInput, type VerifiedPrereqEdge } from './fire-credit.ts';
import { clamp, roundTo } from './validation.ts';

export type { VerifiedPrereqEdge } from './fire-credit.ts';

/**
 * FIRe 高杠杆母题「以一消多」断档压缩（MAN-124，承诺 #5）：
 * 断档 ≥7 天归来时，从已验证先修图谱中挑出下游挂 ≥3 个同时到期基础点的高阶母题，
 * 以 1 道高思考密度综合题替代数十张到期原子卡；答对后仅经既有双向非对称 FIRe
 * 隐式信用刷新下游 prior_belief（绝不伪造 observed），答不稳则零惩罚拆回 1 个最薄弱先修点。
 */

export type CompressionMastery = 'unknown' | 'fragile' | 'developing' | 'solid';
export type CompressionNodeSnapshot = {
  readonly conceptId: string;
  readonly retention: number | null;
  readonly mastery?: CompressionMastery;
  readonly due?: boolean;
  readonly title?: string;
};
export type CompressionMotifSelection = {
  readonly motifConceptId: string;
  readonly coveredPrereqIds: readonly string[];
  readonly coveredCount: number;
  readonly leverageScore: number;
  readonly badgeLabel: string;
  readonly minMinutes: 3;
};
export type CompressionOutcomeResolution =
  | { readonly kind: 'credit'; readonly fireInput: FireCreditInput }
  | {
      readonly kind: 'fallback';
      readonly fallbackPrereqId: string;
      readonly fallbackReason: string;
      readonly zeroPenalty: true;
    }
  | { readonly kind: 'none' };
export type CompressionReceipt = {
  readonly headline: string;
  readonly stabilizedCount: number;
  readonly points: readonly { readonly prereqConceptId: string; readonly label: string }[];
  readonly priorBeliefOnly: true;
  readonly promotesToObserved: false;
};

export const compressionGapDays = 7;
export const compressionMinCovered = 3;
export const fireCompressionVersion = 'plan/fire-compression@1';

const isPropagating = (kind: string) => kind === 'prereq_of' || kind === 'encompasses' || kind === 'subskill_of';
const dayMs = 86_400_000;

function indexEdges(edges: readonly VerifiedPrereqEdge[]) {
  type Link = { readonly edge: VerifiedPrereqEdge; readonly prereqId: string; readonly higherId: string; readonly weight: number };
  const byHigher = new Map<string, Map<string, Link>>();
  for (const edge of edges) {
    if (!edge.verified || !isPropagating(edge.kind) || edge.fromConceptId === edge.toConceptId) continue;
    const encompasses = edge.kind === 'encompasses';
    const prereqId = encompasses ? edge.toConceptId : edge.fromConceptId;
    const higherId = encompasses ? edge.fromConceptId : edge.toConceptId;
    const weight = edge.kind === 'subskill_of' ? (edge.weight ?? 1) * 0.35 : (edge.weight ?? 1);
    const group = byHigher.get(higherId) ?? new Map<string, Link>();
    const prev = group.get(prereqId);
    if (!prev || weight > prev.weight) group.set(prereqId, { edge, prereqId, higherId, weight });
    byHigher.set(higherId, group);
  }
  return byHigher;
}

/**
 * 从断档回归视角挑选高杠杆母题：`gapDays >= 7` 且某高阶节点的下游已验证先修中
 * ≥3 个同时处于到期/衰减/薄弱状态时返回最高杠杆项，否则 null。纯确定性排序。
 */
export function selectCompressionMotif(input: {
  readonly edges: readonly VerifiedPrereqEdge[];
  readonly nodes: readonly CompressionNodeSnapshot[];
  readonly lastOpenedAt: string;
  readonly now: string;
  readonly conceptLabels?: Readonly<Record<string, string>>;
  readonly gapDays?: number;
  readonly minCovered?: number;
}): CompressionMotifSelection | null {
  const gapMs = Date.parse(input.now) - Date.parse(input.lastOpenedAt);
  if (!Number.isFinite(gapMs) || gapMs < (input.gapDays ?? compressionGapDays) * dayMs) return null;
  const nodeById = new Map(input.nodes.map(n => [n.conceptId, n]));
  const byHigher = indexEdges(input.edges);
  const minCovered = Math.max(1, Math.floor(input.minCovered ?? compressionMinCovered));
  const labelOf = (id: string) => input.conceptLabels?.[id] ?? nodeById.get(id)?.title ?? id;

  type Scored = {
    readonly motifId: string; readonly dueIds: string[]; readonly score: number; readonly avgWeight: number;
  };
  const ranked: Scored[] = [];
  for (const [higherId, group] of byHigher) {
    const motif = nodeById.get(higherId);
    const covered: { id: string; weight: number }[] = [];
    for (const link of group.values()) {
      const prereq = nodeById.get(link.prereqId);
      if (!prereq) continue;
      const due =
        prereq.due === true ||
        prereq.mastery === 'fragile' ||
        prereq.mastery === 'unknown' ||
        (prereq.retention !== null && prereq.retention < 0.7);
      if (due) covered.push({ id: link.prereqId, weight: link.weight });
    }
    if (covered.length < minCovered) continue;
    const dueIds = covered.sort((a, b) => a.id.localeCompare(b.id)).map(c => c.id);
    const avgWeight = covered.reduce((sum, c) => sum + clamp(c.weight, 0, 1), 0) / covered.length;
    const score = covered.length * avgWeight + (motif?.mastery === 'solid' ? -0.5 : 0) + (motif?.retention !== null && motif?.retention !== undefined ? (1 - motif.retention) * 0.25 : 0);
    ranked.push({ motifId: higherId, dueIds, score: roundTo(score, 4), avgWeight });
  }
  if (!ranked.length) return null;
  ranked.sort((a, b) => b.score - a.score || a.motifId.localeCompare(b.motifId));
  const best = ranked[0]!;
  return {
    motifConceptId: best.motifId,
    coveredPrereqIds: best.dueIds,
    coveredCount: best.dueIds.length,
    leverageScore: best.score,
    badgeLabel: `省力清盘 · 1 题带过 ${best.dueIds.length} 个旧点`,
    minMinutes: 3,
  };
}

/**
 * 母题作答决议：
 * - 独立答对 → 产出可直接喂给既有 `computeFireCredit` 的隐式信用输入（prior_belief 语义，绝不升级 observed）；
 * - 答不稳（incorrect/partial/受助）→ 温和拆回最薄弱先修点（zero penalty，绝不扣分或泄题惩罚）；
 * - 其余情况 → none。
 */
export function resolveCompressionOutcome(input: {
  readonly selection: CompressionMotifSelection;
  readonly edges: readonly VerifiedPrereqEdge[];
  readonly nodes: readonly CompressionNodeSnapshot[];
  readonly outcome: 'correct' | 'partial' | 'incorrect';
  readonly helpLevel: 'independent' | 'hinted' | 'solution_seen';
  readonly submissionId: string;
  readonly stepIds?: readonly string[];
  readonly conceptLabels?: Readonly<Record<string, string>>;
}): CompressionOutcomeResolution {
  const { selection } = input;
  const labelOf = (id: string) => input.conceptLabels?.[id] ?? input.nodes.find(n => n.conceptId === id)?.title ?? id;
  if (input.outcome === 'correct' && input.helpLevel === 'independent') {
    return {
      kind: 'credit',
      fireInput: {
        edges: input.edges,
        conceptLabels: input.conceptLabels ?? {},
        evidence: [{
          submissionId: input.submissionId,
          conceptId: selection.motifConceptId,
          conceptLabel: labelOf(selection.motifConceptId),
          outcome: 'correct',
          helpLevel: 'independent',
          stepIds: input.stepIds?.length ? input.stepIds : [selection.motifConceptId],
        }],
      },
    };
  }
  if (input.outcome === 'incorrect' || input.outcome === 'partial' || input.helpLevel !== 'independent') {
    const nodeById = new Map(input.nodes.map(n => [n.conceptId, n]));
    const masteryRank = { fragile: 0, unknown: 1, developing: 2, solid: 3 } as const;
    const sorted = [...selection.coveredPrereqIds].sort((a, b) => {
      const na = nodeById.get(a);
      const nb = nodeById.get(b);
      const rankA = na?.mastery ? masteryRank[na.mastery] : 1;
      const rankB = nb?.mastery ? masteryRank[nb.mastery] : 1;
      if (rankA !== rankB) return rankA - rankB;
      const ra = na?.retention ?? 0.25;
      const rb = nb?.retention ?? 0.25;
      return ra !== rb ? ra - rb : a.localeCompare(b);
    });
    const weakest = sorted[0];
    if (!weakest) return { kind: 'none' };
    return {
      kind: 'fallback',
      fallbackPrereqId: weakest,
      fallbackReason: `这道综合题先放一放：拆回最薄弱的先修点「${labelOf(weakest)}」，练完它不扣分，也不算欠账。`,
      zeroPenalty: true,
    };
  }
  return { kind: 'none' };
}

/** 由既有 `computeFireCredit` 汇总投影 1 行平静回执（可展开完整名单，strictly prior_belief）。 */
export function projectCompressionReceipt(
  summary: ReturnType<typeof computeFireCredit>,
  options?: { readonly weekGuard?: boolean },
): CompressionReceipt | null {
  const stabilized = summary.credits.filter(c => c.savedReviews > 0);
  if (!stabilized.length && !summary.credits.length) return null;
  const points = summary.credits.map(c => ({ prereqConceptId: c.prereqConceptId, label: c.prereqLabel }));
  for (const credit of summary.credits) {
    if (credit.promotesToObserved !== false || credit.beliefEffect !== 'implicit_fire') {
      throw new Error('FIRe 压缩回执必须严格保持 prior_belief 语义，绝不伪装为 observed。');
    }
  }
  return {
    headline: `这道综合题顺带稳住了 ${points.length} 个关联基础点，它们这周都不用单独复习了`,
    stabilizedCount: points.length,
    points,
    priorBeliefOnly: true,
    promotesToObserved: false,
  };
}

/** 从 record-flow 快照数据（纯 value 对象）提取压缩决策所需的已验证先修边集合。0 依赖知识图谱解析器，0 副作用。 */
export function collectCompressionInputs(
  facts: Iterable<{ readonly id: string; readonly type: string; readonly data: unknown }>,
  nodes: readonly CompressionNodeSnapshot[],
): { readonly edges: VerifiedPrereqEdge[]; readonly nodes: readonly CompressionNodeSnapshot[] } {
  const out: VerifiedPrereqEdge[] = [];
  for (const fact of facts) {
    if (fact.type !== 'content.knowledgeEdge') continue;
    const data = fact.data && typeof fact.data === 'object' ? (fact.data as Record<string, unknown>) : {};
    const kind = String(data.kind ?? '');
    if (kind !== 'prereq_of' && kind !== 'encompasses' && kind !== 'subskill_of') continue;
    const readEndpoint = (raw: unknown): string => {
      if (!raw || typeof raw !== 'object') return '';
      const use = (raw as { sourceUse?: unknown }).sourceUse;
      if (!use || typeof use !== 'object') return '';
      const id = (use as { id?: unknown }).id;
      return typeof id === 'string' ? id : '';
    };
    const fromConceptId = readEndpoint(data.from);
    const toConceptId = readEndpoint(data.to);
    if (!fromConceptId || !toConceptId || fromConceptId === toConceptId) continue;
    const verified = data.verified === true || Boolean(data.verification);
    const weight = typeof data.weight === 'number' && Number.isFinite(data.weight) ? data.weight : undefined;
    out.push({ edgeId: fact.id, fromConceptId, toConceptId, kind, verified, ...(weight !== undefined ? { weight } : {}) });
  }
  return { edges: out, nodes };
}
