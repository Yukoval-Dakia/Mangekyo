/** Bidirectional FIRe calculator aligned with cognition@6.1 (downward credit along encompasses/subskill_of/prereq_of + speed/misconception blocking + upward failure penetration notices; never promotes to observed). */
export type FirePropagatingEdgeKind = 'prereq_of' | 'encompasses' | 'subskill_of';
export type VerifiedPrereqEdge = {
  readonly edgeId: string;
  readonly fromConceptId: string;
  readonly toConceptId: string;
  readonly kind: FirePropagatingEdgeKind | 'shares_motif' | (string & {});
  readonly verified: boolean;
  readonly weight?: number;
};
export type SynthesisStepEvidence = {
  readonly submissionId: string; readonly conceptId: string; readonly conceptLabel?: string;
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
  readonly submissionId: string;
  readonly edgeId: string;
  readonly edgeKind?: FirePropagatingEdgeKind;
  readonly advancedConceptId: string;
  readonly advancedLabel: string;
  readonly stepIds: readonly string[];
  readonly appliedCredit: number;
};
export type FireFreshnessEdgeProjection = {
  readonly edgeId: string;
  readonly kind: FirePropagatingEdgeKind;
  readonly fromConceptId: string;
  readonly toConceptId: string;
  readonly prereqConceptId: string;
  readonly higherConceptId: string;
  readonly appliedCredit: number;
  readonly savedReviews: number;
  readonly promotesToObserved: false;
  readonly badgeLabel: string;
};
export type FirePrereqCredit = {
  readonly prereqConceptId: string; readonly prereqLabel: string; readonly implicitCredit: number; readonly savedReviews: number;
  readonly beliefEffect: 'implicit_fire'; readonly promotesToObserved: false; readonly sources: readonly FireCreditSource[]; readonly rationale: string;
};
export type FireUpwardFailureNotice = {
  readonly prereqConceptId: string;
  readonly higherConceptId: string;
  readonly submissionId: string;
  readonly edgeId: string;
  readonly rationale: string;
};
export type FireCreditSummary = {
  readonly savedReviewCount: number; readonly headline: string; readonly credits: readonly FirePrereqCredit[]; readonly skippedEvidenceIds: readonly string[];
  readonly blockedPrereqIds?: readonly string[];
  readonly upwardFailureNotices?: readonly FireUpwardFailureNotice[];
};
const clamp = (v: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);
const round4 = (v: number) => Math.round(v * 10_000) / 10_000;
const finiteOr = (v: number | undefined, fallback: number) => (v !== undefined && Number.isFinite(v) ? v : fallback);

