import type { EvidenceFactRefV2, FactId, ModelCompetitionOutputV1, Revision } from '@mangekyo/kernel';
import { isModelCompetitionOutput, modelCompetitionDeriver, modelCompetitionType } from '../model-competition.ts';

export { modelCompetitionDeriver, modelCompetitionType };
export const MODEL_COMPETITION_LN3 = Math.log(3);
const SPRT_THRESHOLD = 2 * MODEL_COMPETITION_LN3;
const SPRT_EPSILON = 1e-9;

export type LoadTier = 'low_load' | 'high_load';
export type EvidenceZone = 'camouflage' | 'bifurcation';
export type ModelCompetitionLoadStatus = 'unknown' | 'suppressed_low_load' | 'relapsed_under_load' | 'inhibited_under_load';

export type ModelCompetitionAttemptSample = {
  readonly attemptId: FactId;
  readonly attemptRev: Revision;
  readonly itemId: string;
  readonly submittedAt?: string;
  readonly verdict: 'correct' | 'partial' | 'incorrect';
  readonly independent: boolean;
  readonly signature?: string;
  readonly signatureLabel?: string;
  readonly zone?: EvidenceZone;
  readonly loadTier?: LoadTier;
  readonly timed?: boolean;
  readonly isExam?: boolean;
  readonly mixedConcepts?: boolean;
  readonly questionCount?: number;
  readonly durationMs?: number;
  readonly errorStage?: string;
  readonly distractorMatchesModel?: boolean;
};

export type ModelCompetitionView = {
  readonly state: 'observed' | 'unknown';
  readonly loadStatus: ModelCompetitionLoadStatus;
  readonly competingModels: ModelCompetitionOutputV1['competing_models'];
  readonly activeModel?: ModelCompetitionOutputV1['competing_models'][number];
  readonly camouflageZone: boolean;
  readonly lowLoadPasses: number;
  readonly highLoadPasses: number;
  readonly evidenceRefs: readonly EvidenceFactRefV2[];
  readonly quietNotice: string;
  readonly neverProactiveProbe: true;
};

const normalizeSignature = (raw: string | undefined) =>
  raw ? raw.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '_').slice(0, 96) || undefined : undefined;

const classifyLoadTier = (s: ModelCompetitionAttemptSample): LoadTier =>
  s.loadTier === 'high_load' || s.loadTier === 'low_load'
    ? s.loadTier
    : s.isExam || s.timed || s.mixedConcepts || (typeof s.questionCount === 'number' && s.questionCount >= 4)
      ? 'high_load' : 'low_load';

const classifyEvidenceZone = (s: ModelCompetitionAttemptSample): EvidenceZone =>
  s.zone === 'camouflage' || s.zone === 'bifurcation'
    ? s.zone
    : (s.verdict === 'incorrect' && Boolean(normalizeSignature(s.signature))) || s.distractorMatchesModel
      ? 'bifurcation' : 'camouflage';

const sprtStateOf = (llr: number): 'unsupported' | 'plausible' | 'dominant' =>
  llr >= SPRT_THRESHOLD - SPRT_EPSILON ? 'dominant' : llr <= -SPRT_THRESHOLD + SPRT_EPSILON ? 'unsupported' : 'plausible';

function dedupeRefs(samples: readonly ModelCompetitionAttemptSample[]): readonly EvidenceFactRefV2[] {
  const seen = new Map<string, EvidenceFactRefV2>();
  for (const s of samples) {
    const key = `${s.attemptId}:${s.attemptRev}`;
    if (!seen.has(key)) seen.set(key, { id: s.attemptId, rev: s.attemptRev });
  }
  return [...seen.values()];
}

