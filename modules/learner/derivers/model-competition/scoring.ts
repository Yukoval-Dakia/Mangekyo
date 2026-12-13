import { isRecord, type EvidenceFactRefV2, type FactId, type ModelCompetitionOutputV1, type Revision } from '@mangekyo/kernel';
import type { LoadTier, ModelCompetitionAttemptRef, ModelCompetitionAttemptSample } from '../../views/model-competition-engine.ts';
import { isModelCompetitionOutput } from '../../views/model-competition.ts';

export const MODEL_COMPETITION_LN3 = Math.log(3);
const SPRT_THRESHOLD = 2 * MODEL_COMPETITION_LN3;
const SPRT_EPSILON = 1e-9;

const normalizeSignature = (raw: string | undefined) =>
  raw ? raw.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '_').slice(0, 96) || undefined : undefined;

const classifyLoadTier = (s: ModelCompetitionAttemptSample): LoadTier =>
  s.loadTier === 'high_load' || s.loadTier === 'low_load'
    ? s.loadTier
    : s.isExam || s.timed || s.mixedConcepts || (typeof s.questionCount === 'number' && s.questionCount >= 4)
      ? 'high_load' : 'low_load';

const isCamouflagePass = (s: ModelCompetitionAttemptSample) =>
  s.verdict === 'correct' && (s.zone === 'camouflage' || (s.zone !== 'bifurcation' && !s.distractorMatchesModel));

const sprtStateOf = (llr: number): 'unsupported' | 'plausible' | 'dominant' =>
  llr >= SPRT_THRESHOLD - SPRT_EPSILON ? 'dominant' : llr <= -SPRT_THRESHOLD + SPRT_EPSILON ? 'unsupported' : 'plausible';

function recurringErrorModels(samples: readonly ModelCompetitionAttemptSample[]) {
  const groups = new Map<string, { label: string; attemptIds: Set<FactId>; latestAt: string }>();
  for (const sample of samples) {
    if (!sample.independent || sample.verdict !== 'incorrect') continue;
    const sig = normalizeSignature(sample.signature);
    if (!sig) continue;
    const at = sample.submittedAt ?? '';
    const group = groups.get(sig);
    if (group) {
      group.attemptIds.add(sample.attemptId);
      if (at > group.latestAt) group.latestAt = at;
    } else {
      groups.set(sig, { label: sample.signatureLabel?.trim() || sig, attemptIds: new Set([sample.attemptId]), latestAt: at });
    }
  }
  const qualified = [...groups]
    .filter(([, g]) => g.attemptIds.size >= 2)
    .sort(([, a], [, b]) => b.attemptIds.size - a.attemptIds.size || b.latestAt.localeCompare(a.latestAt))
    .slice(0, 2);
  return new Map(qualified.map(([id, { label }]) => [id, { label, llr: 0, count: 0 }]));
}

function scoreEvidence(models: ReturnType<typeof recurringErrorModels>, sample: ModelCompetitionAttemptSample) {
  const model = models.get(normalizeSignature(sample.signature) ?? '');
  const pass = sample.verdict === 'correct' && !isCamouflagePass(sample);
  if (!pass && (sample.verdict !== 'incorrect' || !model)) return;
  for (const target of model ? [model] : models.values()) {
    target.llr += pass ? -MODEL_COMPETITION_LN3 : MODEL_COMPETITION_LN3;
    target.count++;
  }
  return pass ? 'pass' : 'error';
}

