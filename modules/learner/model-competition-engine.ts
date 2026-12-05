import type { EvidenceFactRefV2, FactId, ModelCompetitionOutputV1, Revision } from '@mangekyo/kernel';
import {
  isModelCompetitionOutput,
  modelCompetitionDeriver,
  modelCompetitionType,
} from './model-competition.ts';

export { modelCompetitionDeriver, modelCompetitionType };

export const MODEL_COMPETITION_LN3 = Math.log(3);
export const MODEL_COMPETITION_THRESHOLD = 2 * MODEL_COMPETITION_LN3;
export const MAX_COMPETING_MODELS = 2;
export const MIN_INDEPENDENT_SIGNATURE_ERRORS = 2;

const SPRT_EPSILON = 1e-9;

export type LoadTier = 'low_load' | 'high_load';
export type EvidenceZone = 'camouflage' | 'bifurcation';
export type ModelCompetitionLoadStatus =
  | 'unknown'
  | 'suppressed_low_load'
  | 'relapsed_under_load'
  | 'inhibited_under_load';

export type ModelCompetitionAttemptSample = {
  readonly attemptId: FactId;
  readonly attemptRev: Revision;
  readonly itemId: string;
  readonly submittedAt?: string;
  readonly verdict: 'correct' | 'partial' | 'incorrect';
  /** True only when no vertical/assisted help was exposed prior to formal submit. */
  readonly independent: boolean;
  /** Canonical error signature (e.g. 'modeling:force_maintains_motion'); required to open a competing model. */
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

function normalizeSignature(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '_').slice(0, 96);
  return cleaned || undefined;
}

