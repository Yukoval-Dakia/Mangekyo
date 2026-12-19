import { isRecord, type EvidenceFactRefV2, type FactId, type ModelCompetitionOutputV1, type Revision } from '@mangekyo/kernel';
import { canonicalErrorStage, formatErrorStageLabel } from '../../views/mastery.ts';
import {
  advanceCompetitionLoad, competitionLoadTier, competitionSignature, type ModelCompetitionAttemptRef, type ModelCompetitionAttemptSample,
} from '../../views/model-competition-engine.ts';
import { isModelCompetitionOutput } from '../../views/model-competition.ts';

const SPRT_THRESHOLD = Math.log(5);

const sprtStateOf = (llr: number): 'unsupported' | 'plausible' | 'dominant' =>
  llr >= SPRT_THRESHOLD ? 'dominant' : llr <= -SPRT_THRESHOLD ? 'unsupported' : 'plausible';

function recurringErrorModels(samples: readonly ModelCompetitionAttemptSample[]) {
  const groups = new Map<string, { label: string; attemptIds: Set<FactId>; latestAt: string }>();
  for (const sample of samples) {
    if (!sample.independent || sample.verdict === 'correct') continue;
    const sig = competitionSignature(sample.signature);
    if (!sig) continue;
    const at = sample.submittedAt ?? '';
    const group = groups.get(sig);
    if (group) {
      group.attemptIds.add(sample.attemptId);
      if (at > group.latestAt) group.latestAt = at;
    } else {
      const stage = formatErrorStageLabel(sample.errorStage ?? (sig.startsWith('stage:') ? sig.slice(6) : null));
      const label = sample.signatureLabel?.trim() || (stage ? `常见${stage}误区` : '反复出现的误区');
      groups.set(sig, { label, attemptIds: new Set([sample.attemptId]), latestAt: at });
    }
  }
  const qualified = [...groups]
    .filter(([, g]) => g.attemptIds.size >= 2)
    .sort(([, a], [, b]) => b.attemptIds.size - a.attemptIds.size || b.latestAt.localeCompare(a.latestAt))
    .slice(0, 2);
  return new Map(qualified.map(([id, { label }]) => [id, { label, llr: 0, count: 0, errors: new Set<string>() }]));
}

