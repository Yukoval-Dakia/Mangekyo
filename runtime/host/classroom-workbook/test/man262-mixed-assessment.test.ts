import { expect, it } from 'vitest';
import { acknowledgeStartedWork, factId, readWork, relayPending, type Revision, type WorkRef } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { readVerificationContext, readyVerification, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { readMisconceptions } from '../../knowledge/misconceptions.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { saveLearnerSettings } from '../../core/settings.ts';
import { workbookAppealRoutePack } from '../workbook-appeal.ts';
import { openWorkbookAssessment, workbookAssessmentSlot } from '../workbook-assessment.ts';
import { openWorkbook } from '../workbook.ts';

it('同题离散直判、Fast-Pass 和文字量规按地址处理，并保护私有诊断', { timeout: 45_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    const { send } = studioTestCommands(db, [activity, content], 'man262-bank', 'teaching');
    const ref = { id: factId(stableId('man262-mixed')), rev: 1 as Revision, accessEpoch: '0' };
    const selection = { slotId: 'pick', path: '' };
    const first = { slotId: 'explain', path: '/reason' };
    const second = { slotId: 'explain', path: '/example' };
    const reading = { slotId: 'reading', path: '' };
    const miss = { kind: 'text', value: '250 cm' };
    const rubric = '私有量规甲';
    const gold = '私有正确项';
    const reason = { kind: 'structured', value: { kind: 'selection', ids: ['wrong'] } };
    const mark = (criterionId: string, evaluator: string, address: typeof selection, parameters: unknown) =>
      ({ criterionId, evaluator: { id: evaluator, version: '1' }, maximum: 2, inputs: [address],
        missingEvidence: 'insufficient-evidence', parameters });
    await send('content.saveQuestion', ref.id, {
      id: ref.id, purpose: 'teaching',
      asset: {
        ...simpleQuestionAsset('请选择，填写测量值，并分两处写下理由和例子。'),
        response_schema: [
          { slotId: selection.slotId, schemaVersion: '1', fields: [{ path: selection.path, kind: 'structured' }] },
          { slotId: reading.slotId, schemaVersion: '1', fields: [{ path: reading.path, kind: 'text' }] },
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
          mark('reading', 'numeric-tolerance', reading, {
            expected: 2.5, tolerance: 0.01, unit: 'm', diagnosticRules: [{
              ruleId: 'private-unit-test', when: { answers: [miss] }, errorStage: 'expression',
              misconceptionTag: 'private-unit-tag', feedback: '检查单位是否等价。',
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
        if (id === 'assessment') return null;
        return { id, reserve: async () => true, async score(input, dispatch) {
          return dispatch(async () => {
            routes.push([id, input.answer, input.rubric]);
            return { state: 'scored', reportedModel: 'fixture', feedback: '通过', quote: input.answer, earned: 1 };
          });
        } };
      },
    });
    const workbook = openWorkbook(db, activity, { assessment });
    const conceptId = factId(stableId('man262-concept'));
    const paper = await workbook.save({
      requestId: 'man262-paper', title: '混排', questions: [{ sourceQuestionRef: ref, conceptIds: [conceptId] }],
    });
    const publicPaper = JSON.stringify(await workbook.get(paper.id));
    const secrets = [gold, rubric, '私有量规乙', 'diagnosticRules', 'private-test', 'private-unit-test', 'private-unit-tag'];
    for (const secret of secrets) expect(publicPaper).not.toContain(secret);
    const rows = [
      { ...selection, value: reason }, { ...first, value: { kind: 'text', value: '文字理由' } },
      { ...second, value: { kind: 'text', value: '文字例子' } },
    ];
    let attemptId: string | undefined;
    for (const { id, consent, matched } of [
      { id: 'without-consent', consent: false, matched: false },
      { id: 'full', consent: true, matched: true },
      { id: 'needs-review', consent: true, matched: false },
    ]) {
      await workbook.submit(paper.id, {
        requestId: `man262-${id}`, ...(consent ? { assessmentConsent: ['q1'] } : {}),
        answers: { q1: [...rows, { ...reading, value: matched ? { kind: 'text', value: '2.5 m' } : miss }] },
      });
      const work: WorkRef[] = [];
      await relayPending(db, async (_, intent) => {
        const started = await acknowledgeStartedWork(db, intent);
        if (started && (await readWork(db, started))?.slotType === workbookAssessmentSlot) work.push(started);
      });
      expect(work).toHaveLength(1);
      await assessment.execute(work[0]!);
      const attempt = (await workbook.get(paper.id)).attempts.find(a => a.requestId === `man262-${id}`);
      expect(attempt?.formalAssessment).toMatchObject({
        score: matched ? { earned: 4, maximum: 8 } : null,
        result: { outcomes: [
          { criterionId: 'reason', state: consent ? 'scored' : 'blocked' },
          { criterionId: 'choice', state: 'scored', earned: 0, errorStage: 'modeling', misconceptionTag: 'wrong-choice' },
          matched ? { criterionId: 'reading', state: 'scored', earned: 2 }
            : { criterionId: 'reading', state: 'pending', escalation: { reason: 'fast-pass-miss' } },
          { criterionId: 'example', state: consent ? 'scored' : 'blocked' },
        ] },
      });
      for (const secret of secrets) expect(JSON.stringify(attempt)).not.toContain(secret);
      if (!matched) expect(attempt?.feedback).toMatchObject([{ result: 'pending' }]);
      if (matched) attemptId = attempt?.id;
    }
    const textRoutes = [['reason-v1', '文字理由', rubric], ['example-v1', '文字例子', '私有量规乙']];
    expect(routes).toEqual([...textRoutes, ...textRoutes]);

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
      expect(reviewed.body).toMatchObject({ status: 'resolved', resolution: { score: { earned: 6, maximum: 8 } } });
      expect(prompts).toMatchObject([
        { answer: '文字理由', rubric: `总分 2 分\n${rubric}`, maximum: 2 },
        { answer: '文字例子', rubric: '总分 2 分\n私有量规乙', maximum: 2 },
      ]);
      expect(JSON.stringify(prompts)).not.toContain(gold);
      const causes = () => studioHost(db).snapshot(tx => readMisconceptions(tx, () => true, [conceptId]));
      expect((await causes()).items).toHaveLength(0);
      await workbook.setTeaching(paper.id, attemptId!, { paperRev: 1, attemptRev: 1, enabled: true });
      // The frozen bank release still lacks teaching authorization. A later attempt grant cannot open it.
      expect((await causes()).items).toEqual([]);
    } finally {
      await studio.close();
      await provider.close();
      config.close();
    }
  }, { postgres: false });
});

it('多条无分数量规复核按全部标准汇总结论，不依赖标准顺序', { timeout: 45_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    const { send } = studioTestCommands(db, [activity, content], 'man262-unscored', 'teaching');
    const first = { slotId: 'explain', path: '/a' };
    const second = { slotId: 'explain', path: '/b' };
    const makeQuestion = async (tag: string, verdicts: readonly [string, string]) => {
      const ref = { id: factId(stableId(`man262-unscored-${tag}`)), rev: 1 as Revision, accessEpoch: '0' };
      await send('content.saveQuestion', ref.id, {
        id: ref.id, purpose: 'teaching',
        asset: {
          ...simpleQuestionAsset('请写出两点分析。'),
          response_schema: [{ slotId: 'explain', schemaVersion: '1', fields: [{ path: '/a', kind: 'text' }, { path: '/b', kind: 'text' }] }],
          assessment_contract: [
            {
              criterionId: 'part-a', evaluator: { id: 'workbook-text-rubric', version: '1' }, maximum: null,
              inputs: [first], missingEvidence: 'insufficient-evidence', parameters: { rubric: `量规-${verdicts[0]}`, routeId: 'r-a' },
            },
            {
              criterionId: 'part-b', evaluator: { id: 'workbook-text-rubric', version: '1' }, maximum: null,
              inputs: [second], missingEvidence: 'insufficient-evidence', parameters: { rubric: `量规-${verdicts[1]}`, routeId: 'r-b' },
            },
          ],
        },
      });
      const { tick, recheck } = await readVerificationContext(db, studioLearner, ref.id);
      await seedVerification(db, studioLearner, { ...ref, recheck }, tick, 'content/question-verification',
        readyVerification({ ...ref, recheck }, 'ok'), true);
      return ref;
    };
    const qForward = await makeQuestion('forward', ['correct', 'incorrect']);
    const qReverse = await makeQuestion('reverse', ['incorrect', 'correct']);
    const assessment = openWorkbookAssessment(db, {
      async resolveAssessmentRoute(id) {
        return { id, reserve: async () => true, async score(input, dispatch) {
          return dispatch(async () => ({ state: 'qualitative', reportedModel: 'fixture', feedback: '初始', quote: input.answer }));
        } };
      },
    });
    const workbook = openWorkbook(db, activity, { assessment });
    const paper = await workbook.save({
      requestId: 'man262-unscored-paper', title: '无分数量规',
      questions: [{ sourceQuestionRef: qForward }, { sourceQuestionRef: qReverse }],
    });
    await workbook.submit(paper.id, {
      requestId: 'man262-unscored-attempt', assessmentConsent: ['q1', 'q2'],
      answers: {
        q1: [{ ...first, value: { kind: 'text', value: '回答甲' } }, { ...second, value: { kind: 'text', value: '回答乙' } }],
        q2: [{ ...first, value: { kind: 'text', value: '回答甲' } }, { ...second, value: { kind: 'text', value: '回答乙' } }],
      },
    });
    const work: WorkRef[] = [];
    await relayPending(db, async (_, intent) => {
      const started = await acknowledgeStartedWork(db, intent);
      if (started && (await readWork(db, started))?.slotType === workbookAssessmentSlot) work.push(started);
    });
    for (const ref of work) await assessment.execute(ref);
    const attemptId = (await workbook.get(paper.id)).attempts[0]!.id;
    const config = openStudioTestConfig('man262-unscored-appeal-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
    const provider = await startMockServer((req, res, raw) => {
      if (req.method === 'HEAD') { res.writeHead(404).end(); return; }
      const input = JSON.parse(JSON.parse(raw).messages.find((m: { role: string }) => m.role === 'user').content);
      const verdict = String(input.rubric).includes('量规-correct') ? 'correct' : 'incorrect';
      const content = JSON.stringify({ verdict, checks: [{
        criterion: '原卷量规', status: verdict, reference: '复核', quote: input.answer,
      }] });
      const chunk = { model: 'appeal-fixture', choices: [{ delta: { content }, finish_reason: 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
    });
    const studio = await startStudioHttp(db, { workbook, routePacks: [workbookAppealRoutePack(db)] });
    try {
      await saveLearnerSettings(db, { baseUrl: `${provider.origin}/v1`, apiKey: 'fixture-key', model: 'appeal-fixture', protocol: 'openai' });
      const api = studioJsonApi<Record<string, unknown>>(studio.origin, { strict: true });
      for (const itemId of ['q1', 'q2']) {
        const reviewed = await api('POST', `/api/papers/${paper.id}/attempts/${attemptId}/appeals`, {
          requestId: `man262-unscored-appeal-${itemId}`, itemId, reason: '请按全部无分数量规复核。',
        });
        expect(reviewed.body).toMatchObject({ status: 'resolved', resolution: { verdict: 'partial' } });
      }
    } finally {
      await studio.close();
      await provider.close();
      config.close();
    }
  }, { postgres: false });
});
