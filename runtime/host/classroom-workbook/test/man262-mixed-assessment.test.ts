import { expect, it } from 'vitest';
import { acknowledgeStartedWork, factId, readWork, relayPending, type Revision, type WorkRef } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { readVerificationContext, readyVerification, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { saveLearnerSettings } from '../../core/settings.ts';
import { workbookAppealRoutePack } from '../workbook-appeal.ts';
import { openWorkbookAssessment, workbookAssessmentSlot } from '../workbook-assessment.ts';
import { openWorkbook } from '../workbook.ts';

it('按地址独立判分和评阅，未授权时仍记录客观结果，并对题面隐去私有规则', { timeout: 45_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    const { send } = studioTestCommands(db, [activity, content], 'man262-bank', 'teaching');
    const ref = { id: factId(stableId('man262-mixed')), rev: 1 as Revision, accessEpoch: '0' };
    const selection = { slotId: 'pick', path: '' };
    const first = { slotId: 'explain', path: '/reason' };
    const second = { slotId: 'explain', path: '/example' };
    const rubric = '私有量规甲';
    const gold = '私有正确项';
    const reason = { kind: 'structured', value: { kind: 'selection', ids: ['wrong'] } };
    const mark = (criterionId: string, evaluator: string, address: typeof selection, parameters: unknown) =>
      ({ criterionId, evaluator: { id: evaluator, version: '1' }, maximum: 2, inputs: [address],
        missingEvidence: 'insufficient-evidence', parameters });
    await send('content.saveQuestion', ref.id, {
      id: ref.id, purpose: 'teaching',
      asset: {
        ...simpleQuestionAsset('请选择，并分两处写下理由和例子。'),
        response_schema: [
          { slotId: selection.slotId, schemaVersion: '1', fields: [{ path: selection.path, kind: 'structured' }] },
          { slotId: first.slotId, schemaVersion: '1', fields: [first, second].map(({ path }) => ({ path, kind: 'text' })) },
        ],
        assessment_contract: [
          mark('reason', 'workbook-text-rubric', first, { rubric, routeId: 'reason-v1' }),
          mark('choice', 'set-order-relation', selection, {
            kind: 'selection', expected: [gold], diagnosticRules: [{
              ruleId: 'private-test', when: { answers: [reason] }, errorStage: 'modeling', misconceptionTag: 'wrong-choice',
              feedback: '检查题意。',
            }],
          }),
          mark('example', 'workbook-text-rubric', second, { rubric: '私有量规乙', routeId: 'example-v1' }),
        ],
      },
    });
    const { tick, recheck } = await readVerificationContext(db, studioLearner, ref.id);
    await seedVerification(db, studioLearner, { ...ref, recheck }, tick, 'content/question-verification',
      readyVerification({ ...ref, recheck }, gold), true);
    const routes: [string, string, string][] = [];
    const assessment = openWorkbookAssessment(db, {
      async resolveAssessmentRoute(id) {
        return { id, reserve: async () => true, async score(input, dispatch) {
          return dispatch(async () => {
            routes.push([id, input.answer, input.rubric]);
            return { state: 'scored', reportedModel: 'fixture', feedback: '通过', quote: input.answer, earned: 1 };
          });
        } };
      },
    });
    const workbook = openWorkbook(db, activity, { assessment });
    const paper = await workbook.save({ requestId: 'man262-paper', title: '混排', questions: [{ sourceQuestionRef: ref }] });
    const publicPaper = JSON.stringify(await workbook.get(paper.id));
    for (const secret of [gold, rubric, '私有量规乙', 'diagnosticRules', 'private-test']) expect(publicPaper).not.toContain(secret);
    const rows = [
      { ...selection, value: reason }, { ...first, value: { kind: 'text', value: '文字理由' } },
      { ...second, value: { kind: 'text', value: '文字例子' } },
    ];
    let attemptId: string | undefined;
    for (const consent of [false, true]) {
      await workbook.submit(paper.id, {
        requestId: `man262-${consent}`, answers: { q1: rows }, ...(consent ? { assessmentConsent: ['q1'] } : {}),
      });
      const work: WorkRef[] = [];
      await relayPending(db, async (_, intent) => {
        const started = await acknowledgeStartedWork(db, intent);
        if (started && (await readWork(db, started))?.slotType === workbookAssessmentSlot) work.push(started);
      });
      expect(work).toHaveLength(1);
      await assessment.execute(work[0]!);
      const attempt = (await workbook.get(paper.id)).attempts.find(a => a.requestId === `man262-${consent}`);
      expect(attempt?.formalAssessment).toMatchObject({
        score: consent ? { earned: 2, maximum: 6 } : null,
        result: { outcomes: [
          { criterionId: 'reason', state: consent ? 'scored' : 'blocked' },
          { criterionId: 'choice', state: 'scored', earned: 0, errorStage: 'modeling', misconceptionTag: 'wrong-choice' },
          { criterionId: 'example', state: consent ? 'scored' : 'blocked' },
        ] },
      });
      expect(JSON.stringify(attempt)).not.toContain('diagnosticRules');
      if (consent) attemptId = attempt?.id;
    }
    expect(routes).toEqual([['reason-v1', '文字理由', rubric], ['example-v1', '文字例子', '私有量规乙']]);

    const config = openStudioTestConfig('man262-appeal-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
    const prompts: { answer: string; rubric: string; maximum: number }[] = [];
    const provider = await startMockServer((req, res, raw) => {
      if (req.method === 'HEAD') { res.writeHead(404).end(); return; }
      const input = JSON.parse(JSON.parse(raw).messages.find((m: { role: string }) => m.role === 'user').content);
      prompts.push(input);
      const content = JSON.stringify({ verdict: 'correct', checks: [{
        criterion: '原卷量规', status: 'correct', reference: '复核文字', quote: input.answer, earned: 2, possible: 2,
      }] });
      const chunk = { model: 'appeal-fixture', choices: [{ delta: { content }, finish_reason: 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
        'data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
      );
    });
    const studio = await startStudioHttp(db, { workbook, routePacks: [workbookAppealRoutePack(db)] });
    try {
      await saveLearnerSettings(db, { baseUrl: `${provider.origin}/v1`, apiKey: 'fixture-key', model: 'appeal-fixture', protocol: 'openai' });
      const api = studioJsonApi<Record<string, unknown>>(studio.origin, { strict: true });
      const reviewed = await api('POST', `/api/papers/${paper.id}/attempts/${attemptId}/appeals`, {
        requestId: 'man262-appeal', itemId: 'q1', reason: '请逐项复核。',
      });
      expect(reviewed.body).toMatchObject({ status: 'resolved', resolution: { score: { earned: 4, maximum: 6 } } });
      expect(prompts).toMatchObject([
        { answer: '文字理由', rubric: `总分 2 分\n${rubric}`, maximum: 2 },
        { answer: '文字例子', rubric: '总分 2 分\n私有量规乙', maximum: 2 },
      ]);
      expect(JSON.stringify(prompts)).not.toContain(gold);
    } finally {
      await studio.close();
      await provider.close();
      config.close();
    }
  }, { postgres: false });
});
