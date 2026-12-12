import {
  createCommandReadContext, createPropagationHooks, derivationId, factId, isRecord, readable, readEffectiveDerivation,
  readLearnerClock, revalidateManifest, stableId, storeSettledValue,
  type DbTransaction, type DerivationId, type EvidenceFactRefV2, type FactId, type Manifest,
  type ManifestInput, type ModelCompetitionOutputV1, type Revision, type Tick,
} from '@mangekyo/kernel';
import { isModelCompetitionOutput, modelCompetitionDeriver, modelCompetitionType } from './model-competition.ts';

export { modelCompetitionDeriver, modelCompetitionType };
export const MODEL_COMPETITION_LN3 = Math.log(3);
const SPRT_THRESHOLD = 2 * MODEL_COMPETITION_LN3;
const SPRT_EPSILON = 1e-9;

export type LoadTier = 'low_load' | 'high_load';
export type EvidenceZone = 'camouflage' | 'bifurcation';
export type ModelCompetitionLoadStatus = 'unknown' | 'suppressed_low_load' | 'relapsed_under_load' | 'inhibited_under_load';

export type ModelCompetitionAttemptSample = {
  readonly attemptId: FactId; readonly attemptRev: Revision; readonly itemId: string; readonly submittedAt?: string;
  readonly verdict: 'correct' | 'partial' | 'incorrect'; readonly independent: boolean;
  readonly signature?: string; readonly signatureLabel?: string; readonly zone?: EvidenceZone; readonly loadTier?: LoadTier;
  readonly timed?: boolean; readonly isExam?: boolean; readonly mixedConcepts?: boolean;
  readonly questionCount?: number; readonly durationMs?: number; readonly errorStage?: string;
  readonly distractorMatchesModel?: boolean;
};

export type ModelCompetitionView = {
  readonly state: 'observed' | 'unknown'; readonly loadStatus: ModelCompetitionLoadStatus;
  readonly competingModels: ModelCompetitionOutputV1['competing_models'];
  readonly activeModel?: ModelCompetitionOutputV1['competing_models'][number];
  readonly camouflageZone: boolean; readonly lowLoadPasses: number; readonly highLoadPasses: number;
  readonly evidenceRefs: readonly EvidenceFactRefV2[]; readonly quietNotice: string; readonly neverProactiveProbe: true;
};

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

export type ModelCompetitionAttemptRef = {
  readonly id: FactId; readonly rev?: Revision; readonly itemIds?: readonly string[];
  readonly independentByItem?: Readonly<Record<string, boolean>>;
  readonly signatureByItem?: Readonly<Record<string, { readonly signature: string; readonly label?: string }>>;
  readonly zoneByItem?: Readonly<Record<string, EvidenceZone>>;
  readonly loadTier?: LoadTier | 'low' | 'high';
};
export type ModelCompetitionGatherKey = { readonly conceptId: string; readonly attemptRefs?: readonly ModelCompetitionAttemptRef[] };
export type ModelCompetitionGatherData = { readonly conceptId: string; readonly samples: readonly ModelCompetitionAttemptSample[] };

const WORKBOOK_ATTEMPT_TYPE = 'activity.workbookAttempt';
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

/** Gather authorized attempts, run `learner/model-competition@1`, and commit the effective slot. */
export async function deriveModelCompetitionSlot(
  tx: DbTransaction, tick: Tick, key: ModelCompetitionGatherKey, options?: { readonly purpose?: string },
): Promise<{ readonly derivationId: DerivationId; readonly value: ModelCompetitionOutputV1 } | null> {
  const authPurpose = options?.purpose ?? 'storage';
  const inputs: ManifestInput[] = [];
  const seen = new Set<string>();
  const read = createCommandReadContext(tx, authPurpose, {
    onRead(w) {
      if (w.kind !== 'fact') return;
      const dedup = `${w.mode}:${w.snapshot.ref.id}:${w.snapshot.ref.rev}:${w.snapshot.accessEpoch}`;
      if (seen.has(dedup)) return;
      seen.add(dedup);
      inputs.push({ kind: 'fact', mode: w.mode, id: w.snapshot.ref.id, rev: w.snapshot.ref.rev, accessEpoch: w.snapshot.accessEpoch });
    },
  });
  const gatherTick = await readLearnerClock(tx);
  const samples: ModelCompetitionAttemptSample[] = [];
  for (const ref of key.attemptRefs ?? []) {
    const id = factId(ref.id);
    const snap = await readable(() => read.fact(id, ref.rev ? { mode: 'pinned', rev: ref.rev } : { mode: 'following' }));
    if (!snap || snap.type !== WORKBOOK_ATTEMPT_TYPE) continue;
    samples.push(...extractModelCompetitionSamples(snap.ref.id, snap.ref.rev, snap.value, ref));
  }
  const value = computeModelCompetition(samples);
  const manifest: Manifest = { version: 1, learner: tx.learner, purpose: authPurpose, gatherTick, inputs };
  const valid = await revalidateManifest(tx, manifest);
  if (valid.kind !== 'valid' || valid.freshness !== 'current') return null;
  const current = await readEffectiveDerivation(tx, { slotType: modelCompetitionType, slotKey: key.conceptId, requireCurrent: true });
  const id = derivationId(stableId('learner/model-competition', '1', authPurpose, key.conceptId, tick));
  await storeSettledValue(tx, tick, {
    kind: 'publish', previous: current ? derivationId(current.id) : null, slotType: modelCompetitionType,
    key: key.conceptId, id, deriver: modelCompetitionDeriver, scope: { conceptId: key.conceptId }, value, manifest,
  }, createPropagationHooks([]));
  return { derivationId: id, value };
}
