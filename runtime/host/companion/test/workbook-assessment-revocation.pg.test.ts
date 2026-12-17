import { expect } from 'vitest';
import { factId, type Revision } from '../../../../kernel/src/declarations/ids.ts';
import { relayPending } from '../../../../kernel/src/work/index.ts';
import { workbookTextEvaluator } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { workbookAssessmentPurpose, workbookDraft, workbookPaperType, workbookRubricAssessmentType } from '@mangekyo/module-activity/views/workbook-values';
import { createDefaultWorkbookAssessmentHost } from '../../classroom-workbook/workbook-assessment.ts';
import {
  openWorkbookAssessment, prepareWorkbookRelease, workbookAssessmentSlot,
} from '../../classroom-workbook/workbook-assessment.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { mockProviderSettings, openStudioTestConfig } from './fixtures/studio-config.ts';
import { startMockServer } from './fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { openResearch } from '../../research/research.ts';
import { loadStudioTestModule, studioTestCommands } from './modules.ts';

function writeAssessmentSettings(config: ReturnType<typeof openStudioTestConfig>, origin: string) {
  const settings = mockProviderSettings({ baseUrl: origin + '/v1', model: 'assessment-fixture' });
  config.writeSettings(settings);
  return settings;
}

for (const scenario of ['authorized Python follow-up', 'revoked Python follow-up', 'revoked HTTP retry', 'revoked late score'] as const) {
  studioPgTest(`MAN-17 formal assessment: ${scenario}`, async db => {
    const paperId = factId(stableId('assessment-revocation-paper'));
    const releaseRef = { id: paperId, rev: 1 as Revision };
    const draft = workbookDraft({
      title: '计算', questions: [{ kind: 'rubric', prompt: '计算 6 × 7。', rubric: '检查结果。' }],
    });
    const assessmentRelease = prepareWorkbookRelease({
      items: [{
        itemId: 'q1', promptRef: releaseRef, slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
        criteria: [{
          criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], evaluator: workbookTextEvaluator, maximum: 1,
          missingEvidence: 'insufficient-evidence',
          source: { kind: 'product-rubric', ref: releaseRef, path: '/questions/0/rubric' }, parameters: { routeId: 'assessment' },
        }],
      }],
    }, paperId, draft);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, paperId, workbookPaperType, { ...draft, assessmentRelease, savedAt: new Date().toISOString() },
        ['storage', workbookAssessmentPurpose])));
    const assessment = openWorkbookAssessment(db, createDefaultWorkbookAssessmentHost());
    const workbook = openWorkbook(db, await loadStudioTestModule('activity'), { assessment });
    const [attempt] = (await workbook.submit(paperId, {
      requestId: 'assessment-revocation-attempt', answers: { q1: '42' }, assessmentConsent: ['q1'],
    })).attempts;
    if (!attempt) throw new Error('Expected a queued submission');

    const authorized = scenario === 'authorized Python follow-up';
    const python = authorized || scenario === 'revoked Python follow-up';
    const requests: string[][] = [];
    let revocation: Promise<void> | undefined;
    const provider = await startMockServer(async (_req, res, raw) => {
      const { messages } = JSON.parse(raw) as { messages: { role: string }[] };
      requests.push(messages.map(message => message.role));
      if (requests.length === 1 && !authorized) {
        revocation = mutateFactAccess(db, attempt.id, { purpose: ['storage'], bumpEpoch: true });
        await revocation;
      }
      if (requests.length === 1 && scenario === 'revoked HTTP retry') {
        res.writeHead(503, { 'retry-after': '0' }).end();
        return;
      }
      const toolUse = requests.length === 1 && python;
      const delta = toolUse ? { tool_calls: [{ index: 0, id: 'calc', type: 'function',
        function: { name: 'python_check', arguments: JSON.stringify({ expression: '6 * 7 == 42' }) } }] }
        : { content: JSON.stringify({ verdict: 'correct', checks: [{
          criterion: '结果', status: 'correct', reference: '42', quote: '42', earned: 1, possible: 1,
        }] }) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
        'data: ' + JSON.stringify({ model: 'assessment-fixture', choices: [{ delta, finish_reason: toolUse ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n',
      );
    });
    const config = openStudioTestConfig('mangekyo-formal-assessment-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
    try {
      const settings = writeAssessmentSettings(config, provider.origin);
      const { id, baseUrl, protocol, credentialRevision } = settings.providers[0]!;
      config.writeAccess({ version: 1, routes: { [id]: { enabled: true, baseUrl, protocol, credentialRevision, revision: 'assessment-grant' } } });
      await relayPending(db, ref => assessment.execute(ref));
      expect(requests).toEqual(authorized ? [['system', 'user'], ['system', 'user', 'assistant', 'tool']] : [['system', 'user']]);
      if (!authorized) expect(revocation).toBeDefined();
      const detail = await workbook.get(paperId);
      expect(detail.attempts[0]?.formalAssessment).toMatchObject({ state: authorized ? 'complete' : 'blocked' });
      const { rowCount } = await db.query(
        `SELECT id FROM derivations WHERE learner_id=$1 AND slot_type=$2 AND effective_tick IS NOT NULL`,
        [studioLearner, workbookAssessmentSlot],
      );
      expect(rowCount).toBe(authorized ? 1 : 0);
    } finally {
      config.close();
      await provider.close();
    }
  });
}

studioPgTest('MAN-17 manual rubric checks attempt access before retrying a 503', async db => {
  const paperId = factId(stableId('manual-retry-paper'));
  const draft = workbookDraft({ title: '手动批改', questions: [{ kind: 'rubric', prompt: '计算 6 × 7。', rubric: '检查结果。' }] });
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, paperId, workbookPaperType,
    { ...draft, savedAt: new Date().toISOString() }, ['storage'])));
  const workbook = openWorkbook(db, await loadStudioTestModule('activity'));
  const [attempt] = (await workbook.submit(paperId, {
    requestId: 'manual-rubric-attempt', answers: { q1: '42' }, assessmentConsent: [],
  })).attempts;
  if (!attempt) throw new Error('Expected a manual rubric attempt');
  let requests = 0;
  const provider = await startMockServer(async (_req, response) => {
    if (++requests === 1) await mutateFactAccess(db, attempt.id, { purpose: ['storage'], bumpEpoch: true });
    response.writeHead(503, { 'retry-after': '0' }).end();
  });
  const config = openStudioTestConfig('mangekyo-manual-retry-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  try {
    const { model, baseUrl, protocol, reasoningEffort, activeProviderId: providerId } = writeAssessmentSettings(config, provider.origin);
    await expect(workbook.assess(paperId, attempt.id, { questionId: 'q1', requestId: 'manual-rubric-score',
      route: { model, baseUrl, protocol, reasoningEffort, providerId }, providerBaseUrl: baseUrl,
      consent: 'send-question-answer-rubric' })).rejects.toThrow();
    expect(requests).toBe(1);
    const { rows } = await db.query('SELECT id FROM derivations WHERE learner_id=$1 AND slot_type=$2 AND effective_tick IS NOT NULL', [studioLearner, workbookRubricAssessmentType]);
    expect(rows).toHaveLength(0);
  } finally { config.close(); await provider.close(); }
});

