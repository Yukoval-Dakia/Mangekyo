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
  readonly occurredAt?: string;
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
  readonly stepIds: readonly string[];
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
    if (!verified || !isPropagatingKind(kind) || !from || !to || from === to || !Number.isFinite(w) || w <= 0) continue;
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
  const labelOf = (id: string, fallback?: string) => fallback ?? input.conceptLabels?.[id] ?? id;

  // 只以本次获准读取的修订为准。先收齐每份提交中的反证，再计算任何方向的贡献。
  const eligible: { ev: SynthesisStepEvidence; steps: string[]; factor: number }[] = [];
  const mistakes: SynthesisStepEvidence[] = [];
  const submissions = Map.groupBy(input.evidence, ev => ev.submissionId);
  for (const id of [...submissions.keys()].sort()) {
    const items = submissions.get(id)!;
    const rev = items.reduce((best, ev) => Math.max(best, ev.submissionRev), 0);
    const current = items.filter(ev => ev.submissionRev === rev);
    const groups = Map.groupBy(current, ev => ev.conceptId);
    for (const cid of [...groups.keys()].sort()) {
      const group = groups.get(cid)!;
      const wrong = group.filter(ev => ev.outcome === 'incorrect' && ev.helpLevel === 'independent');
      if (!wrong.length) {
        const best = group.flatMap(ev => {
          const steps = eligibleSteps(ev)?.sort();
          if (!steps) return [];
          const total = Math.max(steps.length, finiteOr(ev.totalSteps, steps.length));
          const factor = decay * steps.length / total * (ev.referencePeek ? 0.35 : 1);
          return [{ ev, steps, factor }];
        }).sort((a, b) => b.factor - a.factor || a.steps.join('\0').localeCompare(b.steps.join('\0')))[0];
        if (best) eligible.push(best);
        else skippedEvidenceIds.push(id);
        continue;
      }
      const stepIds = [...new Set(wrong.flatMap(row => row.stepIds))].sort();
      mistakes.push({ ...wrong[0]!, stepIds });
      skippedEvidenceIds.push(id);
    }
  }
  // 对齐 cognition@6.1 的连续两次独立验证。一次提交只占一个位置，缺少可靠时间时保留反证。
  const successes = Map.groupBy(eligible, ({ ev }) => ev.conceptId);
  for (const [cid, failures] of Map.groupBy(mistakes, ev => ev.conceptId)) {
    const latest = failures.reduce((at, ev) => Math.max(at, Date.parse(ev.occurredAt ?? '')), -Infinity);
    const verified = successes.get(cid)?.filter(({ ev }) => !ev.referencePeek && Date.parse(ev.occurredAt ?? '') > latest);
    if (verified && verified.length >= 2) continue;
    blockedSet.add(cid);
    for (const ev of failures) {
      for (const { edgeId, higherId } of byPrereq.get(cid) ?? []) {
        upwardFailureNotices.push({
          prereqConceptId: cid, higherConceptId: higherId, edgeId,
          submissionId: ev.submissionId, submissionRev: ev.submissionRev, stepIds: ev.stepIds,
          rationale: `独立练习「${labelOf(cid, ev.conceptLabel)}」时出了错，「${labelOf(higherId)}」的掌握情况需要再看看，基础练习先保留。`,
        });
      }
    }
  }
  for (const { ev, steps, factor } of eligible) {
    const targets = byHigher.get(ev.conceptId);
    if (!targets?.length) continue;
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
      const pending = Math.max(0, Math.floor(finiteOr(input.pendingReviews?.[prereqId], 0)));
      const savedReviews = Math.min(pending, Math.floor((bucket.total + 1e-9) / threshold));
      const proofs = [...new Set(bucket.sources.map(s => `「${s.advancedLabel}」`))].join('、');
      return {
        prereqConceptId: prereqId, prereqLabel, implicitCredit: bucket.total, savedReviews,
        beliefEffect: 'implicit_fire', promotesToObserved: false, sources: bucket.sources,
        rationale: `独立完成的${proofs}关联到「${prereqLabel}」，掌握情况仍需单独验证。`,
      };
    });
  const savedReviewCount = credits.reduce((sum, item) => sum + item.savedReviews, 0);
  return {
    savedReviewCount,
    headline: savedReviewCount > 0 ? `本轮最多可抵扣 ${savedReviewCount} 道基础复习` : '尚未确认本轮减量',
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
    let remaining = credit.savedReviews;
    for (const source of credit.sources) {
      if (!edgeById.has(source.edgeId)) continue;
      const cur = byEdge.get(source.edgeId) ?? { appliedCredit: 0, savedReviews: 0,
        prereqId: credit.prereqConceptId, higherId: source.advancedConceptId };
      cur.appliedCredit = roundTo(cur.appliedCredit + source.appliedCredit, 4);
      cur.savedReviews += remaining;
      remaining = 0;
      byEdge.set(source.edgeId, cur);
    }
  }
  return [...byEdge.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([edgeId, agg]) => {
      const edge = edgeById.get(edgeId)!;
      return {
        edgeId, kind: edge.kind as FirePropagatingEdgeKind, fromConceptId: edge.fromConceptId, toConceptId: edge.toConceptId,
        prereqConceptId: agg.prereqId, higherConceptId: agg.higherId, appliedCredit: agg.appliedCredit, savedReviews: agg.savedReviews,
        promotesToObserved: false,
        badgeLabel: '独立练习关联了这个基础点',
      };
    });
}