export function computeFireCredit(input: FireCreditInput): FireCreditSummary {
  const decay = clamp(input.creditDecay ?? 0.75, 0, 1);
  const threshold = Math.max(0.05, finiteOr(input.deductionThreshold, 0.5));
  const maxCredit = Math.max(0, finiteOr(input.maxCreditPerPrereq, 1));
  const blockedSet = new Set<string>(input.blockedPrereqIds ?? []);
  const bestEdges = new Map<string, { edge: VerifiedPrereqEdge; prereqId: string; higherId: string; weight: number }>();
  for (const edge of input.edges) {
    const w = clamp(edge.weight ?? 1, 0, 1);
    const isForward = edge.kind === 'prereq_of' || edge.kind === 'subskill_of';
    const isEncompasses = edge.kind === 'encompasses';
    if (!edge.verified || (!isForward && !isEncompasses) || !edge.fromConceptId || !edge.toConceptId || edge.fromConceptId === edge.toConceptId || w <= 0) continue;
    const prereqId = isEncompasses ? edge.toConceptId : edge.fromConceptId;
    const higherId = isEncompasses ? edge.fromConceptId : edge.toConceptId;
    const effW = edge.kind === 'subskill_of' ? round4(w * 0.35) : w;
    const key = `${prereqId}\u0000${higherId}`;
    const prev = bestEdges.get(key);
    if (!prev || effW > prev.weight || (effW === prev.weight && edge.edgeId.localeCompare(prev.edge.edgeId) < 0)) {
      bestEdges.set(key, { edge, prereqId, higherId, weight: effW });
    }
  }
  const byHigher = new Map<string, { edge: VerifiedPrereqEdge; prereqId: string; higherId: string; weight: number }[]>();
  const byPrereq = new Map<string, { edge: VerifiedPrereqEdge; prereqId: string; higherId: string; weight: number }[]>();
  for (const item of [...bestEdges.values()].sort((a, b) => a.prereqId.localeCompare(b.prereqId) || a.edge.edgeId.localeCompare(b.edge.edgeId))) {
    const list = byHigher.get(item.higherId) ?? [];
    list.push(item); byHigher.set(item.higherId, list);
    const revList = byPrereq.get(item.prereqId) ?? [];
    revList.push(item); byPrereq.set(item.prereqId, revList);
  }
  const buckets = new Map<string, { total: number; sources: FireCreditSource[] }>();
  const skippedEvidenceIds: string[] = [];
  const triggeredBlocks = new Set<string>();
  const upwardFailureNotices: FireUpwardFailureNotice[] = [];
  const seenSub = new Set<string>();
  for (const ev of [...input.evidence].sort((a, b) => a.conceptId.localeCompare(b.conceptId) || a.submissionId.localeCompare(b.submissionId))) {
    const subKey = `${ev.submissionId}\u0000${ev.conceptId}`;
    if (seenSub.has(subKey)) continue;
    seenSub.add(subKey);
    // Upward failure penetration notice: independent miss on a prereq raises uncertainty on encompassing higher KCs
    if (ev.outcome === 'incorrect' && ev.helpLevel === 'independent') {
      blockedSet.add(ev.conceptId);
      for (const { edge, higherId } of byPrereq.get(ev.conceptId) ?? []) {
        const prereqLabel = ev.conceptLabel ?? input.conceptLabels?.[ev.conceptId] ?? ev.conceptId;
        const higherLabel = input.conceptLabels?.[higherId] ?? higherId;
        upwardFailureNotices.push({
          prereqConceptId: ev.conceptId, higherConceptId: higherId, submissionId: ev.submissionId, edgeId: edge.edgeId,
          rationale: `底层先修「${prereqLabel}」独立失误，已上行穿透提高高阶节点「${higherLabel}」不确定度并阻断向下核销。`,
        });
      }
      skippedEvidenceIds.push(ev.submissionId);
      continue;
    }
    const steps = [...new Set(ev.stepIds.map(s => s.trim()).filter(Boolean))];
    const speedBlocked = ev.effectiveDurationMs !== undefined && ev.speedGateMs !== undefined && ev.effectiveDurationMs > ev.speedGateMs;
    if (ev.outcome !== 'correct' || ev.helpLevel !== 'independent' || steps.length === 0 || speedBlocked || (ev.scoreNorm !== undefined && (!Number.isFinite(ev.scoreNorm) || ev.scoreNorm < 0.85))) { skippedEvidenceIds.push(ev.submissionId); continue; }
    const targets = byHigher.get(ev.conceptId);
    if (!targets?.length) continue;
    const stepRatio = steps.length / Math.max(steps.length, finiteOr(ev.totalSteps, steps.length));
    const peekMult = ev.referencePeek ? 0.35 : 1;
    for (const { edge, prereqId, weight } of targets) {
      if (blockedSet.has(prereqId)) {
        triggeredBlocks.add(prereqId);
        continue;
      }
      const bucket = buckets.get(prereqId) ?? { total: 0, sources: [] };
      const applied = round4(Math.max(0, Math.min(maxCredit, bucket.total + decay * weight * stepRatio * peekMult) - bucket.total));
      if (applied <= 0) continue;
      bucket.total = round4(Math.min(maxCredit, bucket.total + applied));
      bucket.sources.push({
        submissionId: ev.submissionId,
        edgeId: edge.edgeId,
        edgeKind: edge.kind as FirePropagatingEdgeKind,
        advancedConceptId: ev.conceptId,
        advancedLabel: ev.conceptLabel ?? input.conceptLabels?.[ev.conceptId] ?? ev.conceptId,
        stepIds: steps,
        appliedCredit: applied,
      });
      buckets.set(prereqId, bucket);
    }
  }
  const credits: FirePrereqCredit[] = [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([prereqId, bucket]) => {
    const prereqLabel = input.conceptLabels?.[prereqId] ?? prereqId;
    const savedReviews = Math.min(Math.max(0, Math.floor(finiteOr(input.pendingReviews ? (input.pendingReviews[prereqId] ?? 0) : 1, 0))), Math.floor((bucket.total + 1e-9) / threshold));
    const proofs = bucket.sources.map(s => `「${s.advancedLabel}」独立步骤(${s.stepIds.join('、')})`).join('；');
    const action = savedReviews > 0 ? `抵扣「${prereqLabel}」${savedReviews} 道基础复习` : `为「${prereqLabel}」累计隐式续期信用 ${bucket.total}（暂未抵扣整道复习）`;
    return { prereqConceptId: prereqId, prereqLabel, implicitCredit: bucket.total, savedReviews, beliefEffect: 'implicit_fire', promotesToObserved: false, sources: bucket.sources, rationale: `基于已验证先修边与${proofs}，${action}（仅隐式减负，不替代独立掌握观测）。` };
  });
  const savedReviewCount = credits.reduce((sum, item) => sum + item.savedReviews, 0);
  return {
    savedReviewCount,
    headline: savedReviewCount > 0 ? `今天为你省掉 ${savedReviewCount} 道基础复习` : '今日暂无可抵扣的基础复习',
    credits,
    skippedEvidenceIds,
    ...(triggeredBlocks.size ? { blockedPrereqIds: [...triggeredBlocks].sort() } : {}),
    ...(upwardFailureNotices.length ? { upwardFailureNotices } : {}),
  };
}