function roundLlr(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Observable binary load tier from natural homework/exam/classroom attempt metadata. */
export function classifyLoadTier(sample: ModelCompetitionAttemptSample): LoadTier {
  if (sample.loadTier === 'high_load' || sample.loadTier === 'low_load') {
    return sample.loadTier;
  }
  if (sample.isExam === true || sample.timed === true || sample.mixedConcepts === true) {
    return 'high_load';
  }
  if (typeof sample.questionCount === 'number' && sample.questionCount >= 4) {
    return 'high_load';
  }
  return 'low_load';
}

/**
 * Separates routine camouflage-zone successes (Δ = 0, zero extinction) from
 * diagnostic bifurcation-zone observations.
 */
export function classifyEvidenceZone(sample: ModelCompetitionAttemptSample): EvidenceZone {
  if (sample.zone === 'camouflage' || sample.zone === 'bifurcation') {
    return sample.zone;
  }
  if (sample.verdict === 'incorrect' && normalizeSignature(sample.signature)) {
    return 'bifurcation';
  }
  if (sample.distractorMatchesModel === true) {
    return 'bifurcation';
  }
  return 'camouflage';
}

function sprtStateOf(llr: number): 'unsupported' | 'plausible' | 'dominant' {
  if (llr >= MODEL_COMPETITION_THRESHOLD - SPRT_EPSILON) return 'dominant';
  if (llr <= -MODEL_COMPETITION_THRESHOLD + SPRT_EPSILON) return 'unsupported';
  return 'plausible';
}

function dedupeEvidenceRefs(samples: readonly ModelCompetitionAttemptSample[]): readonly EvidenceFactRefV2[] {
  const seen = new Map<string, EvidenceFactRefV2>();
  for (const s of samples) {
    const key = `${s.attemptId}:${s.attemptRev}`;
    if (!seen.has(key)) {
      seen.set(key, { id: s.attemptId, rev: s.attemptRev });
    }
  }
  return [...seen.values()];
}

function sortChronologically(
  samples: readonly ModelCompetitionAttemptSample[],
): readonly ModelCompetitionAttemptSample[] {
  return [...samples].sort((a, b) => {
    const ta = a.submittedAt ?? '';
    const tb = b.submittedAt ?? '';
    if (ta !== tb) return ta.localeCompare(tb);
    return a.attemptId.localeCompare(b.attemptId);
  });
}

/**
 * Quiet, honest bounded 3-tier SPRT computation for `learner/model-competition@1`.
 *
 * Hard laws:
 * 1. Only opens a competing mental model when >= 2 distinct independent attempts share the same error signature (K <= 2).
 * 2. Camouflage-zone routine correct answers contribute Δ = 0 (zero false extinction).
 * 3. Assisted completions NEVER count as inhibition passes.
 * 4. Emits strictly valid frozen `ModelCompetitionOutputV1` (using `reason: 'relapsed_under_load'` on high-load relapse).
 * 5. Strictly passive: consumes natural attempts only; never emits proactive probes or modals.
 */
export function computeModelCompetition(
  rawSamples: readonly ModelCompetitionAttemptSample[],
): ModelCompetitionOutputV1 {
  const samples = sortChronologically(rawSamples);
  const hasCamouflageCorrect = samples.some(
    s => s.verdict === 'correct' && classifyEvidenceZone(s) === 'camouflage',
  );

  // Step 1: Identify candidate signatures with >= 2 distinct independent wrong attempts.
  const sigGroups = new Map<
    string,
    { label: string; attemptIds: Set<string>; latestAt: string }
  >();
  for (const sample of samples) {
    if (!sample.independent || sample.verdict !== 'incorrect') continue;
    const sig = normalizeSignature(sample.signature);
    if (!sig) continue;
    const existing = sigGroups.get(sig);
    const ts = sample.submittedAt ?? '';
    if (existing) {
      existing.attemptIds.add(sample.attemptId);
      if (ts > existing.latestAt) existing.latestAt = ts;
      if (!existing.label && sample.signatureLabel) existing.label = sample.signatureLabel.trim();
    } else {
      sigGroups.set(sig, {
        label: sample.signatureLabel?.trim() || sig,
        attemptIds: new Set([sample.attemptId]),
        latestAt: ts,
      });
    }
  }

  const qualified = [...sigGroups.entries()]
    .filter(([, group]) => group.attemptIds.size >= MIN_INDEPENDENT_SIGNATURE_ERRORS)
    .sort((a, b) => {
      if (b[1].attemptIds.size !== a[1].attemptIds.size) {
        return b[1].attemptIds.size - a[1].attemptIds.size;
      }
      return b[1].latestAt.localeCompare(a[1].latestAt);
    })
    .slice(0, MAX_COMPETING_MODELS);

  if (qualified.length === 0) {
    return {
      state: 'unknown',
      competing_models: [],
      camouflage_zone: hasCamouflageCorrect,
      low_load_passes: 0,
      high_load_passes: 0,
      relapse_state: 'unknown',
      evidence_refs: dedupeEvidenceRefs(samples.filter(s => s.independent)),
      reason: 'insufficient_same_signature_errors',
    };
  }

  const qualifiedIds = new Set(qualified.map(([id]) => id));
  const llrByModel = new Map<string, number>();
  const countByModel = new Map<string, number>();
  for (const [id] of qualified) {
    llrByModel.set(id, 0);
    countByModel.set(id, 0);
  }

  let lowLoadPasses = 0;
  let highLoadPasses = 0;
  let relapsedUnderLoad = false;
  let camouflageZoneObserved = hasCamouflageCorrect;
  const usedSamples: ModelCompetitionAttemptSample[] = [];

  for (const sample of samples) {
    const zone = classifyEvidenceZone(sample);
    const load = classifyLoadTier(sample);
    const sig = normalizeSignature(sample.signature);

    // Assisted completions never count as inhibition passes or SPRT extinction.
    if (!sample.independent) {
      continue;
    }

    // Camouflage zone routine correct: Δ = 0, zero false extinction!
    if (sample.verdict === 'correct' && zone === 'camouflage') {
      camouflageZoneObserved = true;
      continue;
    }

    // Diagnostic error matching a qualified competing model: Δ = +ln 3.
    if (sample.verdict === 'incorrect' && sig && qualifiedIds.has(sig)) {
      llrByModel.set(sig, (llrByModel.get(sig) ?? 0) + MODEL_COMPETITION_LN3);
      countByModel.set(sig, (countByModel.get(sig) ?? 0) + 1);
      usedSamples.push(sample);
      if (load === 'high_load' && (lowLoadPasses >= 1 || highLoadPasses >= 1)) {
        relapsedUnderLoad = true;
      }
      continue;
    }

    // Independent bifurcation-zone correct: Δ = -ln 3 against active competing models.
    if (sample.verdict === 'correct' && zone === 'bifurcation') {
      const targetModels = sig && qualifiedIds.has(sig) ? [sig] : [...qualifiedIds];
      for (const modelId of targetModels) {
        llrByModel.set(modelId, (llrByModel.get(modelId) ?? 0) - MODEL_COMPETITION_LN3);
        countByModel.set(modelId, (countByModel.get(modelId) ?? 0) + 1);
      }
      usedSamples.push(sample);
      if (load === 'high_load') {
        highLoadPasses += 1;
        relapsedUnderLoad = false;
      } else {
        lowLoadPasses += 1;
      }
    }
  }

  const competingModels = qualified.map(([modelId, group]) => {
    const llr = roundLlr(llrByModel.get(modelId) ?? 0);
    return {
      model_id: modelId,
      label: group.label,
      sprt_state: sprtStateOf(llr),
      log_likelihood_ratio: llr,
      evidence_count: countByModel.get(modelId) ?? 0,
    };
  });

  // Frozen wire contract only accepts 'unknown' | 'suppressed_low_load' | 'inhibited_under_load'.
  // High-load relapse is encoded faithfully with valid `relapse_state` + `reason: 'relapsed_under_load'`.
  let relapseState: ModelCompetitionOutputV1['relapse_state'] = 'unknown';
  let reason: string | undefined;
  if (relapsedUnderLoad) {
    relapseState = lowLoadPasses >= 1 ? 'suppressed_low_load' : 'unknown';
    reason = 'relapsed_under_load';
  } else if (highLoadPasses >= 1) {
    relapseState = 'inhibited_under_load';
  } else if (lowLoadPasses >= 1) {
    relapseState = 'suppressed_low_load';
  }

  const output: ModelCompetitionOutputV1 = {
    state: 'observed',
    competing_models: competingModels,
    camouflage_zone: camouflageZoneObserved,
    low_load_passes: lowLoadPasses,
    high_load_passes: highLoadPasses,
    relapse_state: relapseState,
    evidence_refs: dedupeEvidenceRefs(usedSamples),
    ...(reason ? { reason } : {}),
  };

  if (!isModelCompetitionOutput(output)) {
    throw new Error('ModelCompetitionOutputV1 contract invariant violated');
  }
  return output;
}

/**
 * Pure read-projection for UI and teaching skills.
 * Surfaces `'relapsed_under_load'` cleanly without modifying frozen wire contracts.
 */
export function projectModelCompetitionView(output: ModelCompetitionOutputV1): ModelCompetitionView {
  const loadStatus: ModelCompetitionLoadStatus =
    output.reason === 'relapsed_under_load' ? 'relapsed_under_load' : output.relapse_state;

  const activeCandidates = output.competing_models.filter(
    m => m.sprt_state === 'dominant' || m.sprt_state === 'plausible',
  );
  const activeModel = [...activeCandidates].sort(
    (a, b) => b.log_likelihood_ratio - a.log_likelihood_ratio,
  )[0];

  let quietNotice = '当前自然作答样本还不足以确认稳定的竞争直觉，先按正常节奏练习即可。';
  if (output.state === 'observed' && activeModel) {
    if (loadStatus === 'inhibited_under_load') {
      quietNotice = '你在高负荷综合情境下也稳住了新模型，旧直觉已能按住。';
    } else if (loadStatus === 'relapsed_under_load') {
      quietNotice = '常规题里你已经能按住旧直觉，只在限时或综合情境下偶尔回潮。';
    } else if (loadStatus === 'suppressed_low_load') {
      quietNotice = '低负荷练习里已经按住旧直觉，后续自然综合练习时顺手留意一下即可。';
    } else {
      quietNotice = '自然作答里同一旧直觉重复出现过多次，复盘时留意触发线索即可。';
    }
  }

  return {
    state: output.state,
    loadStatus,
    competingModels: output.competing_models,
    ...(activeModel ? { activeModel } : {}),
    camouflageZone: output.camouflage_zone,
    lowLoadPasses: output.low_load_passes,
    highLoadPasses: output.high_load_passes,
    evidenceRefs: output.evidence_refs,
    quietNotice,
    neverProactiveProbe: true,
  };
}
