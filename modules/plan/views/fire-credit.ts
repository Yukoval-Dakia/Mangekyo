import { clamp, roundTo } from './validation.ts';

/** Bidirectional FIRe calculator aligned with cognition@6.1 (downward credit along encompasses/subskill_of/prereq_of + speed/misconception
 * blocking + upward failure penetration notices; never promotes to observed). */
export type FirePropagatingEdgeKind = 'prereq_of' | 'encompasses' | 'subskill_of';
export type VerifiedPrereqEdge = {
  readonly edgeId: string; readonly fromConceptId: string; readonly toConceptId: string;
  readonly kind: FirePropagatingEdgeKind | 'shares_motif' | (string & {}); readonly verified: boolean; readonly weight?: number;
};
export type SynthesisStepEvidence = {
  readonly submissionId: string; readonly submissionRev: number;
  readonly conceptId: string; readonly conceptLabel?: string;
  readonly outcome: 'correct' | 'partial' | 'incorrect' | 'unknown';
  readonly helpLevel: 'independent' | 'hinted' | 'solution_seen' | 'unknown';
  readonly stepIds: readonly string[]; readonly totalSteps?: number; readonly scoreNorm?: number;
  readonly effectiveDurationMs?: number; readonly speedGateMs?: number; readonly referencePeek?: boolean;
};
export type FireCreditInput = {
  readonly edges: readonly VerifiedPrereqEdge[]; readonly evidence: readonly SynthesisStepEvidence[];
  readonly conceptLabels?: Readonly<Record<string, string>>; readonly pendingReviews?: Readonly<Record<string, number>>;
  readonly blockedPrereqIds?: ReadonlySet<string> | readonly string[];
  readonly creditDecay?: number; readonly deductionThreshold?: number; readonly maxCreditPerPrereq?: number;
};
export type FireCreditSource = {
  readonly submissionId: string; readonly submissionRev: number;
  readonly edgeId: string; readonly edgeKind?: FirePropagatingEdgeKind;
  readonly advancedConceptId: string; readonly advancedLabel: string; readonly stepIds: readonly string[]; readonly appliedCredit: number;
};
export type FireFreshnessEdgeProjection = {
  readonly edgeId: string; readonly kind: FirePropagatingEdgeKind; readonly fromConceptId: string; readonly toConceptId: string;
  readonly prereqConceptId: string; readonly higherConceptId: string; readonly appliedCredit: number; readonly savedReviews: number;
  readonly promotesToObserved: false; readonly badgeLabel: string;
};
export type FirePrereqCredit = {
  readonly prereqConceptId: string; readonly prereqLabel: string; readonly implicitCredit: number; readonly savedReviews: number;
  readonly beliefEffect: 'implicit_fire'; readonly promotesToObserved: false;
  readonly sources: readonly FireCreditSource[]; readonly rationale: string;
};
export type FireUpwardFailureNotice = {
  readonly prereqConceptId: string; readonly higherConceptId: string; readonly edgeId: string;
  readonly submissionId: string; readonly submissionRev: number; readonly rationale: string;
};
export type FireCreditSummary = {
  readonly savedReviewCount: number; readonly headline: string; readonly credits: readonly FirePrereqCredit[];
  readonly skippedEvidenceIds: readonly string[];
  readonly blockedPrereqIds?: readonly string[]; readonly upwardFailureNotices?: readonly FireUpwardFailureNotice[];
};

const isPropagatingKind = (kind: string): kind is FirePropagatingEdgeKind =>
  kind === 'prereq_of' || kind === 'encompasses' || kind === 'subskill_of';
const finiteOr = (v: number | undefined, fallback: number) => (v !== undefined && Number.isFinite(v) ? v : fallback);

