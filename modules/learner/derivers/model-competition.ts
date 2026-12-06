import {
  defineDeriver,
  factId,
  readable,
  type FactId,
  type GatherContext,
  type ModelCompetitionOutputV1,
  type Revision,
} from '@mangekyo/kernel';
import { modelCompetitionType } from '../model-competition.ts';
import {
  computeModelCompetition,
  type EvidenceZone,
  type LoadTier,
  type ModelCompetitionAttemptSample,
} from '../views/model-competition-engine.ts';

export type ModelCompetitionAttemptRef = {
  readonly id: FactId;
  readonly rev?: Revision;
  readonly independentByItem?: Readonly<Record<string, boolean>>;
  readonly signatureByItem?: Readonly<Record<string, { readonly signature: string; readonly label?: string }>>;
  readonly zoneByItem?: Readonly<Record<string, EvidenceZone>>;
  readonly loadTier?: LoadTier;
};

export type ModelCompetitionGatherKey = {
  readonly conceptId: string;
  readonly attemptRefs?: readonly ModelCompetitionAttemptRef[];
};

export type ModelCompetitionGatherData = {
  readonly conceptId: string;
  readonly samples: readonly ModelCompetitionAttemptSample[];
};

const WORKBOOK_ATTEMPT_TYPE = 'activity.workbookAttempt';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseVerdict(value: unknown): 'correct' | 'partial' | 'incorrect' | undefined {
  if (value === 'correct' || value === 'partial' || value === 'incorrect') return value;
  return undefined;
}

function extractSamplesFromAttempt(
  attemptId: FactId,
  attemptRev: Revision,
  raw: unknown,
  ref: ModelCompetitionAttemptRef,
): readonly ModelCompetitionAttemptSample[] {
  const data = asRecord(raw);
  if (!data || !Array.isArray(data.feedback)) return [];
  const paper = asRecord(data.paper);
  const questions = Array.isArray(paper?.questions) ? paper.questions : [];
  const submittedAt = typeof data.submittedAt === 'string' ? data.submittedAt : undefined;
  const durationMs = typeof data.effectiveDurationMs === 'number' ? data.effectiveDurationMs : undefined;
  const timed = Boolean(asRecord(data.pacing));
  const samples: ModelCompetitionAttemptSample[] = [];

  for (const entry of data.feedback) {
    const fb = asRecord(entry);
    if (!fb || typeof fb.questionId !== 'string') continue;
    const verdict = parseVerdict(fb.result);
    if (!verdict) continue;
    const itemId = fb.questionId;
    const errorStage = typeof fb.errorStage === 'string' ? fb.errorStage : undefined;
    const mappedSig = ref.signatureByItem?.[itemId];
    const fallbackSig =
      verdict === 'incorrect' && errorStage ? `stage:${errorStage}` : undefined;
    const signature = mappedSig?.signature ?? fallbackSig;
    const signatureLabel = mappedSig?.label ?? (errorStage ? `常见${errorStage}误区` : undefined);
    // Fail-closed: assisted or unverified completions NEVER count as inhibition passes.
    const independent = ref.independentByItem?.[itemId] === true;
    const zone = ref.zoneByItem?.[itemId];

    samples.push({
      attemptId,
      attemptRev,
      itemId,
      verdict,
      independent,
      ...(submittedAt ? { submittedAt } : {}),
      ...(signature ? { signature } : {}),
      ...(signatureLabel ? { signatureLabel } : {}),
      ...(zone ? { zone } : {}),
      ...(ref.loadTier ? { loadTier: ref.loadTier } : {}),
      ...(timed ? { timed: true } : {}),
      ...(questions.length > 0 ? { questionCount: questions.length } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(errorStage ? { errorStage } : {}),
    });
  }
  return samples;
}

/**
 * Passive, quiet competing mental model deriver (`learner/model-competition@1`).
 * Never schedules proactive probes or modals; only consumes natural attempts.
 */
export default defineDeriver<
  ModelCompetitionGatherKey,
  ModelCompetitionGatherData,
  ModelCompetitionOutputV1
>({
  name: 'learner/model-competition',
  version: '1',
  slot: modelCompetitionType,
  async gather(ctx: GatherContext, key: ModelCompetitionGatherKey) {
    const samples: ModelCompetitionAttemptSample[] = [];
    for (const ref of key.attemptRefs ?? []) {
      const id = factId(ref.id);
      const snap = await readable(() =>
        ctx.read.fact(id, ref.rev ? { mode: 'pinned', rev: ref.rev } : { mode: 'following' }),
      );
      if (!snap || snap.type !== WORKBOOK_ATTEMPT_TYPE) continue;
      samples.push(...extractSamplesFromAttempt(snap.ref.id, snap.ref.rev, snap.value, ref));
    }
    return {
      kind: 'input',
      data: { conceptId: key.conceptId, samples },
      effects: [],
    };
  },
  derive(input: ModelCompetitionGatherData) {
    const value = computeModelCompetition(input.samples);
    return { kind: 'value', value };
  },
});
