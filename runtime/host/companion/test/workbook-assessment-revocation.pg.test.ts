import { expect } from 'vitest';
import {
  commandId, eraseOriginal, factId, listWorkRows, relayPending, type JsonObject, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  workbookAssessmentPurpose, workbookDraft, workbookRubricAssessmentType,
} from '@mangekyo/module-activity/views/workbook-values';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import {
  createDefaultWorkbookAssessmentHost, openWorkbookAssessment, workbookAssessmentSlot,
} from '../../classroom-workbook/workbook-assessment.ts';
import { openWorkbook, workbookRubricAssessmentSlot } from '../../classroom-workbook/workbook.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openResearch } from '../../research/research.ts';
import { startMockServer } from './fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModule, studioTestCommands } from './modules.ts';
import {
  assessmentConfig, formalAssessmentRelease, mockProviderSettings, retryWorkbookFixture, seedAssessmentPaper,
  sseDelta, writeAssessmentSettings,
} from './assessment-harness.ts';

for (const scenario of ['authorized Python follow-up', 'revoked Python follow-up', 'revoked HTTP retry', 'revoked late score'] as const) {
  studioPgTest(`MAN-17 formal assessment: ${scenario}`, async db => {
    const paperId = factId(stableId('assessment-revocation-paper'));
    const draft = workbookDraft({
      title: '计算', questions: [{ kind: 'rubric', prompt: '计算 6 × 7。', rubric: '检查结果。' }],
    });
    const { release: assessmentRelease } = formalAssessmentRelease(paperId, draft);
    await seedAssessmentPaper(db, paperId, { ...draft, assessmentRelease }, ['storage', workbookAssessmentPurpose]);
    const assessment = openWorkbookAssessment(db, createDefaultWorkbookAssessmentHost());
    const workbook = openWorkbook(db, await loadStudioTestModule('activity'), { assessment });
    const [attempt] = (await workbook.submit(paperId, {
      requestId: 'assessment-revocation-attempt', answers: { q1: '42' }, assessmentConsent: ['q1'],
    })).attempts;
    if (!attempt) throw new Error('Expected a queued submission');

    const authorized = scenario === 'authorized Python follow-up';
    const python = authorized || scenario === 'revoked Python follow-up';
    const requests: string[][] = []; let revocation: Promise<void> | undefined;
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
      const delta = toolUse ? {
        tool_calls: [{ index: 0, id: 'calc', type: 'function',
          function: { name: 'python_check', arguments: JSON.stringify({ expression: '6 * 7 == 42' }) } }],
      } : { content: JSON.stringify({ verdict: 'correct', checks: [{
        criterion: '结果', status: 'correct', reference: '42', quote: '42', earned: 1, possible: 1,
      }] }) };
      sseDelta(res, delta, toolUse ? 'tool_calls' : 'stop');
    });
    const config = assessmentConfig('mangekyo-formal-assessment-');
    try {
      const settings = writeAssessmentSettings(config, provider.origin);
      const { id, baseUrl, protocol, credentialRevision } = settings.providers[0]!;
      config.writeAccess({ version: 1, routes: { [id]: { enabled: true, baseUrl, protocol, credentialRevision, revision: 'assessment-grant' } } });
      await relayPending(db, ref => assessment.execute(ref));
      expect(requests).toEqual(authorized ? [['system', 'user'], ['system', 'user', 'assistant', 'tool']] : [['system', 'user']]);
      if (!authorized) expect(revocation).toBeDefined();       const detail = await workbook.get(paperId);
      expect(detail.attempts[0]?.formalAssessment).toMatchObject({ state: authorized ? 'complete' : 'blocked' });
      const { rowCount } = await db.query(
        `SELECT id FROM derivations WHERE learner_id=$1 AND slot_type=$2 AND effective_tick IS NOT NULL`,
        [studioLearner, workbookAssessmentSlot],
      );
      expect(rowCount).toBe(authorized ? 1 : 0);
    } finally {
      config.close();       await provider.close();
    }
  });
}