/** Passive bounded 3-tier SPRT computation for `learner/model-competition@1`. */
export function computeModelCompetition(rawSamples: readonly ModelCompetitionAttemptSample[]): ModelCompetitionOutputV1 {
  const samples = [...rawSamples].sort((a, b) =>
    (a.submittedAt ?? '').localeCompare(b.submittedAt ?? '') || a.attemptId.localeCompare(b.attemptId));
  const models = recurringErrorModels(samples);
  const evidence = new Map<string, EvidenceFactRefV2>();
  let hasCamouflageCorrect = false;
  let lowLoadPasses = 0;
  let highLoadPasses = 0;
  let relapsedUnderLoad = false;
  for (const sample of samples) {
    if (isCamouflagePass(sample)) hasCamouflageCorrect = true;
    if (!sample.independent) continue;
    // Without a recurring signature all independent attempts witness the unknown result.
    if (models.size) {
      const result = scoreEvidence(models, sample);
      if (!result) continue;
      const highLoad = classifyLoadTier(sample) === 'high_load';
      if (result === 'error') {
        if (highLoad && lowLoadPasses + highLoadPasses > 0) relapsedUnderLoad = true;
      } else if (highLoad) {
        highLoadPasses++;
        relapsedUnderLoad = false;
      } else {
        lowLoadPasses++;
      }
    }
    const { attemptId: id, attemptRev: rev } = sample;
    evidence.set(`${id}:${rev}`, { id, rev });
  }

  const competingModels = [...models].map(([modelId, model]) => {
    const llr = Math.round(model.llr * 1_000_000) / 1_000_000;
    return {
      model_id: modelId, label: model.label, sprt_state: sprtStateOf(llr),
      log_likelihood_ratio: llr, evidence_count: model.count,
    };
  });

  const relapseState = !relapsedUnderLoad && highLoadPasses > 0 ? 'inhibited_under_load'
    : lowLoadPasses > 0 ? 'suppressed_low_load' : 'unknown';
  const reason = !models.size ? 'insufficient_same_signature_errors' : relapsedUnderLoad ? 'relapsed_under_load' : undefined;
  const output: ModelCompetitionOutputV1 = {
    state: models.size ? 'observed' : 'unknown', competing_models: competingModels, camouflage_zone: hasCamouflageCorrect,
    low_load_passes: lowLoadPasses, high_load_passes: highLoadPasses, relapse_state: relapseState,
    evidence_refs: [...evidence.values()],
    ...(reason ? { reason } : {}),
  };
  if (models.size && !isModelCompetitionOutput(output)) throw new Error('ModelCompetitionOutputV1 contract invariant violated');
  return output;
}

const asVerdict = (v: unknown): 'correct' | 'partial' | 'incorrect' | undefined =>
  v === 'correct' || v === 'partial' || v === 'incorrect' ? v : undefined;

function attemptLoad(data: Record<string, unknown>, tier: ModelCompetitionAttemptRef['loadTier']) {
  const questions = isRecord(data.paper) ? data.paper.questions : undefined;
  const loadTier = tier === 'high' ? 'high_load' : tier === 'low' ? 'low_load' : tier;
  return {
    ...(loadTier ? { loadTier } : {}),
    ...(isRecord(data.pacing) ? { timed: true } : {}),
    ...(Array.isArray(questions) && questions.length ? { questionCount: questions.length } : {}),
    ...(typeof data.effectiveDurationMs === 'number' ? { durationMs: data.effectiveDurationMs } : {}),
  };
}

export function extractModelCompetitionSamples(
  attemptId: FactId, attemptRev: Revision, raw: unknown, ref: ModelCompetitionAttemptRef,
): readonly ModelCompetitionAttemptSample[] {
  if (!isRecord(raw) || !Array.isArray(raw.feedback)) return [];
  const submittedAt = typeof raw.submittedAt === 'string' ? raw.submittedAt : undefined;
  const load = attemptLoad(raw, ref.loadTier);
  const allowed = ref.itemIds?.length ? new Set(ref.itemIds) : undefined;
  const samples: ModelCompetitionAttemptSample[] = [];
  for (const entry of raw.feedback) {
    if (!isRecord(entry) || typeof entry.questionId !== 'string') continue;
    const { questionId: itemId, helpLevel = raw.helpLevel } = entry;
    if (allowed && !allowed.has(itemId)) continue;
    const verdict = asVerdict(entry.result);
    if (!verdict) continue;
    const errorStage = typeof entry.errorStage === 'string' ? entry.errorStage : undefined;
    const mapped = ref.signatureByItem?.[itemId];
    const signature = mapped?.signature ?? (verdict === 'incorrect' && errorStage ? `stage:${errorStage}` : undefined);
    const signatureLabel = mapped?.label ?? (errorStage ? `常见${errorStage}误区` : undefined);
    // Fail-closed: assisted or unverified completions NEVER count as inhibition passes.
    const independent = ref.independentByItem ? ref.independentByItem[itemId] === true : helpLevel === 'independent';
    const zone = ref.zoneByItem?.[itemId];
    samples.push({
      attemptId, attemptRev, itemId, verdict, independent,
      ...(submittedAt ? { submittedAt } : {}), ...(signature ? { signature } : {}),
      ...(signatureLabel ? { signatureLabel } : {}), ...(zone ? { zone } : {}),
      ...load,
      ...(errorStage ? { errorStage } : {}),
    });
  }
  return samples;
}
