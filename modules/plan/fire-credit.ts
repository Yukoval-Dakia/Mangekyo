/** Math Academy style 1-hop FIRe implicit prerequisite review-credit calculator (never promotes to observed). */
export type VerifiedPrereqEdge = {
  readonly edgeId: string; readonly fromConceptId: string; readonly toConceptId: string;
  readonly kind: 'prereq_of' | (string & {}); readonly verified: boolean; readonly weight?: number;
};
export type SynthesisStepEvidence = {
  readonly submissionId: string; readonly conceptId: string; readonly conceptLabel?: string;
  readonly outcome: 'correct' | 'partial' | 'incorrect' | 'unknown';
  readonly helpLevel: 'independent' | 'hinted' | 'solution_seen' | 'unknown';
  readonly stepIds: readonly string[]; readonly totalSteps?: number; readonly scoreNorm?: number;
};
export type FireCreditInput = {
  readonly edges: readonly VerifiedPrereqEdge[]; readonly evidence: readonly SynthesisStepEvidence[];
  readonly conceptLabels?: Readonly<Record<string, string>>; readonly pendingReviews?: Readonly<Record<string, number>>;
  readonly creditDecay?: number; readonly deductionThreshold?: number; readonly maxCreditPerPrereq?: number;
};
export type FireCreditSource = {
  readonly submissionId: string; readonly edgeId: string; readonly advancedConceptId: string;
  readonly advancedLabel: string; readonly stepIds: readonly string[]; readonly appliedCredit: number;
};
export type FirePrereqCredit = {
  readonly prereqConceptId: string; readonly prereqLabel: string; readonly implicitCredit: number; readonly savedReviews: number;
  readonly beliefEffect: 'implicit_fire'; readonly promotesToObserved: false; readonly sources: readonly FireCreditSource[]; readonly rationale: string;
};
export type FireCreditSummary = {
  readonly savedReviewCount: number; readonly headline: string; readonly credits: readonly FirePrereqCredit[]; readonly skippedEvidenceIds: readonly string[];
};
const clamp = (v: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);
const round4 = (v: number) => Math.round(v * 10_000) / 10_000;
const finiteOr = (v: number | undefined, fallback: number) => (v !== undefined && Number.isFinite(v) ? v : fallback);

export function computeFireCredit(input: FireCreditInput): FireCreditSummary {
  const decay = clamp(input.creditDecay ?? 0.75, 0, 1);
  const threshold = Math.max(0.05, finiteOr(input.deductionThreshold, 0.5));
  const maxCredit = Math.max(0, finiteOr(input.maxCreditPerPrereq, 1));
  const bestEdges = new Map<string, { edge: VerifiedPrereqEdge; weight: number }>();
  for (const edge of input.edges) {
    const w = clamp(edge.weight ?? 1, 0, 1);
    if (!edge.verified || edge.kind !== 'prereq_of' || !edge.fromConceptId || !edge.toConceptId || edge.fromConceptId === edge.toConceptId || w <= 0) continue;
    const key = `${edge.fromConceptId}\u0000${edge.toConceptId}`;
    const prev = bestEdges.get(key);
    if (!prev || w > prev.weight || (w === prev.weight && edge.edgeId.localeCompare(prev.edge.edgeId) < 0)) bestEdges.set(key, { edge, weight: w });
  }
  const byTarget = new Map<string, { edge: VerifiedPrereqEdge; weight: number }[]>();
  for (const item of [...bestEdges.values()].sort((a, b) => a.edge.fromConceptId.localeCompare(b.edge.fromConceptId) || a.edge.edgeId.localeCompare(b.edge.edgeId))) {
    const list = byTarget.get(item.edge.toConceptId) ?? [];
    list.push(item); byTarget.set(item.edge.toConceptId, list);
  }
  const buckets = new Map<string, { total: number; sources: FireCreditSource[] }>();
  const skippedEvidenceIds: string[] = [];
  const seenSub = new Set<string>();
  for (const ev of [...input.evidence].sort((a, b) => a.conceptId.localeCompare(b.conceptId) || a.submissionId.localeCompare(b.submissionId))) {
    const subKey = `${ev.submissionId}\u0000${ev.conceptId}`;
    if (seenSub.has(subKey)) continue;
    seenSub.add(subKey);
    const steps = [...new Set(ev.stepIds.map(s => s.trim()).filter(Boolean))];
    if (ev.outcome !== 'correct' || ev.helpLevel !== 'independent' || steps.length === 0 || (ev.scoreNorm !== undefined && (!Number.isFinite(ev.scoreNorm) || ev.scoreNorm < 0.85))) { skippedEvidenceIds.push(ev.submissionId); continue; }
    const targets = byTarget.get(ev.conceptId);
    if (!targets?.length) continue;
    const stepRatio = steps.length / Math.max(steps.length, finiteOr(ev.totalSteps, steps.length));
    for (const { edge, weight } of targets) {
      const bucket = buckets.get(edge.fromConceptId) ?? { total: 0, sources: [] };
      const applied = round4(Math.max(0, Math.min(maxCredit, bucket.total + decay * weight * stepRatio) - bucket.total));
      if (applied <= 0) continue;
      bucket.total = round4(Math.min(maxCredit, bucket.total + applied));
      bucket.sources.push({ submissionId: ev.submissionId, edgeId: edge.edgeId, advancedConceptId: ev.conceptId, advancedLabel: ev.conceptLabel ?? input.conceptLabels?.[ev.conceptId] ?? ev.conceptId, stepIds: steps, appliedCredit: applied });
      buckets.set(edge.fromConceptId, bucket);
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
  return { savedReviewCount, headline: savedReviewCount > 0 ? `今天为你省掉 ${savedReviewCount} 道基础复习` : '今日暂无可抵扣的基础复习', credits, skippedEvidenceIds };
}