studioPgTest('MAN-17 manual rubric checks attempt access before retrying a 503', async db => {
  const paperId = factId(stableId('manual-retry-paper'));
  const draft = workbookDraft({ title: '手动批改', questions: [{ kind: 'rubric', prompt: '计算 6 × 7。', rubric: '检查结果。' }] });
  await seedAssessmentPaper(db, paperId, draft, ['storage']);
  const workbook = openWorkbook(db, await loadStudioTestModule('activity'));
  const [attempt] = (await workbook.submit(paperId, {
    requestId: 'manual-rubric-attempt', answers: { q1: '42' }, assessmentConsent: [],
  })).attempts;
  if (!attempt) throw new Error('Expected a manual rubric attempt');
  let requests = 0;
  const provider = await startMockServer(async (_req, response) => {
    if (++requests === 1) await mutateFactAccess(db, attempt.id, { purpose: ['storage'], bumpEpoch: true });
    response.writeHead(503, { 'retry-after': '0' }).end(); });
  const config = assessmentConfig('mangekyo-manual-retry-');
  try {
    const { model, baseUrl, protocol, reasoningEffort, activeProviderId: providerId } = writeAssessmentSettings(config, provider.origin);
    await expect(workbook.assess(paperId, attempt.id, { questionId: 'q1', requestId: 'manual-rubric-score',
      route: { model, baseUrl, protocol, reasoningEffort, providerId }, providerBaseUrl: baseUrl,
      consent: 'send-question-answer-rubric' })).rejects.toThrow();
    expect(requests).toBe(1);
    const { rows } = await db.query(
      'SELECT id FROM derivations WHERE learner_id=$1 AND slot_type=$2 AND effective_tick IS NOT NULL',
      [studioLearner, workbookRubricAssessmentType]);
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
      criterion: '结果', status: 'correct', reference: '42', quote: '42', earned: 1, possible: 1 }] }) };
    sseDelta(response, delta);
  });
  const config = assessmentConfig('mangekyo-parallel-');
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
      { kind: 'rubric', prompt: '计算', rubric: '核对' }, { kind: 'rubric', prompt: '验算', rubric: '核对' }] });
  const { attempts: [attempt] } = await workbook.submit(paper.id, {
    requestId: 'refusal-attempt', answers: { q1: '42', q2: '42' }, assessmentConsent: [] });
  let calls = 0;
  const provider = await startMockServer((_, res) => {
    calls++;
    if (calls <= 2) res.writeHead(429).end();
    else if (calls === 3) res.writeHead(503).end('insufficient_quota');
    else {
      const checks = [{ criterion: '结果', status: 'correct', reference: '42', quote: '42', earned: 1, possible: 1 }];
      sseDelta(res, { content: JSON.stringify({ verdict: 'correct', checks }) });
    }
  });
  const config = assessmentConfig('rubric-refusal-');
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
  const { workbook, research, send, independent, linked, materialId, sourceQuestionRef, source, upstream } =
    await retryWorkbookFixture(db);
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
    sseDelta(res, delta, 'stop', model);
  });
  const config = assessmentConfig('retry-');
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
        ...(confirmed && { route: { ...settings.tasks.assessment, baseUrl: settings.baseUrl,
        protocol: settings.protocol } }),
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