/** Passive bounded 3-tier SPRT computation for `learner/model-competition@1`. */
export function computeModelCompetition(rawSamples: readonly ModelCompetitionAttemptSample[]): ModelCompetitionOutputV1 {
  const samples = [...rawSamples].sort((a, b) =>
    (a.submittedAt ?? '').localeCompare(b.submittedAt ?? '') || a.attemptId.localeCompare(b.attemptId));
  const hasCamouflageCorrect = samples.some(s => s.verdict === 'correct' && classifyEvidenceZone(s) === 'camouflage');

  const sigGroups = new Map<string, { label: string; attemptIds: Set<string>; latestAt: string }>();
  for (const sample of samples) {
    if (!sample.independent || sample.verdict !== 'incorrect') continue;
    const sig = normalizeSignature(sample.signature);
    if (!sig) continue;
    const ts = sample.submittedAt ?? '';
    const existing = sigGroups.get(sig);
    if (existing) {
      existing.attemptIds.add(sample.attemptId);
      if (ts > existing.latestAt) existing.latestAt = ts;
      if (!existing.label && sample.signatureLabel) existing.label = sample.signatureLabel.trim();
    } else {
      sigGroups.set(sig, { label: sample.signatureLabel?.trim() || sig, attemptIds: new Set([sample.attemptId]), latestAt: ts });
    }
  }

  const qualified = [...sigGroups.entries()]
    .filter(([, g]) => g.attemptIds.size >= 2)
    .sort((a, b) => (b[1].attemptIds.size - a[1].attemptIds.size) || b[1].latestAt.localeCompare(a[1].latestAt))
    .slice(0, 2);

  if (!qualified.length) {
    return {
      state: 'unknown', competing_models: [], camouflage_zone: hasCamouflageCorrect,
      low_load_passes: 0, high_load_passes: 0, relapse_state: 'unknown',
      evidence_refs: dedupeRefs(samples.filter(s => s.independent)),
      reason: 'insufficient_same_signature_errors',
    };
  }

  const qualifiedIds = new Set(qualified.map(([id]) => id));
  const llrByModel = new Map<string, number>(qualified.map(([id]) => [id, 0]));
  const countByModel = new Map<string, number>(qualified.map(([id]) => [id, 0]));
  let lowLoadPasses = 0;
  let highLoadPasses = 0;
  let relapsedUnderLoad = false;
  let camouflageZoneObserved = hasCamouflageCorrect;
  const usedSamples: ModelCompetitionAttemptSample[] = [];

  for (const sample of samples) {
    if (!sample.independent) continue;
    const zone = classifyEvidenceZone(sample);
    const load = classifyLoadTier(sample);
    const sig = normalizeSignature(sample.signature);
    if (sample.verdict === 'correct' && zone === 'camouflage') {
      camouflageZoneObserved = true;
      continue;
    }
    if (sample.verdict === 'incorrect' && sig && qualifiedIds.has(sig)) {
      llrByModel.set(sig, (llrByModel.get(sig) ?? 0) + MODEL_COMPETITION_LN3);
      countByModel.set(sig, (countByModel.get(sig) ?? 0) + 1);
      usedSamples.push(sample);
      if (load === 'high_load' && (lowLoadPasses >= 1 || highLoadPasses >= 1)) relapsedUnderLoad = true;
    } else if (sample.verdict === 'correct' && zone === 'bifurcation') {
      const targets = sig && qualifiedIds.has(sig) ? [sig] : [...qualifiedIds];
      for (const modelId of targets) {
        llrByModel.set(modelId, (llrByModel.get(modelId) ?? 0) - MODEL_COMPETITION_LN3);
        countByModel.set(modelId, (countByModel.get(modelId) ?? 0) + 1);
      }
      usedSamples.push(sample);
      if (load === 'high_load') { highLoadPasses += 1; relapsedUnderLoad = false; }
      else lowLoadPasses += 1;
    }
  }

  const competingModels = qualified.map(([modelId, group]) => {
    const llr = Math.round((llrByModel.get(modelId) ?? 0) * 1_000_000) / 1_000_000;
    return { model_id: modelId, label: group.label, sprt_state: sprtStateOf(llr), log_likelihood_ratio: llr, evidence_count: countByModel.get(modelId) ?? 0 };
  });

  const relapseState: ModelCompetitionOutputV1['relapse_state'] = relapsedUnderLoad
    ? (lowLoadPasses >= 1 ? 'suppressed_low_load' : 'unknown')
    : highLoadPasses >= 1 ? 'inhibited_under_load' : lowLoadPasses >= 1 ? 'suppressed_low_load' : 'unknown';

  const output: ModelCompetitionOutputV1 = {
    state: 'observed', competing_models: competingModels, camouflage_zone: camouflageZoneObserved,
    low_load_passes: lowLoadPasses, high_load_passes: highLoadPasses, relapse_state: relapseState,
    evidence_refs: dedupeRefs(usedSamples),
    ...(relapsedUnderLoad ? { reason: 'relapsed_under_load' } : {}),
  };
  if (!isModelCompetitionOutput(output)) throw new Error('ModelCompetitionOutputV1 contract invariant violated');
  return output;
}

const QUIET_NOTICE_BY_LOAD: Readonly<Record<ModelCompetitionLoadStatus, string>> = {
  inhibited_under_load: '你在高负荷综合情境下也稳住了新模型，旧直觉已能按住。',
  relapsed_under_load: '常规题里你已经能按住旧直觉，只在限时或综合情境下偶尔回潮。',
  suppressed_low_load: '低负荷练习里已经按住旧直觉，后续自然综合练习时顺手留意一下即可。',
  unknown: '自然作答里同一旧直觉重复出现过多次，复盘时留意触发线索即可。',
};

export function projectModelCompetitionView(output: ModelCompetitionOutputV1): ModelCompetitionView {
  const loadStatus: ModelCompetitionLoadStatus =
    output.reason === 'relapsed_under_load' ? 'relapsed_under_load' : output.relapse_state;
  const activeModel = output.competing_models
    .filter(m => m.sprt_state === 'dominant' || m.sprt_state === 'plausible')
    .sort((a, b) => b.log_likelihood_ratio - a.log_likelihood_ratio)[0];
  return {
    state: output.state,
    loadStatus,
    competingModels: output.competing_models,
    ...(activeModel ? { activeModel } : {}),
    camouflageZone: output.camouflage_zone,
    lowLoadPasses: output.low_load_passes,
    highLoadPasses: output.high_load_passes,
    evidenceRefs: output.evidence_refs,
    quietNotice: output.state === 'observed' && activeModel
      ? QUIET_NOTICE_BY_LOAD[loadStatus]
      : '当前自然作答样本还不足以确认稳定的竞争直觉，先按正常节奏练习即可。',
    neverProactiveProbe: true,
  };
}