studioPgTest('MAN-279 同卷两题模型请求重叠，独立写回且不修改作答版本', async db => {
  const workbook = openWorkbook(db, await loadStudioTestModule('activity'));
  const paper = await workbook.save({
    requestId: 'parallel-paper', title: '手动批改',
    questions: ['6 × 7', '7 × 6'].map(prompt => ({ kind: 'rubric', prompt, rubric: '检查结果。' })),
  });
  const [attempt] = (await workbook.submit(paper.id, {
    requestId: 'parallel-attempt', answers: { q1: '42', q2: '42' }, assessmentConsent: [],
  })).attempts;
  if (!attempt) throw new Error('Expected a manual rubric attempt');
  const barrier = Promise.withResolvers<boolean>();
  let requests = 0;
  const provider = await startMockServer(async (_req, response) => {
    requests++;
    if (requests === 2) barrier.resolve(true);
    await barrier.promise;
    const delta = { content: JSON.stringify({ verdict: 'correct', checks: [{
      criterion: '结果', status: 'correct', reference: '42', quote: '42', earned: 1, possible: 1,
    }] }) };
    const chunk = { model: 'assessment-fixture', choices: [{ delta, finish_reason: 'stop' }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  const config = openStudioTestConfig('mangekyo-parallel-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  const timer = setTimeout(() => barrier.resolve(false), 5000);
  try {
    const { model, baseUrl, protocol, reasoningEffort, activeProviderId: providerId } = writeAssessmentSettings(config, provider.origin);
    await Promise.all(['q1', 'q2'].map(questionId => workbook.assess(paper.id, attempt.id, {
      questionId, requestId: 'parallel-' + questionId, providerBaseUrl: baseUrl, consent: 'send-question-answer-rubric',
      route: { model, baseUrl, protocol, reasoningEffort, providerId },
    })));
    expect(await barrier.promise).toBe(true);
    expect(requests).toBe(2);
    const [graded] = (await workbook.get(paper.id)).attempts;
    expect(graded?.rev).toBe(attempt.rev);
    expect(graded?.assessments.map(a => [a.questionId, a.verdict]).sort()).toEqual([['q1', 'correct'], ['q2', 'correct']]);
  } finally {
    clearTimeout(timer);
    barrier.resolve(false);
    config.close();
    await provider.close();
  }
});

studioPgTest('MAN-562 只有明确拒单可换代，重试再次限流后重放仍复用原回执', async db => {
  const workbook = openWorkbook(db, await loadStudioTestModule('activity'));
  const paper = await workbook.save({
    requestId: 'refusal-paper', title: '批改', questions: [
      { kind: 'rubric', prompt: '计算', rubric: '核对' }, { kind: 'rubric', prompt: '验算', rubric: '核对' },
    ],
  });
  const { attempts: [attempt] } = await workbook.submit(paper.id, {
    requestId: 'refusal-attempt', answers: { q1: '42', q2: '42' }, assessmentConsent: [],
  });
  let calls = 0;
  const provider = await startMockServer((_, res) => {
    calls++;
    if (calls <= 2) res.writeHead(429).end();
    else if (calls === 3) res.writeHead(503).end('insufficient_quota');
    else {
      const checks = [{ criterion: '结果', status: 'correct', reference: '42', quote: '42', earned: 1, possible: 1 }];
      const delta = { content: JSON.stringify({ verdict: 'correct', checks }) };
      const chunk = { model: 'assessment-fixture', choices: [{ delta, finish_reason: 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
    }
  });
  const config = openStudioTestConfig('rubric-refusal-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  try {
    const { model, baseUrl, protocol, reasoningEffort, activeProviderId: providerId } = writeAssessmentSettings(config, provider.origin);
    const grade = (questionId: string, requestId: string) => workbook.assess(paper.id, attempt!.id, {
      questionId, requestId, providerBaseUrl: baseUrl, consent: 'send-question-answer-rubric',
      route: { model, baseUrl, protocol, reasoningEffort, providerId },
    });
    for (const id of ['first-send', 'first-retry', 'first-retry', 'first-send']) {
      await expect(grade('q1', id)).rejects.toMatchObject({ responseCode: 'grading_rate_limit' });
    }
    for (const id of ['other-send', 'other-retry']) {
      await expect(grade('q2', id)).rejects.toMatchObject({ responseCode: 'grading_unknown' });
    }
    const result = await grade('q1', 'last-retry');
    expect(result.attempts[0]?.assessments).toMatchObject([{ questionId: 'q1', verdict: 'correct' }]);
    expect(calls).toBe(4);
  } finally { config.close(); await provider.close(); }
});

studioPgTest('MAN-591 独立与关联作答仅确认后可重批，暂缓、换账号和收窄再授权均不重发', async db => {
  const activity = await loadStudioTestModule('activity');
  const workbook = openWorkbook(db, activity);
  const companion = await loadStudioTestModule('companion');
  const research = openResearch(db, activity, companion);
  const { send } = studioTestCommands(db, [companion], 'retry', 'storage');
  const question = { id: 'q1', kind: 'rubric', prompt: '计算', rubric: '核对' };
  const independent = await workbook.save({ requestId: 'retry-paper', title: '批改', questions: [question] });
  const materialId = stableId('retry-material');
  const sourceQuestionRef = { id: stableId('retry-source'), rev: 1 };
  const upstream = { id: stableId('retry-upstream'), type: 'activity.textMaterial', rev: 1, epoch: '0' };
  const source = { id: stableId('retry-shared'), type: 'content.asset', rev: 1, epoch: '0' };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const id of [materialId, upstream.id]) {
      await seedStudioFact(tx, tick, id, upstream.type, { title: '材料', text: 'A' }, ['storage']);
    }
    await seedStudioFact(tx, tick, source.id, source.type, {
      kind: 'capture', title: '共享材料', blocks: [], basis: [upstream],
    }, ['storage']);
    await seedStudioFact(tx, tick, sourceQuestionRef.id, 'activity.workspaceEntry', {
      kind: 'question', title: '习题', body: question.prompt, rubric: question.rubric, basis: [],
    }, ['storage']);
  }));
  const sharedMaterials = [{ source, pieces: [{ text: 'A' }] }];
  const linked = await workbook.save({
    requestId: 'linked-paper', title: '关联批改', materialId, questions: [{ ...question, sourceQuestionRef, sharedMaterials }],
  });
  const hold = (target: string, held: boolean) => send('companion.setMemoryHold', target + held, { target, held });
  let calls = 0, outcome = 'pending', model = 'assessment-fixture';
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const provider = await startMockServer(async (_, res) => {
    calls++;
    if (outcome === 'rate') return void res.writeHead(429).end();
    if (outcome === 'race') {
      started.resolve();
      await release.promise;
    }
    const verdict = outcome === 'race' ? 'incorrect' : 'correct';
    const checks = [{ criterion: '结果', status: verdict, reference: '核对', quote: '42' }];
    const delta = { content: outcome === 'pending' ? '{}' : JSON.stringify({ verdict, checks }) };
    const chunk = { model, choices: [{ delta, finish_reason: 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  const config = openStudioTestConfig('retry-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  try {
    for (const mode of ['grant', 'same', 'model', 'both', 'rate', 'revoked', 'linked', 'linked-rate']) {
      const paper = mode.startsWith('linked') ? linked : independent;
      model = 'assessment-fixture';
      const start = calls;
      const [attempt] = (await workbook.submit(paper.id, {
        requestId: 'attempt-' + mode, answers: { q1: '42' }, assessmentConsent: [],
      })).attempts;
      const id = attempt!.id;
      const allow = (revision: number, allowed: boolean) =>
        research.allow(paper.id, id, { requestId: 'grant-' + mode + '-' + revision, revision, allowed });
      let settings = writeAssessmentSettings(config, provider.origin);
      const grade = (requestId: string, confirmed = true) => workbook.assess(paper.id, id, {
        requestId: 'grade-' + requestId, questionId: 'q1', consent: 'send-question-answer-rubric', providerBaseUrl: settings.baseUrl,
        ...(confirmed && { route: { ...settings.tasks.assessment, baseUrl: settings.baseUrl, protocol: settings.protocol } }),
      });
      const grades = async () => (await workbook.get(paper.id)).attempts.find(a => a.id === id)?.assessments;
      outcome = mode === 'rate' || mode === 'linked-rate' ? 'rate' : 'pending';
      if (outcome === 'rate') await expect(grade('initial')).rejects.toMatchObject({ status: 429 });
      else {
        await grade('initial');
        expect(await grades()).toMatchObject([{ verdict: 'pending' }]);
      }
      const testHold = mode === 'grant' || mode === 'linked';
      if (testHold) await hold(id, true);
      if (mode !== 'same' && mode !== 'model') await allow(1, true);
      if (testHold) {
        await expect(grade('held-attempt')).rejects.toMatchObject({ status: 403 });
        expect(calls - start).toBe(1);
        await hold(id, false);
      }
      if (mode === 'revoked') {
        await allow(2, false);
        await allow(3, true);
        await expect(grade('blocked')).rejects.toMatchObject({ responseCode: 'grading_unknown' });
        expect(calls - start).toBe(1);
        continue;
      }
      if (mode === 'model' || mode === 'both') {
        model = 'replacement';
        settings = mockProviderSettings({ baseUrl: settings.baseUrl, model });
        config.writeSettings(settings);
      }
      const correct = () => workbook.correct(paper.id, id, { attemptRev: 2, itemId: 'q1', answer: '43' }, '0');
      if (mode === 'grant') {
        await expect(correct()).rejects.toMatchObject({ status: 403 });
        await expect(grade('initial')).rejects.toMatchObject({ status: 409 });
      }
      if (mode === 'linked') {
        // The current command only offers holds for certain types. Existing source holds still apply.
        for (const target of [paper.id, materialId, sourceQuestionRef.id, source.id, upstream.id]) {
          const marker = stableId('memory-hold', target);
          await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
            seedStudioFact(tx, tick, marker, 'companion.memoryHold', { target, held: true }, ['storage'])));
          await expect(grade('held-' + target)).rejects.toMatchObject({ status: 403 });
          expect(calls - start).toBe(1);
          await mutateFactAccess(db, marker, { retract: true });
        }
      }
      if (mode === 'grant' || mode === 'rate' || paper === linked) {
        const original = settings;
        settings = mockProviderSettings({ baseUrl: original.baseUrl, credentialRevision: 'different-account' });
        config.writeSettings(settings);
        await expect(grade('redirect')).rejects.toMatchObject({ responseCode: 'grading_unknown' });
        settings = original;
        config.writeSettings(settings);
      }
      outcome = mode === 'grant' ? 'race' : 'success';
      await expect(grade('unconfirmed', false)).rejects.toMatchObject({ status: 409 });
      expect(calls - start).toBe(1);
      const retry = grade('retry');
      if (mode === 'grant') {
        await started.promise;
        try { await expect(grade('competing')).rejects.toMatchObject({ responseCode: 'grading_unknown' }); }
        finally { release.resolve(); }
      }
      await retry;
      await grade('retry');
      await grade('after-success');
      expect(await grades()).toMatchObject([{ verdict: mode === 'grant' ? 'incorrect' : 'correct' }]);
      if (mode === 'grant') await correct();
      expect(calls - start).toBe(2);
    }
  } finally { config.close(); await provider.close(); }
});