export function propagationLinks(edges: readonly VerifiedPrereqEdge[]) {
  type EdgeLink = { edgeId: string; kind: FirePropagatingEdgeKind; prereqId: string; higherId: string; weight: number };
  const bestEdges = new Map<string, EdgeLink>();
  for (const { edgeId, kind, fromConceptId: from, toConceptId: to, verified, weight } of edges) {
    const w = clamp(weight ?? 1, 0, 1);
    if (!verified || !isPropagatingKind(kind) || !from || !to || from === to || w <= 0) continue;
    const [prereqId, higherId] = kind === 'encompasses' ? [to, from] : [from, to];
    const effW = kind === 'subskill_of' ? roundTo(w * 0.35, 4) : w;
    const key = `${prereqId}\0${higherId}`;
    const prev = bestEdges.get(key);
    if (!prev || effW > prev.weight || (effW === prev.weight && edgeId.localeCompare(prev.edgeId) < 0)) {
      bestEdges.set(key, { edgeId, kind, prereqId, higherId, weight: effW });
    }
  }
  const links = [...bestEdges.values()].sort((a, b) => a.prereqId.localeCompare(b.prereqId) || a.edgeId.localeCompare(b.edgeId));
  return { byHigher: Map.groupBy(links, link => link.higherId), byPrereq: Map.groupBy(links, link => link.prereqId) };
}

function eligibleSteps(ev: SynthesisStepEvidence) {
  const steps = [...new Set(ev.stepIds.map(s => s.trim()).filter(Boolean))];
  if (ev.outcome !== 'correct' || ev.helpLevel !== 'independent' || !steps.length) return null;
  if (ev.effectiveDurationMs !== undefined && ev.speedGateMs !== undefined && ev.effectiveDurationMs > ev.speedGateMs) return null;
  if (ev.scoreNorm !== undefined && (!Number.isFinite(ev.scoreNorm) || ev.scoreNorm < 0.85)) return null;
  return steps;
}

export function computeFireCredit(input: FireCreditInput): FireCreditSummary {
  const decay = clamp(input.creditDecay ?? 0.75, 0, 1);
  const threshold = Math.max(0.05, finiteOr(input.deductionThreshold, 0.5));
  const maxCredit = Math.max(0, finiteOr(input.maxCreditPerPrereq, 1));
  const blockedSet = new Set<string>(input.blockedPrereqIds ?? []);
  const { byHigher, byPrereq } = propagationLinks(input.edges);
  const buckets = new Map<string, { total: number; sources: FireCreditSource[] }>();
  const skippedEvidenceIds: string[] = [];
  const triggeredBlocks = new Set<string>();
  const upwardFailureNotices: FireUpwardFailureNotice[] = [];
  const seenSub = new Set<string>();
  const labelOf = (id: string, fallback?: string) => fallback ?? input.conceptLabels?.[id] ?? id;

  for (const ev of [...input.evidence].sort((a, b) => a.conceptId.localeCompare(b.conceptId) ||
    a.submissionId.localeCompare(b.submissionId))) {
    const subKey = `${ev.submissionId}\0${ev.conceptId}`;
    if (seenSub.has(subKey)) continue;
    seenSub.add(subKey);
    if (ev.outcome === 'incorrect' && ev.helpLevel === 'independent') {
      blockedSet.add(ev.conceptId);
      for (const { edgeId, higherId } of byPrereq.get(ev.conceptId) ?? []) {
        upwardFailureNotices.push({
          prereqConceptId: ev.conceptId, higherConceptId: higherId, edgeId,
          submissionId: ev.submissionId, submissionRev: ev.submissionRev,
          rationale: `底层先修「${labelOf(ev.conceptId, ev.conceptLabel)}」独立失误，已上行穿透提高高阶节点「${labelOf(higherId)}」不确定度并阻断向下核销。`,
        });
      }
      skippedEvidenceIds.push(ev.submissionId);
      continue;
    }
    const steps = eligibleSteps(ev);
    if (!steps) {
      skippedEvidenceIds.push(ev.submissionId);
      continue;
    }
    const targets = byHigher.get(ev.conceptId);
    if (!targets?.length) continue;
    const factor = decay * (steps.length / Math.max(steps.length, finiteOr(ev.totalSteps, steps.length))) * (ev.referencePeek ? 0.35 : 1);
    for (const { edgeId, kind, prereqId, weight } of targets) {
      if (blockedSet.has(prereqId)) {
        triggeredBlocks.add(prereqId);
        continue;
      }
      const bucket = buckets.get(prereqId) ?? { total: 0, sources: [] };
      const applied = roundTo(Math.max(0, Math.min(maxCredit, bucket.total + factor * weight) - bucket.total), 4);
      if (applied <= 0) continue;
      bucket.total = roundTo(Math.min(maxCredit, bucket.total + applied), 4);
      bucket.sources.push({
        submissionId: ev.submissionId, submissionRev: ev.submissionRev, edgeId, edgeKind: kind,
        advancedConceptId: ev.conceptId, advancedLabel: labelOf(ev.conceptId, ev.conceptLabel), stepIds: steps, appliedCredit: applied,
      });
      buckets.set(prereqId, bucket);
    }
  }

  const credits: FirePrereqCredit[] = [...buckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([prereqId, bucket]) => {
      const prereqLabel = labelOf(prereqId);
      const pending = Math.max(0, Math.floor(finiteOr(input.pendingReviews ? (input.pendingReviews[prereqId] ?? 0) : 1, 0)));
      const savedReviews = Math.min(pending, Math.floor((bucket.total + 1e-9) / threshold));
      const proofs = bucket.sources.map(s => `「${s.advancedLabel}」独立步骤(${s.stepIds.join('、')})`).join('；');
      const action = savedReviews > 0 ? `抵扣「${prereqLabel}」${savedReviews} 道基础复习` : `为「${prereqLabel}」累计隐式续期信用 ${bucket.total}（暂未抵扣整道复习）`;
      return {
        prereqConceptId: prereqId, prereqLabel, implicitCredit: bucket.total, savedReviews,
        beliefEffect: 'implicit_fire', promotesToObserved: false, sources: bucket.sources,
        rationale: `基于已验证先修边与${proofs}，${action}（仅隐式减负，不替代独立掌握观测）。`,
      };
    });
  const savedReviewCount = credits.reduce((sum, item) => sum + item.savedReviews, 0);
  return {
    savedReviewCount,
    headline: savedReviewCount > 0 ? `今天为你省掉 ${savedReviewCount} 道基础复习` : '今日暂无可抵扣的基础复习',
    credits, skippedEvidenceIds,
    ...(triggeredBlocks.size ? { blockedPrereqIds: [...triggeredBlocks].sort() } : {}),
    ...(upwardFailureNotices.length ? { upwardFailureNotices } : {}),
  };
}

