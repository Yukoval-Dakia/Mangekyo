import { expect, it } from 'vitest';
import { acknowledgeStartedWork, readWork, relayPending, type Revision, type WorkRef } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { readVerificationContext, readyVerification, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { studioLearner } from '../../core/identity.ts';
import { buildAuthoredQuestionCommands } from '../../knowledge/authoring.ts';
import { openWorkbookAssessment, workbookAssessmentSlot } from '../workbook-assessment.ts';
import { openWorkbook } from '../workbook.ts';

const source = '<State name="v" initial={1}/><Slider bind="v" min={0} max={6}/>' +
  '<Sim bindSlot="trial" bind={["v"]} captureKeys={[]}>' +
  'function onReset(s){s.x=0} function onStep(dt,s){s.x+=dt*s.v} function onDraw(ctx,s){ctx.fillRect(s.x,0,1,1)}</Sim>';
const address = { slotId: 'trial', path: '' };
const params = { mode: 'inputs-only', inputBounds: { v: { min: 0, max: 6 } }, assertions: [{ expression: '2*v==10' }] };
function author(parameters: object, script = source) {
  return buildAuthoredQuestionCommands({
    requestId: 'man265-question', mode: 'concept_gap', witnesses: [], drafts: [{
      prompt: '调整匀速运动速度，使物体两秒移动十米。', answer: '5 m/s', explanation: '路程除以时间。',
      format: 'interactive', mkx: { kind: 'mkx', source: script, fallback: '调节速度并记录参数。' },
      response_schema: [{ slotId: 'trial', schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] }],
      assessment_contract: [{
        criterionId: 'velocity', inputs: [address], evaluator: { id: 'state-predicate', version: '1' },
        maximum: 2, missingEvidence: 'insufficient-evidence', parameters,
      }],
    }],
  });
}

it('MAN-265 refuses invalid generated contracts before returning any persistence command', async () => {
  await expect(author(params, source.replace('trial', 'other'))).rejects.toThrow();
  await expect(author(params, source.replace('s.x=0', 'const score=2'))).rejects.toThrow();
  await expect(author({ ...params, diagnosticRules: Array(9).fill({}) })).rejects.toThrow();
  await expect(author({ ...params, assertions: [{ expression: 'x==10' }] })).rejects.toThrow();
  const snapshot = {
    ...params, mode: 'sim-snapshot', stateFields: { x: 'number' }, invariants: [{ expression: 'x==v*elapsedSec' }],
  };
  await expect(author(snapshot)).rejects.toThrow();
  const capture = source.replace('captureKeys={[]}', 'captureKeys={["x"]}');
  await expect(author({ ...snapshot, invariants: [] }, capture)).rejects.toThrow();
  for (const expression of ['1', 'v>0', 'elapsedSec>=0']) {
    await expect(author({ ...snapshot, invariants: [{ expression }] }, capture)).rejects.toThrow('守恒量须核验仿真终态');
  }
  await expect(author(snapshot, capture)).resolves.toMatchObject({ questions: [{ prompt: expect.any(String) }] });
});

it('MAN-265 persists and releases the public Sim, escalating only a valid miss with bounded inputs', { timeout: 45_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    const { send } = studioTestCommands(db, [activity, content], 'man265', 'teaching');
    const { commands, questions } = await author(params);
    const ref = { id: questions[0]!.id, rev: 1 as Revision, accessEpoch: '0' };
    await send('content.saveQuestion', ref.id, commands[0]!.input);
    const { tick, recheck } = await readVerificationContext(db, studioLearner, ref.id);
    await seedVerification(db, studioLearner, { ...ref, recheck }, tick, 'content/question-verification',
      readyVerification({ ...ref, recheck }, '5 m/s'), true);
    const reviews: unknown[] = [];
    const assessment = openWorkbookAssessment(db, {
      async resolveAssessmentRoute(id) {
        return { id, reserve: async () => true, async score(input, dispatch) {
          reviews.push(input);
          return dispatch(async () => ({
            state: 'scored', reportedModel: 'fixture', feedback: '根据测量过程给分', quote: input.answer, earned: 1,
          }));
        } };
      },
    });
    const workbook = openWorkbook(db, activity, { assessment });
    const paper = await workbook.save({ requestId: 'man265-paper', title: '运动', questions: [{ sourceQuestionRef: ref }] });
    const serialized = JSON.stringify(await workbook.get(paper.id));
    expect(serialized).toContain('captureKeys');
    expect(serialized).not.toMatch(/assertions|inputBounds|assessment_contract|5 m\/s/);
    for (const [v, expected] of [[5, 2], [3, 1], [7, null]] as const) {
      const requestId = 'man265-trial-' + v;
      const sample = { kind: 'sim-snapshot', inputs: { v }, state: { spoof: 10 }, elapsedSec: 2 };
      await workbook.submit(paper.id, {
        requestId, assessmentConsent: ['q1'], answers: { q1: [{ ...address, value: { kind: 'structured', value: sample } }] },
      });
      const work: WorkRef[] = [];
      await relayPending(db, async (_, intent) => {
        const started = await acknowledgeStartedWork(db, intent);
        if (started && (await readWork(db, started))?.slotType === workbookAssessmentSlot) work.push(started);
      });
      expect(work).toHaveLength(1);
      await assessment.execute(work[0]!);
      const attempt = (await workbook.get(paper.id)).attempts.find(a => a.requestId === requestId);
      const outcome = expected === null ? { state: 'ungradable' } : { state: 'scored', earned: expected };
      expect(attempt?.formalAssessment).toMatchObject({ result: { outcomes: [outcome] } });
    }
    expect(reviews).toMatchObject([{ context: {
      escalation: { reason: 'fast-pass-miss' }, itemAnswers: [{ value: { value: { inputs: { v: 3 } } } }],
    } }]);
    expect(JSON.stringify(reviews)).not.toContain('spoof');
  }, { postgres: false });
});
