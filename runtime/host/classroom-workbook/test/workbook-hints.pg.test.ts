import { expect } from 'vitest';
import {
  derivationId, ensureLearnerRow, ensureTurnStreamTable, factId, learnerId, listFactIds, storeSettledValue,
  turnOnlyPurpose, upsertTurnStreamState, type Revision,
} from '@mangekyo/kernel/host-api';
import { factBirthTick } from '@mangekyo/module-activity/views/evidence-read';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { readPreSubmitIndependence } from '@mangekyo/module-activity/views/workbook-evidence-reader';
import { workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { questionMetaDraftId } from '@mangekyo/module-content/views/question-state';
import { slotType, studioHost, stableId, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  mutateFactAccess, questionAssessmentContract, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { readyVerification, readVerificationContext, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { openWorkbook } from '../workbook.ts';
import { openTakeaway } from '../takeaway.ts';

studioPgTest('MAN-222 题库卷按当前修订和题项逐阶交付提示，提交后允许复盘', async db => {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const { send } = studioTestCommands(db, [activity, content], 'hint-test', 'teaching');
  const host = studioHost(db), wb = openWorkbook(db, activity), takeaways = openTakeaway(db, activity);
  const id = factId(stableId('hint-source')), rev = 1 as Revision;
  await send('content.saveQuestion', id, {
    id, purpose: 'teaching', asset: { ...simpleQuestionAsset('数值题', '求 2-1'), ...questionAssessmentContract('1') },
  });
  const { tick, recheck } = await readVerificationContext(db, studioLearner, id);
  const version = { id, rev, accessEpoch: '0' as const, recheck };
  await seedVerification(db, studioLearner, version, tick, 'content/question-verification', readyVerification(version, '1'), true);
  const draft = await questionMetaDraftId({ learner: studioLearner, id, rev });
  const hints = { l1: '先看符号', l2: '机密步骤：向左移动一格', l3: '机密答案：落在数字一' };
  await send('content.proposeQuestionMeta', 'add-hints', {
    id, expectedRev: rev, basis: [{ id, rev, epoch: '0', type: 'content.asset' }],
    append_metadata: { tags: [], solutions: [], hint_ladder: { ...hints, source_ref: id } },
  });
  const paper = await host.lockedTx(tx => wb.issueBank(tx, { requestId: 'hint-bank-paper', questionRefs: [{ id, rev }] }));
  const detail = await wb.get(paper.id);
  const itemId = detail.questions[0]!.id;
  expect(JSON.stringify(detail)).not.toContain('机密');
  expect(detail).toMatchObject({ hintLadders: { [itemId]: { l1: hints.l1, available: ['l2', 'solution'] } } });
  expect(detail).not.toHaveProperty('masterFirst30s');
  const request = (level: string, changes = {}) =>
    takeaways.recordHintExposure(paper.id, { paperRev: 1, itemId, level, ...changes });
  await expect(request('solution', { paperRev: 2 })).rejects.toThrow();
  await expect(request('solution', { itemId: 'not-on-paper' })).rejects.toThrow();
  const level2 = await request('hint_l2');
  expect(level2).toMatchObject({ recorded: true, itemId, level: 'hint_l2', text: hints.l2 });
  expect(JSON.stringify(level2)).not.toContain(hints.l3);
  expect(await request('hint_l2')).toEqual(level2);
  expect(await request('solution')).toMatchObject({ recorded: true, text: hints.l3 });
  const submitted = await wb.submit(paper.id, { requestId: 'hint-submit', answers: { [itemId]: '1' } });
  expect(submitted).toMatchObject({ hintLadders: { [itemId]: { l2: hints.l2, solution: hints.l3 } } });
  expect(JSON.stringify((submitted as { masterFirst30s?: unknown }).masterFirst30s)).not.toContain(hints.l3);
  await mutateFactAccess(db, draft, { purpose: ['storage'] });
  expect(JSON.stringify(await wb.get(paper.id))).not.toContain('机密');
  await expect(request('solution')).rejects.toThrow();
  await mutateFactAccess(db, draft, { retract: true });
  expect(JSON.stringify(await wb.get(paper.id))).not.toContain('机密');
  await expect(request('solution')).rejects.toThrow();
});

studioPgTest('MAN-121 HTTP 主观题选段压测只影响所选题项的独立性', async db => {
  const [activity] = await loadStudioTestModules('activity');
  const workbook = openWorkbook(db, activity);
  const takeaways = openTakeaway(db, activity);
  const paper = await workbook.save({
    requestId: 'man121-rubric', title: '压测卷',
    questions: ['q1', 'q2'].map(id => ({
      id, kind: 'rubric', prompt: '说明条件', rubric: '不应返回的评分细则', rubricVersion: workbookRubricVersion,
    })),
  });
  const cfg = openStudioTestConfig('man121-', { MANGEKYO_LLM_API_KEY: '', MANGEKYO_LLM_BASE_URL: '' });
  try {
    await using server = await startStudioHttp(db, { workbook, takeaways });
    const api = studioJsonApi<Record<string, unknown>>(server.origin, { strict: true });
    const selectedSpan = '碰撞前后系统的总动量一定守恒';
    const pressureTest = { selectedSpan, draftBody: '我的看法是' + selectedSpan };
    const response = await api('POST', '/api/studio-critique/pressure-test', pressureTest);
    expect(response.status).toBe(200);
    expect(Object.keys(response.body)).toEqual(['counterexampleQuestion']);
    const receipt = await api('POST', '/api/papers/' + paper.id + '/help-exposure', {
      paperRev: 1, itemId: 'q2', level: 'hint_l1', pressureTest,
    });
    expect(receipt.status).toBe(200);
    expect(receipt.body).toMatchObject({ recorded: true, itemId: 'q2', counterexampleQuestion: expect.stringMatching(/？$/u) });
    expect(JSON.stringify(receipt.body)).not.toContain('评分细则');
    const attempt = await workbook.submit(paper.id, {
      requestId: 'man121-answers', answers: { q1: selectedSpan, q2: selectedSpan },
    });
    const read = (item: string) => takeaways.read(paper.id, attempt.attempts[0]!.id, item);
    // 复盘没有完整观测覆盖，未请求帮助的题保持未知，不能推断成独立作答。
    await expect(read('q1')).resolves.toMatchObject({ helpLevel: 'unknown' });
    await expect(read('q2')).resolves.toMatchObject({ helpLevel: 'hinted' });
  } finally {
    cfg.close();
  }
});

studioPgTest('MAN-670 同伴帮助两段见证防漏记判独立，校验回合授权、幂等与越界拒绝', async db => {
  await db.schemaTransaction(ensureTurnStreamTable);
  const [activity] = await loadStudioTestModules('activity');
  const host = studioHost(db), wb = openWorkbook(db, activity), takeaways = openTakeaway(db, activity);
  const paper = await wb.save({
    requestId: 'man670-paper', title: '两段见证卷',
    questions: ['q1', 'q2'].map(id => ({ id, kind: 'numeric', prompt: id, answer: 1, tolerance: 0 })),
  });
  const pres = (phase: string, extra = {}) => wb.recordPresentation(paper.id, {
    paper: { id: paper.id, rev: 1 }, items: ['q1', 'q2'], kind: 'question', phase, ...extra,
  });
  await pres('displayed', { permit: ((await pres('permit')) as { permit: string }).permit });
  const [s1, t2, tCare, tPriv, tOther] = ['s1', 't2', 'care', 'priv', 'other'].map(k => factId(stableId('m670', k)));
  const turn = (sessionId: string, parentId: string | null, extra = {}) => ({
    sessionId, caseId: 'companion', parentId, answer: '请提示', model: 'm', baseUrl: 'http://127.0.0.1:9/v1', ...extra,
  });
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const [id, data, p] of [
      [s1!, turn(s1!, null)], [t2!, turn(s1!, s1!)], [tCare!, turn(tCare!, null)],
      [tPriv!, turn(tPriv!, null, {
        turnOnly: true, accountRevision: '00000000-0000-0000-0000-000000000001', accountConfirmation: 1,
        attachmentBasis: 'a'.repeat(64), attachment: { id: s1!, title: 'x', text: 'x', mode: 'ask', exploration: true },
      }), [turnOnlyPurpose(tPriv!)]],
    ] as const) await seedStudioFact(tx, tick, id, 'activity.studyTurn', data, p ? [...p] : undefined);
    await storeSettledValue(tx, tick, {
      kind: 'publish', id: derivationId(stableId('m670-care-d')), previous: null, key: tCare!, slotType, deriver: 't',
      scope: {}, value: { action: 'companion_reply', carePause: { triggered: true }, message: '先休息', reads: [] },
      manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
    }, { onSlotChanged: async () => {} });
  }));
  const other = learnerId(stableId('m670-other-learner'));
  await db.tx({ learner: other }, async tx => {
    await ensureLearnerRow(tx, other);
    await tx.withLearnerWrite(t => seedStudioFact(tx, t, tOther!, 'activity.studyTurn', turn(tOther!, null)));
  });
  const call = (body: Record<string, unknown>) => takeaways.recordHintExposure(paper.id, {
    paperRev: 1, itemId: 'q1', level: 'hint', companionPrompt: true, turnId: t2, ...body,
  });
  for (const level of ['hint', 'hint_l1', 'solution'] as const) {
    await expect(takeaways.recordHintExposure(paper.id, {
      paperRev: 1, itemId: 'q1', level, companionPrompt: true,
    })).rejects.toMatchObject({ status: 400 });
  }
  await expect(call({ phase: 'opened' })).rejects.toMatchObject({ status: 409, responseCode: 'hint_not_ready' });
  for (const bad of [{ turnId: tCare }, { turnId: tPriv }, { turnId: tOther }, { paperRev: 2 }]) {
    await expect(call({ phase: 'opened', ...bad })).rejects.toThrow();
  }
  expect(await host.snapshot(tx => listFactIds(tx, { types: [helpExposureType] }))).toEqual([]);
  await host.lockedTx(tx => upsertTurnStreamState(tx, {
    turnId: t2!, phase: 'replying', message: '先看受力', manifestJson: 'null',
  }));
  await expect(call({ phase: 'opened', level: 'solution' })).rejects.toThrow();
  const opened = await call({ phase: 'opened', deletionWatermark: '0' });
  const displayRef = 'displayRef' in opened ? opened.displayRef : '';
  expect(displayRef).toBeTruthy();
  await expect(call({ phase: 'displayed', displayRef: 'bad-ref' })).rejects.toThrow();
  const submit = async (requestId: string) =>
    (await wb.submit(paper.id, { requestId, answers: { q1: '1', q2: '1' } })).attempts[0]!;
  const helpOf = (attId: string, itemId: string) => host.snapshot(async tx => (
    await readPreSubmitIndependence(tx, 'storage', { id: factId(paper.id), rev: 1 as Revision }, itemId,
      { learner: studioLearner, id: factId(attId), rev: 1 as Revision }, (await factBirthTick(tx, factId(attId)))!)
  ).process.helpLevel);
  const first = await submit('man670-sub-1');
  expect([first.correctCount, await helpOf(first.id, 'q1'), await helpOf(first.id, 'q2')])
    .toEqual([2, 'unknown', 'independent']);
  const disp = await call({ phase: 'displayed', displayRef, deletionWatermark: '0' });
  const tick1 = await host.snapshot(tx => factBirthTick(tx, factId(disp.id)));
  const replay = await call({ phase: 'displayed', displayRef, deletionWatermark: '0' });
  expect([replay.id, await host.snapshot(tx => factBirthTick(tx, factId(replay.id)))]).toEqual([disp.id, tick1]);
  expect(await host.snapshot(tx => listFactIds(tx, { types: [helpExposureType] }))).toHaveLength(2);
  expect(await helpOf((await submit('man670-sub-2')).id, 'q1')).toBe('hinted');
  await expect(call({ phase: 'displayed', displayRef, deletionWatermark: '1' })).rejects.toThrow();
  await mutateFactAccess(db, t2!, { retract: true });
  await expect(call({ phase: 'opened' })).rejects.toThrow();
});