/** Project per-edge FIRe implicit freshness badges for graph rendering (`encompasses`/`prereq_of`/`subskill_of` only; never `shares_motif`). */
export function projectFireFreshnessEdges(
  summary: FireCreditSummary,
  edges: readonly VerifiedPrereqEdge[],
): readonly FireFreshnessEdgeProjection[] {
  const edgeById = new Map<string, VerifiedPrereqEdge>();
  for (const edge of edges) {
    if (!edge.verified) continue;
    if (edge.kind !== 'prereq_of' && edge.kind !== 'encompasses' && edge.kind !== 'subskill_of') continue;
    edgeById.set(edge.edgeId, edge);
  }
  const byEdge = new Map<string, { appliedCredit: number; savedReviews: number; prereqId: string; higherId: string }>();
  for (const credit of summary.credits) {
    for (const source of credit.sources) {
      const edge = edgeById.get(source.edgeId);
      if (!edge) continue;
      const cur = byEdge.get(edge.edgeId) ?? {
        appliedCredit: 0,
        savedReviews: 0,
        prereqId: credit.prereqConceptId,
        higherId: source.advancedConceptId,
      };
      cur.appliedCredit = round4(cur.appliedCredit + source.appliedCredit);
      cur.savedReviews = Math.max(cur.savedReviews, credit.savedReviews);
      byEdge.set(edge.edgeId, cur);
    }
  }
  return [...byEdge.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([edgeId, agg]) => {
      const edge = edgeById.get(edgeId)!;
      const kind = edge.kind as FirePropagatingEdgeKind;
      return {
        edgeId,
        kind,
        fromConceptId: edge.fromConceptId,
        toConceptId: edge.toConceptId,
        prereqConceptId: agg.prereqId,
        higherConceptId: agg.higherId,
        appliedCredit: agg.appliedCredit,
        savedReviews: agg.savedReviews,
        promotesToObserved: false,
        badgeLabel: agg.savedReviews > 0
          ? `FIRe 隐式保鲜 +${Math.round(agg.appliedCredit * 100)}%（省 ${agg.savedReviews} 次基础复习）`
          : `FIRe 隐式保鲜 +${Math.round(agg.appliedCredit * 100)}%`,
      };
    });
}