/** Sequential evidence for a recurring cause, conditional on prior independent item history. */
export function computeModelCompetition(rawSamples: readonly ModelCompetitionAttemptSample[]): ModelCompetitionOutputV1 {
  const samples = [...rawSamples].sort((a, b) =>
    (a.submittedAt ?? '').localeCompare(b.submittedAt ?? '') || a.attemptId.localeCompare(b.attemptId) ||
    Number(a.verdict === 'correct') - Number(b.verdict === 'correct') || a.itemId.localeCompare(b.itemId));
  const models = recurringErrorModels(samples);
  const evidence = new Map<string, EvidenceFactRefV2>();
  const history = new Map<string, { errors: number; n: number }>();
  const itemPriors = new Map<string, { errors: number; n: number }>();
  let hasCamouflageCorrect = false;
  let relapsedUnderLoad = false;
  let load: ReturnType<typeof advanceCompetitionLoad> = { lowLoadPasses: 0, highLoadPasses: 0, loadStatus: 'unknown' };
  for (const sample of samples) {
    if (!sample.independent) continue;
    if (models.size) {
      const pass = sample.verdict === 'correct';
      const key = sample.questionKey;
      const prior = key ? history.get(key) : undefined;
      if (pass && (sample.zone === 'camouflage' || !key || prior)) {
        hasCamouflageCorrect ||= sample.zone === 'camouflage';
        continue;
      }
      const signature = competitionSignature(sample.signature);
      const model = pass && !signature && models.size === 1 ? [...models.values()][0] : models.get(signature ?? '');
      if (!model) continue;
      const highLoad = competitionLoadTier(sample) === 'high_load';
      // Beta(1,4) / Beta(2,3) difficulty priors. Under the old model error odds rise tenfold.
      // Multiple explanations of the same answer share one pre-answer difficulty estimate.
      const identity = JSON.stringify([sample.attemptId, sample.itemId]);
      const item = itemPriors.get(identity) ?? prior ?? { errors: 0, n: 0 };
      const p = ((highLoad ? 2 : 1) + item.errors) / (5 + item.n);
      const loss = sample.verdict === 'partial' ? 0.5 : 1;
      if (key && !itemPriors.has(identity)) {
        itemPriors.set(identity, item);
        history.set(key, { errors: item.errors + (pass ? 0 : loss), n: item.n + 1 });
      }
      if (pass && (model.errors.size < 2 || model.errors.has(sample.attemptId))) continue;
      if (!pass) model.errors.add(sample.attemptId);
      const llr = (pass ? 0 : Math.log(10)) - Math.log1p(9 * p);
      // Cap prior odds so a long-resolved or long-standing pattern can change again.
      model.llr = Math.max(-3, Math.min(3, model.llr)) + llr * (pass ? 1 : loss / (1 + item.n));
      model.count++;
      if (models.size === 1) {
        const next = advanceCompetitionLoad(load, pass ? 'pass' : 'error', highLoad);
        if (!pass && next.loadStatus === 'relapsed_under_load') relapsedUnderLoad = true;
        load = pass ? next : { lowLoadPasses: 0, highLoadPasses: 0, loadStatus: 'unknown' };
        if (load.highLoadPasses && sprtStateOf(Math.round(model.llr * 1e6) / 1e6) === 'unsupported') {
          relapsedUnderLoad = false;
        }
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

  const { lowLoadPasses, highLoadPasses } = load;
  const inhibited = highLoadPasses > 0 && competingModels[0]?.sprt_state === 'unsupported';
  const relapseState = inhibited ? 'inhibited_under_load'
    : !relapsedUnderLoad && lowLoadPasses + highLoadPasses > 0 ? 'suppressed_low_load' : 'unknown';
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
  const allowed = ref.itemIds?.length ? new Set(ref.itemIds) : undefined;
  const samples: ModelCompetitionAttemptSample[] = [];
  for (const entry of raw.feedback) {
    if (!isRecord(entry) || typeof entry.questionId !== 'string') continue;
    const { questionId: itemId, helpLevel = raw.helpLevel } = entry;
    if (allowed && !allowed.has(itemId)) continue;
    const verdict = asVerdict(ref.judgments?.[itemId] ?? entry.result);
    if (!verdict) continue;
    const errorStage = canonicalErrorStage(entry.errorStage);
    const mapped = verdict !== 'correct' && ref.signatureByItem?.[itemId];
    const causes = mapped && mapped.length
      ? [...new Map(mapped.map(m => [competitionSignature(m.signature), m])).values()]
      : [verdict === 'incorrect' && errorStage ? { signature: `stage:${errorStage}`, label: undefined } : undefined];
    // Fail-closed: assisted or unverified completions NEVER count as inhibition passes.
    const independent = (!helpLevel || helpLevel === 'independent') &&
      (ref.independentByItem ? ref.independentByItem[itemId] === true : helpLevel === 'independent');
    const questionKey = ref.questionKeys?.[itemId];
    const zone = ref.zoneByItem?.[itemId];
    for (const cause of causes) samples.push({
      attemptId, attemptRev, itemId, verdict, independent,
      ...(questionKey ? { questionKey } : {}),
      ...(submittedAt ? { submittedAt } : {}), ...(cause && { signature: cause.signature }),
      ...(cause?.label && { signatureLabel: cause.label }), ...(zone ? { zone } : {}),
      ...attemptLoad(raw, ref.loadTierByItem?.[itemId] ?? ref.loadTier),
      ...(errorStage ? { errorStage } : {}),
    });
  }
  return samples;
}
