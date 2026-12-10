import {
  defineDeriver, factId, readable, type GatherContext, type ModelCompetitionOutputV1,
} from '@mangekyo/kernel';
import { modelCompetitionType } from '../views/model-competition.ts';
import {
  computeModelCompetition, extractModelCompetitionSamples,
  type ModelCompetitionAttemptRef, type ModelCompetitionAttemptSample,
  type ModelCompetitionGatherData, type ModelCompetitionGatherKey,
} from '../views/model-competition-engine.ts';

export type { ModelCompetitionAttemptRef, ModelCompetitionGatherData, ModelCompetitionGatherKey };

const WORKBOOK_ATTEMPT_TYPE = 'activity.workbookAttempt';

/** Passive, quiet competing mental model deriver (`learner/model-competition@1`). */
export default defineDeriver<ModelCompetitionGatherKey, ModelCompetitionGatherData, ModelCompetitionOutputV1>({
  name: 'learner/model-competition',
  version: '1',
  slot: modelCompetitionType,
  async gather(ctx: GatherContext, key: ModelCompetitionGatherKey) {
    const samples: ModelCompetitionAttemptSample[] = [];
    for (const ref of key.attemptRefs ?? []) {
      const id = factId(ref.id);
      const snap = await readable(() => ctx.read.fact(id, ref.rev ? { mode: 'pinned', rev: ref.rev } : { mode: 'following' }));
      if (!snap || snap.type !== WORKBOOK_ATTEMPT_TYPE) continue;
      samples.push(...extractModelCompetitionSamples(snap.ref.id, snap.ref.rev, snap.value, ref));
    }
    return { kind: 'input', data: { conceptId: key.conceptId, samples }, effects: [] };
  },
  derive: (input: ModelCompetitionGatherData) => ({ kind: 'value', value: computeModelCompetition(input.samples) }),
});