/** Project per-edge FIRe implicit freshness badges for graph rendering (`encompasses`/`prereq_of`/`subskill_of`
 * only; never `shares_motif`). */
export function projectFireFreshnessEdges(summary: FireCreditSummary,
  edges: readonly VerifiedPrereqEdge[]): readonly FireFreshnessEdgeProjection[] {
  const edgeById = new Map(edges.filter(e => e.verified && isPropagatingKind(e.kind)).map(e => [e.edgeId, e]));
  const byEdge = new Map<string, { appliedCredit: number; savedReviews: number; prereqId: string; higherId: string }>();
  for (const credit of summary.credits) {
    for (const source of credit.sources) {
      if (!edgeById.has(source.edgeId)) continue;
      const cur = byEdge.get(source.edgeId) ?? { appliedCredit: 0, savedReviews: 0,
        prereqId: credit.prereqConceptId, higherId: source.advancedConceptId };
      cur.appliedCredit = roundTo(cur.appliedCredit + source.appliedCredit, 4);
      cur.savedReviews = Math.max(cur.savedReviews, credit.savedReviews);
      byEdge.set(source.edgeId, cur);
    }
  }
  return [...byEdge.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([edgeId, agg]) => {
      const edge = edgeById.get(edgeId)!;
      const pct = Math.round(agg.appliedCredit * 100);
      return {
        edgeId, kind: edge.kind as FirePropagatingEdgeKind, fromConceptId: edge.fromConceptId, toConceptId: edge.toConceptId,
        prereqConceptId: agg.prereqId, higherConceptId: agg.higherId, appliedCredit: agg.appliedCredit, savedReviews: agg.savedReviews,
        promotesToObserved: false,
        badgeLabel: agg.savedReviews > 0 ? `FIRe 隐式保鲜 +${pct}%（省 ${agg.savedReviews} 次基础复习）` : `FIRe 隐式保鲜 +${pct}%`,
      };
    });
}
