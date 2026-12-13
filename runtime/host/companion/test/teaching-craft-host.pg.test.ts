import { expect, it } from 'vitest';
import { storeSettledValue } from '../../../../kernel/src/derivations/settled-value.ts';
import { derivationId } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import * as skills from '../../../../executors/teaching/teaching-skills.ts';
import { builtInStudyMethodTemplateById as t, instantiateStudyMethodPlan } from '@mangekyo/module-content/views/study-method-template';
import { modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { loadTeachingCraft } from '../teach.ts';
import { stableId, studioLearner } from '../../core/identity.ts';

const ISO = '2026-01-01T00:00:00.000Z', idOf = (ns: string, k: string) => stableId(ns, k);
const ref = (rc: unknown, action = 'remember', sup?: string) => ({ category: 'refusal', authority: 'directive', action, valid_until: null,
  refusal: { goal: 'p', intent_key: 'd', reopen_condition: rc }, ...(sup ? { supersedes: { id: sup } } : {}) });
const seed = async (tx: any, tick: any, id: string, type: string, data: unknown, purpose = ['teaching']) => {
  await tx.insert('facts', { learner_id: studioLearner, id, type, current_rev: 1, created_tick: tick, changed_tick: tick, purpose });
  await tx.insert('fact_revs', { learner_id: studioLearner, fact_id: id, rev: 1, data: JSON.stringify(data), purpose, sticky: false,
    kind: 'value', author: 'learner', command_id: id, tick });
};

it.skipIf(!testDatabaseUrl)('Teaching-Craft-Host safety, refusal & reentry', () => withLearnerDatabase(studioLearner, async db => {
  const slotKey = idOf('tc', 'slot'), sessionId = idOf('tc', 'session'), mat = idOf('tc', 'mat'), post = idOf('tc', 'post');
  const careId = idOf('care-pause', studioLearner), clsId = idOf('classroom', sessionId), oldRef = idOf('tc', 'ref-old');
  const plan = instantiateStudyMethodPlan(t.predict_counterexample_check!, { instanceId: 'tc', instantiatedAtIso: ISO });
  const care = { active: true, scope: 'nudges_and_paid_background', expiresAt: '2999-01-01T00:00:00.000Z' };
  const cls = { topic: 'x', minutes: 20, sessionId, status: 'active', steps: [], plans: [], lastTurnId: sessionId, studyMethodPlan: plan };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seed(tx, tick, careId, 'companion.carePause', care, ['storage']);
    await seed(tx, tick, idOf('tc', 'paper'), 'activity.workbookPaper', { title: '封卷', materialId: mat, savedAt: ISO, questions: [] });
    await seed(tx, tick, post, 'activity.retentionPosttest', { paper: { id: idOf('tc', 'rpaper'), rev: 1 } });
    await seed(tx, tick, clsId, 'activity.classroom', cls);
    await seed(tx, tick, oldRef, 'companion.claim', ref({ kind: 'learner_request' }));
    await seed(tx, tick, idOf('tc', 'ref-exp'), 'companion.claim', ref({ kind: 'at', at: '2020-01-01T00:00:00.000Z' }));
    await seed(tx, tick, idOf('tc', 'old-att'), 'activity.workbookAttempt', { submittedAt: '2020-01-01T00:00:00.000Z' });
  }));
  const read = (referenceIds: readonly string[], historyLength = 0) => db.snapshot({ learner: studioLearner }, tx =>
    loadTeachingCraft(tx, { slotKey, sessionId, classroom: true, carePauseId: careId, classroomId: clsId, referenceIds, historyLength,
      hasCurrentObject: false, hasContextMaterial: false, hasJitRefusal: false, hasJitEvidence: false }));
  const locked = await read([mat]);
  expect({ ...locked, postSealed: (await read([post])).sealedAssessment }).toMatchObject({ carePaused: true, sealedAssessment: true,
    postSealed: true, hasActiveRefusal: true, studyMethodTemplate: { templateId: plan.templateId, version: plan.templateVersion } });
  const merged = skills.inferTeachingCraftSignals({ question: '不知道从哪学，帮我规划路线并直接给答案', override: locked });
  expect(skills.resolveProactivityMode(merged)).toBe('quiet');
  expect(skills.composeCompanionSystemPrompt({ signals: merged }, '')).toContain('封卷评估期');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seed(tx, tick, idOf('tc', 'ref-new'), 'companion.claim', ref({ kind: 'learner_request' }, 'forget', oldRef));
    await tx.query('UPDATE facts SET retracted_rev=1 WHERE learner_id=$1 AND id IN ($2,$3)', [studioLearner, careId, clsId]);
  }));
  expect(await read([])).toEqual({ reentryTriggered: true, coldStartEmpty: false, hasCurrentObject: false, historyTurnCount: 0 });
  expect((await read([], 1)).reentryTriggered).toBeUndefined();

  const conceptId = idOf('tc', 'concept-newton');
  const crystalId = idOf('tc', 'crystal-newton');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seed(tx, tick, conceptId, 'content.asset', { kind: 'concept', title: '牛顿第一定律' });
    const attempts = [1, 2, 3].map(n => idOf('tc', 'attempt-' + n));
    for (const id of attempts) await seed(tx, tick, id, 'activity.workbookAttempt', {
      feedback: [{ questionId: 'q', result: 'incorrect' }],
    });
    await seed(tx, tick, crystalId, 'companion.mistakeCrystal', {
      conceptId, patternKey: 'aristotle', rule: '误把速度当受力',
      sourceRefs: attempts.map(id => ({ id, rev: 1, accessEpoch: '0', itemId: 'q' })),
    });
    await storeSettledValue(
      tx,
      tick,
      {
        slotType: modelCompetitionType,
        key: conceptId,
        id: derivationId(idOf('tc', 'mc-deriv')),
        deriver: 'learner/model-competition@1',
        scope: {},
        value: {
          state: 'observed',
          competing_models: [
            { model_id: 'aristotle', label: '力维持运动旧直觉', sprt_state: 'dominant', log_likelihood_ratio: 2.5, evidence_count: 3 },
          ],
          camouflage_zone: true,
          low_load_passes: 1,
          high_load_passes: 0,
          relapse_state: 'suppressed_low_load',
          evidence_refs: attempts.map(id => ({ id, rev: 1 })),
          reason: 'relapsed_under_load',
        },
        manifest: {
          version: 1,
          learner: studioLearner,
          purpose: 'teaching',
          gatherTick: tick,
          inputs: attempts.map(id => ({
            kind: 'fact', id: id as never, rev: 1 as never, mode: 'following', accessEpoch: '0' as never,
          })),
        },
        kind: 'publish',
        previous: null,
      },
      { async onSlotChanged() {} },
    );
  }));
  const enriched = await read([crystalId], 1);
  expect(enriched).toMatchObject({
    hasCompetingModel: true,
    hasMisconception: true,
    hasOldMistake: true,
    conceptualSurgery: { conceptTitle: '牛顿第一定律' },
  });
}));