studioPgTest('MAN-623 自动批改在途变更授权与并发边界：安全收尾、单题整卷脱困及保守拒绝', async db => {
  const [activity, companion] = await Promise.all([
    loadStudioTestModule('activity'), loadStudioTestModule('companion'),
  ]);
  const workbook = openWorkbook(db, activity), research = openResearch(db, activity, companion);
  const { send } = studioTestCommands(db, [companion], 'man623', 'storage');
  const writer = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const paper = await workbook.save({
    requestId: 'man623-paper', title: '周测', questions: [
      { kind: 'exact', prompt: '1+1', answers: ['2'] },
      { kind: 'rubric', prompt: '说理甲', rubric: '核对' }, { kind: 'rubric', prompt: '说理乙', rubric: '核对' },
    ],
  });
  let calls = 0, mode: 'ok' | 'drop' | '503' = 'ok', verdict: 'correct' | 'incorrect' = 'incorrect';
  let canary = 'STALE_SECRET', followup = false, holdTarget = 0, model = 'assessment-fixture';
  let arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const provider = await startMockServer(async (_req, res, raw) => {
    calls++;
    const { messages: msgs, model: reqModel } = JSON.parse(raw) as { messages: { role: string }[]; model?: string };
    const served = reqModel ?? model;
    if (followup && !msgs.some(m => m.role === 'tool')) {
      return void sseDelta(res, { tool_calls: [{ index: 0, id: 'c1', type: 'function',
        function: { name: 'python_check', arguments: '{"expression":"6*7==42"}' } }] }, 'tool_calls', served);
    }
    if (holdTarget > 0) {
      if (--holdTarget === 0) arrived.resolve();
      await release.promise;
    }
    if (mode === 'drop') return void res.destroy();
    if (mode === '503') return void res.writeHead(503).end('upstream');
    const checks = [{ criterion: '结果', status: verdict, reference: canary, quote: '42' }];
    sseDelta(res, { content: JSON.stringify({ verdict, checks }) }, 'stop', served);
  });
  const config = assessmentConfig('man623-');
  const writeRoute = (opts: Parameters<typeof mockProviderSettings>[0] = {}) => {
    const s = mockProviderSettings({ baseUrl: provider.origin + '/v1', model, ...opts }), p = s.providers[0]!;
    config.writeSettings(s);
    config.writeAccess({ version: 1, routes: { [p.id]: { enabled: true, baseUrl: p.baseUrl, protocol: p.protocol,
      credentialRevision: p.credentialRevision, revision: 'auto-grant' } } });
    return s;
  };
  let settings = writeRoute();
  const grade = (id: string, q: string, requestId: string, confirmed = true) => workbook.assess(paper.id, id, {
    questionId: q, requestId, consent: 'send-question-answer-rubric', providerBaseUrl: settings.baseUrl,
    accountRevision: settings.providers[0]?.credentialRevision,
    ...(confirmed && { route: {
      ...settings.tasks.assessment, baseUrl: settings.baseUrl, protocol: settings.protocol,
    } }),
  });
  const submit = async (key: string, items: ('q2' | 'q3')[] = ['q3']) => (await workbook.submit(
    paper.id, { requestId: key, answers: { q1: '1', q2: '42', q3: '42' }, assessmentConsent: items },
  )).attempts[0]!;
  const pRev = async () =>
    (await db.query<{ r: number }>('SELECT current_rev AS r FROM facts WHERE id=$1', [paper.id])).rows[0]!.r;
  const setTeach = async (id: string, attemptRev: number, enabled: boolean) =>
    workbook.setTeaching(paper.id, id, { paperRev: await pRev(), attemptRev, enabled });
  const gradesOf = async (id: string) => (await workbook.get(paper.id)).attempts.find(x => x.id === id)?.assessments;
  const fix = (id: string, rev: number, itemId: string) =>
    workbook.correct(paper.id, id, { attemptRev: rev, itemId, answer: itemId === 'q1' ? '2' : '43' }, '0');
  const pause = async (id: string, n = 1) => {
    arrived = Promise.withResolvers<void>();
    release = Promise.withResolvers<void>();
    holdTarget = n;
    const rows = (await db.snapshot({ learner: studioLearner }, tx =>
      listWorkRows(tx, { slotTypes: [workbookRubricAssessmentSlot], states: ['ready', 'blocked'] })))
      .filter(r => (r.slotScopeKeys as { attemptId?: string })?.attemptId === id);
    const run = Promise.allSettled(rows.map(r =>
      workbook.executeLegacyRubricWork({ learner: studioLearner, workId: r.id, generation: r.generation })));
    await arrived.promise;
    return { rows, run };
  };
  try {
    // 1. 只订正他题 & 保持不变（首步与后续步）：不误伤本题升版
    for (const [k, f, other] of [['o1', false, true], ['o2', true, true], ['same', false, false]] as const) {
      followup = f;
      canary = 'OK';
      const a = await submit('man623-' + k), start = calls, rev0 = await pRev(), { run } = await pause(a.id);
      if (other) await fix(a.id, 1, 'q1');
      release.resolve();
      expect([(await run).every(r => r.status === 'fulfilled'), await pRev(), calls - start])
        .toEqual([true, rev0, f ? 2 : 1]);
      expect(await gradesOf(a.id)).toMatchObject([{ questionId: 'q3', verdict: 'incorrect' }]);
    }
    // 2. 旧 started 无终态证据（不按年龄/换 requestId 强行重发）
    const crashed = await submit('legacy-started'), beforeCrash = calls;
    await db.query(`INSERT INTO effects (learner_id,owner_kind,owner_id,step_key,label,input_digest,provider_effect_id,
      state,started_tick) VALUES ($1,'session',$2,'rubric:q3:legacy:0','workbook-rubric','x','00000000000000000000000000',
      'started',1)`, [studioLearner, crashed.id]);
    await expect(grade(crashed.id, 'q3', 'fresh-req')).rejects.toMatchObject({ responseCode: 'grading_unknown' });
    expect(calls).toBe(beforeCrash);
    // 3. 在途增授教学（整卷首步 q2/q3 + 后续步 q3）、后台用途、改答、同接收端换模型与全量保守拒绝
    const cases = [
      'teach-whole', 'teach-follow', 'research', 'edit', 'model',
      'revoke-teach', 'hold', 'auto-revoke', 'drop', '503', 'erase',
    ] as const;
    for (const k of cases) {
      const isWhole = k === 'teach-whole', isFollow = k === 'teach-follow' || k === 'model';
      if (k === 'teach-follow') {
        const prev = (await workbook.get(paper.id)).attempts[0]!;
        await setTeach(prev.id, prev.rev, false);
      }
      mode = k === 'drop' ? 'drop' : k === '503' ? '503' : 'ok';
      followup = isFollow;
      canary = 'STALE_SECRET';
      const a = await submit('man623-' + k, isWhole ? ['q2', 'q3'] : ['q3']);
      if (k === 'revoke-teach') await setTeach(a.id, 1, true);
      const start = calls, { rows, run } = await pause(a.id, isWhole ? 2 : 1);
      if (k === 'teach-whole' || k === 'teach-follow' || k === 'drop' || k === '503') await setTeach(a.id, 1, true);
      else if (k === 'research') {
        await research.allow(paper.id, a.id, { requestId: 'res-m623', revision: 1, allowed: true });
      } else if (k === 'edit') {
        const q = await db.query<{ d: JsonObject }>(
          'SELECT data AS d FROM fact_revs WHERE fact_id=$1 AND rev=1', [a.id],
        );
        const d = q.rows[0]!.d;
        const feedback = (d.feedback as JsonObject[]).map(x => (x.questionId === 'q3' ? { ...x, answer: '420' } : x));
        await writer([{ kind: 'correct', id: factId(a.id), expectedRev: 1 as Revision,
          data: { ...d, answers: { ...(d.answers as JsonObject), q3: '420' }, feedback } }], 623);
      } else if (k === 'model') settings = writeRoute({ model: (model = 'assessment-v2') });
      else if (k === 'revoke-teach') await setTeach(a.id, 2, false);
      else if (k === 'hold') await send('companion.setMemoryHold', 'hold-623', { target: a.id, held: true });
      else if (k === 'auto-revoke') config.writeAccess({ version: 1, routes: {} });
      else {
        const root = factId(a.id);
        await eraseOriginal(db, { learner: studioLearner }, {
          actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-623')), root, expectedRev: 1,
        }, async () => ({ ids: [root], commandTypes: ['activity.submitWorkbookAttempt'], hasObject: false }),
        async () => {});
      }
      if (isWhole) {
        await expect(grade(a.id, 'q3', 'early-inflight')).rejects.toMatchObject({ responseCode: 'grading_unknown' });
      }
      release.resolve();
      expect((await run).every(r => r.status === (k === 'hold' ? 'fulfilled' : 'rejected'))).toBe(true);
      mode = 'ok';
      if (k === 'erase') {
        expect((await db.query('SELECT 1 FROM effects WHERE owner_id=$1', [a.id])).rowCount).toBe(0);
        expect((await db.query('SELECT settlement FROM erased_effect_receipts WHERE owner_id=$1', [a.id])).rows)
          .toMatchObject([{ settlement: 'unknown' }]);
        continue;
      }
      const eff = (await db.query<{ state: string; ended_tick: string | null; result: unknown }>(
        "SELECT state, ended_tick::text, result FROM effects WHERE owner_id=$1 AND label='workbook-rubric'", [a.id],
      )).rows;
      expect([eff.some(r => r.state === 'started'), JSON.stringify(eff).includes('STALE_SECRET'), await gradesOf(a.id)])
        .toEqual([false, false, []]);
      if (k === 'revoke-teach') await setTeach(a.id, 3, true);
      if (k === 'hold') await send('companion.setMemoryHold', 'unhold-623', { target: a.id, held: false });
      if (k === 'auto-revoke') settings = writeRoute({ model });
      if (['revoke-teach', 'hold', 'auto-revoke', 'drop', '503'].includes(k)) {
        await expect(grade(a.id, 'q3', 'blocked-' + k)).rejects.toMatchObject({ responseCode: 'grading_unknown' });
        expect(calls - start).toBe(1);
        continue;
      }
      const afterStale = calls;
      if (isWhole || k === 'teach-follow') {
        expect(eff).toContainEqual(expect.objectContaining({ state: 'unknown', ended_tick: expect.any(String),
          result: { rejected: true, status: 409, code: 'basis_stale', returned: true } }));
        await expect(fix(a.id, 2, 'q3')).rejects.toMatchObject({ status: 403 });
        for (const r of rows) {
          const ref = { learner: studioLearner, workId: r.id, generation: r.generation };
          await expect(workbook.executeLegacyRubricWork(ref, false)).rejects.toMatchObject({ status: 409 });
          await workbook.executeLegacyRubricWork(ref, true);
        }
        await expect(grade(a.id, 'q3', 'no-confirm', false)).rejects.toMatchObject({ status: 409 });
        if (isWhole) {
          await expect(grade(a.id, 'q3', 'early-inflight')).rejects.toMatchObject({ responseCode: 'grading_unknown' });
        }
        expect(calls).toBe(afterStale);
      }
      if (k === 'model') {
        settings = writeRoute({ model, credentialRevision: 'other-account' });
        await expect(grade(a.id, 'q3', 'other-acct')).rejects.toMatchObject({ responseCode: 'grading_unknown' });
        settings = writeRoute({ model });
      }
      followup = false;
      canary = 'FINAL';
      if (isWhole) {
        verdict = 'correct';
        await grade(a.id, 'q2', 'whole-q2');
        verdict = 'incorrect';
        arrived = Promise.withResolvers<void>();
        release = Promise.withResolvers<void>();
        holdTarget = 1;
        const win = grade(a.id, 'q3', 'whole-q3');
        await arrived.promise;
        await expect(grade(a.id, 'q3', 'competing-q3')).rejects.toMatchObject({ responseCode: 'grading_unknown' });
        release.resolve();
        await win;
        await grade(a.id, 'q3', 'whole-q3');
        await expect(fix(a.id, 2, 'q2')).rejects.toMatchObject({ status: 403 });
        await fix(a.id, 2, 'q3');
        expect(calls - start).toBe(4);
      } else {
        verdict = 'incorrect';
        await grade(a.id, 'q3', 'retry-ok-' + k);
        await grade(a.id, 'q3', 'retry-ok-' + k);
        expect(calls - start).toBe(isFollow ? 3 : 2);
        expect(await gradesOf(a.id)).toMatchObject([{ questionId: 'q3', verdict: 'incorrect' }]);
        if (k === 'teach-follow') await fix(a.id, 2, 'q3');
      }
    }
  } finally { config.close(); await provider.close(); }
}, { timeout: 60_000 });
