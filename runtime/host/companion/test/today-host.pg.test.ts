import { expect, vi } from 'vitest';
import { factId, learnerId, listFactsStatus } from '@mangekyo/kernel/host-api';
import { planTodayDeriver, type TodayInput, type TodayPlan } from '@mangekyo/module-plan/views/today';
import * as todayExtras from '@mangekyo/module-plan/views/today-extras';
import { workbookPaperType, workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { vocabDeckChunkId, vocabDeckChunkType, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { workbookAppealGradeType } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { openCarePause } from '../../core/care-pause.ts';
import * as identity from '../../core/identity.ts';
import { loadedDeriver, stableId, studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from './modules.ts';
import { memorizeOpportunity, vocabScheduleKey } from '@mangekyo/module-learner/views/vocab-encounter';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import {
  displayPaperItems, eraseStudioFact, mutateFactAccess, questionAssessmentContract, seedRubricAssessment,
  simpleQuestionAsset, studioPgTest,
} from './fixtures/studio-pg.ts';
import { man407Harness, man485Setup, man446Setup } from './today-fixtures.ts';
import { intakePng, startStudioHttp, studioJsonApi, uploadForm } from './fixtures/studio-http.ts';
import { openCapturePapers } from '../../classroom-workbook/capture-papers.ts';
import {
  hooks, localTzParams, numericQ, savePaper, seedStudio, submitAttempt, yesterday, type Send,
} from './companion-test-helpers.ts';

async function createStudyConcepts(
  send: Send, note: string, title: string, body: string, topics: readonly (readonly [string, string])[],
) {
  await send('activity.saveWorkspaceEntry', 'note', {
    id: note, entry: { kind: 'page', title, body, tags: [], links: [] }, basis: [],
  }, 'teaching');
  const sourceUses = [{ id: note, rev: 1, accessEpoch: '0' }];
  for (const [id, canonicalName] of topics) {
    await send('content.createKnowledgeEntity', id, {
      id, purpose: 'teaching', entity: { kind: 'concept', canonicalName, aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses },
    }, 'teaching');
  }
}

studioPgTest('MAN-448 同批纸卷乱序拍回只起算一次，另起作答独立计时', async db => {
  const { activity, intake, send, today, close } = await man407Harness(db);
  try {
    const [capture] = await loadStudioTestModules('capture');
    const capturePapers = openCapturePapers(db, capture, activity, hooks);
    await using http = await startStudioHttp(db, { intake, capturePapers });
    const id = stableId('return-paper');
    await savePaper(send, id, '合成卷', Array.from({ length: 12 }, (_, i) => ({ ...numericQ, id: 'q' + i })));
    const { issuanceId } = await capturePapers.issue({
      source: { id, rev: 1 }, epoch: '0', layout: { lines: 10, columns: 16 },
    });
    const upload = async (page: string, hour: string, retryId?: string) => {
      vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2027-01-05T' + hour + ':00:00Z');
      const content = page === '2' ? intakePng : Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64',
      );
      const body = uploadForm({
        intent: 'paper-return', page, issuanceId, retryId, purpose: page === '2' ? 'teaching' : 'storage',
        deletionWatermark: '0',
        requestId: 'returned-' + page + (retryId ?? ''),
      }, [{ filename: 'page.png', mediaType: 'image/png', content }]);
      const res = await fetch(http.origin + '/api/intake', { method: 'POST', body });
      const result = await res.json() as { id: string; retryId: string };
      expect(res.status, JSON.stringify(result)).toBe(201);
      return result;
    };
    const first = await upload('2', '07'), second = await upload('1', '08');
    expect((await upload('2', '09')).id).toBe(first.id);
    expect((await today()).postExamAutopsy).toMatchObject({
      returnedCount: 1, windowEndsAt: '2027-01-07T07:00:00.000Z', originals: [
        { page: 1, exposure: 'none', originalHref: '/api/materials/' + second.id + '/original' },
        { page: 2, exposure: 'consented', originalHref: '/api/materials/' + first.id + '/original' },
      ],
    });
    for (const purpose of [['storage'], ['storage', 'teaching']]) {
      await mutateFactAccess(db, first.id, { purpose, bumpEpoch: true });
      const pages = (await today()).postExamAutopsy?.originals;
      expect(pages?.map(p => p.exposure)).toEqual(['none', purpose.length === 1 ? 'none' : 'consented']);
    }
    await upload('1', '10', first.retryId);
    expect((await today()).postExamAutopsy).toMatchObject({
      returnedCount: 2, windowEndsAt: '2027-01-07T10:00:00.000Z',
    });
  } finally { vi.useRealTimers(); await close(); }
});

studioPgTest('MAN-447 离线返卷和丢回执重送按登记时刻，旧队列无时刻不重开窗口', async db => {
  const { today, seal, close, setDate } = await man407Harness(db);
  try {
    const event = '2027-01-04T23:30:00.000Z';
    for (const at of ['', 'bad', '2027-01-06T09:00:00.000Z']) await seal('legacy-' + at.length, '09', true, at);
    for (const hour of ['10', '11']) await seal('late', hour, true, event);
    setDate('2027-01-08');
    expect((await today()).postExamAutopsy).toMatchObject({
      examDate: '2027-01-04', returnedCount: 1, firstReturnedAt: event,
      windowEndsAt: '2027-01-06T23:30:00.000Z', state: 'archived', exposure: 'none',
    });
  } finally { await close(); }
});

studioPgTest('MAN-379/407 今天只归因本次返卷中当前获准、已判定且能定位科目的失分', async db => {
  const {
    api, today, organizer, send, seal, share, submit, enable, materialId, now, scope, setDate, origin, close,
  } = await man407Harness(db);
  try {
    await submit('before-exam', { a: '3' }, null);     expect((await today()).examLossAttribution).toBeUndefined();
    await seal('journal', '09');
    expect((await today()).postExamAutopsy).toMatchObject({ state: 'none', returnedCount: 0, originalHref: null, windowEndsAt: null });
    expect(await seal('first', '10', true)).toBe(materialId);
    expect((await enable(materialId)).status).toBe(200);
    const originalHref = '/materials/saved/' + materialId;
    await submit('unconfirmed', { pending: '解答', mixed: '3' });
    expect((await today()).postExamAutopsy).toMatchObject({ originalHref, correction: null });
    expect((await today()).examLossAttribution).toBeUndefined();
    await submit('full-score', { a: '2', b: '2' });
    expect((await today()).examLossAttribution).toBeUndefined();
    const first = await submit('one-loss', { q1: '3', a2: '4', b: '2' });
    const one = await today();
    expect(one.examLossAttribution).toMatchObject({ plannedConcessions: [], unexpectedGaps: [{ scopeLabel: '物理' }] });
    expect(one.postExamAutopsy?.correction?.href).toBe('/papers/' + stableId('paper', 'one-loss') + '?from=%2Ftoday&attempt=' + first + '&item=q1');
    const target = await api('GET', '/api/papers/' + stableId('paper', 'one-loss'));
    expect(target.body).toMatchObject({ attempts: [expect.objectContaining({ id: first, correctionItemIds: expect.arrayContaining(['q1']) })] });
    await seal('after', '11');     const after = await today();
    expect(after.postExamAutopsy).toEqual(one.postExamAutopsy);
    expect(after.examLossAttribution).toEqual(one.examLossAttribution);
    const other = await seal('second', '12', true);     const split = await today();
    expect(split.postExamAutopsy).toMatchObject({
      returnedCount: 2, windowEndsAt: '2027-01-07T12:00:00.000Z', originalHref, correction: one.postExamAutopsy?.correction,
      originals: [{ originalHref, exposure: 'consented' }, { originalHref: '/materials/saved/' + other, exposure: 'none' }] });
    expect(split.examLossAttribution).toEqual(one.examLossAttribution);
    for (const [id, content] of [[materialId, 'first'], [other, 'second']]) {
      expect(await (await fetch(origin + '/api/materials/' + id + '/original')).text()).toBe(content);
    }
    const doc = stableId('intake-document', materialId);
    await mutateFactAccess(db, doc, { purpose: ['storage'], bumpEpoch: true });
    const hidden = await today();
    expect((await api('GET', '/api/materials/' + materialId)).body).toMatchObject({ teaching: false });
    expect(hidden.examLossAttribution).toBeUndefined();
    expect(hidden.postExamAutopsy).toMatchObject({ exposure: 'none', correction: null });
    await mutateFactAccess(db, doc, { purpose: ['storage', 'teaching'], bumpEpoch: true });
    expect((await today()).postExamAutopsy).toEqual(split.postExamAutopsy);
    setDate('2027-01-06');
    await organizer.rule({ requestId: 'exam-379-next', expectedRev: null, data: { kind: 'exam', date: '2027-01-06', title: '下场', scope, weights: [] } });
    const next = await today();
    expect(next.postExamAutopsy).toMatchObject({ examDate: '2027-01-04', originalHref, correction: one.postExamAutopsy?.correction });
    expect(next.examLossAttribution).toEqual(one.examLossAttribution);
    expect((await enable(other)).status).toBe(200);
    const second = await submit('planned-loss', { b: '3' }, other);
    const both = await today();
    expect(both.examLossAttribution).toMatchObject({ plannedConcessions: [{ scopeLabel: '化学' }], unexpectedGaps: [{ scopeLabel: '物理' }] });
    expect(both.postExamAutopsy?.correction?.href).toContain(first);
    await mutateFactAccess(db, materialId, { purpose: ['storage'], bumpEpoch: true });
    const remaining = await today();
    expect(remaining.examLossAttribution).toMatchObject({ plannedConcessions: [{ scopeLabel: '化学' }], unexpectedGaps: [] });
    expect(remaining.postExamAutopsy?.correction).toBeNull();
    await mutateFactAccess(db, materialId, { purpose: ['storage', 'teaching'], bumpEpoch: true });
    expect((await today()).postExamAutopsy).toEqual(both.postExamAutopsy);
    await share(first, false);
    expect((await today()).postExamAutopsy?.correction).toBeNull();
    await share(second, false);
    const revoked = await today();
    expect(revoked.examLossAttribution).toBeUndefined();
    expect(revoked.postExamAutopsy).toMatchObject({ originalHref: '/materials/saved/' + other, correction: null });
    const paperId = stableId('paper', 'full-score'), attemptId = stableId('photo-attempt'), originalId = stableId('photo');
    await seedStudio(db, seed => seed(originalId, captureSourceType, {
      kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: now(), unit: { kind: 'capture', title: '答题照片', blocks: [] },
      originals: [{ blobRef: originalId, name: 'a.png', mediaType: 'image/png', size: 12, sha256: 'c'.repeat(64) }],
      workbookAttachment: { paperId, itemId: 'a', scope: 'inherit' },
    }, ['storage', 'teaching']));
    await send('activity.submitWorkbookAttempt', 'photo-only', { id: attemptId, data: {
      paperId, requestId: 'photo-only', submittedAt: now(), answers: {}, questionAttachments: { a: [{ originalId, rev: 1 }] } } });
    await share(attemptId);
    expect((await today()).examLossAttribution).toBeUndefined();
    const paperPath = '/api/papers/' + paperId;
    const correct = (itemId = 'a', attemptRev = 2) => api('POST', paperPath + '/attempts/' + attemptId + '/corrections', {
      itemId, attemptRev, requestId: 'photo-correction', note: '漏写单位' });
    expect((await correct()).status).toBe(403);
    const gradeId = stableId(workbookAppealGradeType, paperId, attemptId, 'a', '2');
    await seedStudio(db, (seed, _tx, tick) => seed(gradeId, workbookAppealGradeType, {
      paperId, attemptId, itemId: 'a', attemptRev: 2, verdict: 'partial', resolvedAt: now(),
      basis: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
        inputs: [{ kind: 'fact', mode: 'following', id: originalId, rev: 1, accessEpoch: '0' }] },
    }, ['storage', 'teaching']));
    expect((await today()).postExamAutopsy?.correction?.href).toContain(attemptId);
    expect((await correct('b')).status).toBe(403);
    expect((await correct('a', 1)).status).toBe(403);
    const saved = await correct();
    expect(saved).toMatchObject({ status: 200, body: { note: '漏写单位' } });
    expect((await correct()).body).toEqual(saved.body);
    const refreshed = await studioJsonApi<{ attempts: unknown[] }>(origin)('GET', paperPath);
    expect(refreshed.body.attempts).toContainEqual(expect.objectContaining({ id: attemptId, correctionItemIds: ['a'], correctedItemIds: ['a'] }));
    expect((await today()).postExamAutopsy?.correction).toBeNull();
    expect((await today()).examLossAttribution?.unexpectedGaps).toMatchObject([{ scopeLabel: '物理' }]);
    await mutateFactAccess(db, originalId, { purpose: ['storage'], bumpEpoch: true });
    expect((await correct()).status).toBe(403);
    expect((await today()).examLossAttribution).toBeUndefined();
    await submit('retry-exam', { a: '3' });
    const retry = stableId('retry');
    await send('activity.submitWorkbookAttempt', 'second', { id: retry,
      data: { paperId: stableId('paper', 'retry-exam'), requestId: 'second-try', submittedAt: now(), answers: { a: '2' } } });
    await share(retry);
    expect((await today()).examLossAttribution).toBeUndefined();
    await submit('ambiguous', { a: '3' });
    await organizer.rule({ requestId: 'exam-379-2', expectedRev: null, data: { kind: 'exam', date: '2027-01-03', title: '加试', scope, weights: [] } });
    expect((await today()).examLossAttribution).toBeUndefined();
  } finally { await close(); }
}, { timeout: 60_000 });

studioPgTest('MAN-446 配对交入双端获准才影响今天选词、实际背诵与首切', async db => {
  const {
    organizer, origin, intake, content, deckId, hold, grant, words, mark, cue, questionMark, close,
  } = await man446Setup(db);
  const read = async (status = 404) => {
    const { items } = await organizer.today(localTzParams());
    const vocab = items.find(i => i.candidate.id.startsWith('vocab-deck:'))!.candidate;
    const { body } = await studioJsonApi<{ cards: { key: string }[] }>(origin)('GET', '/api/memorize/session?plan=today');
    expect(body.cards, JSON.stringify(body)).toBeDefined();
    expect(body.cards.map(c => c.key)).toEqual(vocab.evidence);
    for (const path of ['/api/memorize/card?id=' + mark, '/api/today/open?kind=vocab&rev=1&id=' + cue])
      expect((await fetch(origin + path)).status).toBe(status);
    return { keys: vocab.evidence, hits: parseInt(vocab.reason, 10), cut: items.some(i => i.candidate.firstCut) };
  };
  try {
    await seedStudio(db, async seed => {
      const entries = words.map(head => ({ head, lang: 'en', gloss: head, mediaKeys: [], tags: [] }));
      await seed(deckId, vocabDeckType, { title: '词书', lang: 'en', enabled: true,
        entryCount: entries.length, mediaCount: 0, mediaManifest: [], importedAt: yesterday() }, ['storage']);
      await seed(vocabDeckChunkId(deckId, 0), vocabDeckChunkType, { deckId, entries, index: 0 }, ['storage']);
      await seed(stableId('independent'), materialType, { title: '笔记', text: 'silver' }, grant);
    });
    const control = await read();
    expect(control).toEqual({ keys: ['silver', ...words.slice(0, 7)], hits: 1, cut: false });
    const text = 'bronze ' + '一段独立阅读材料。'.repeat(180);
    const saved = await intake.capture({ requestId: 'man446-intake', deletionWatermark: '0', purposePreset: 'learning',
      title: '文档', filename: 'read.txt', bytes: Buffer.from(text) });
    if (!('id' in saved)) throw Error();
    const doc = identity.intakeIdFor(factId(saved.id));
    expect(await read()).toEqual({ keys: ['silver', 'bronze', ...words.slice(0, 6)], hits: 2, cut: true });
    const source = { materialId: saved.id, materialRev: 1 };
    await seedStudio(db, async seed => {
      await seed(cue, 'learner.vocabCue', { ...source, state: 'stuck', word: 'bronze', offset: 0 }, ['teaching']);
      await seed(mark, 'learner.studyMark', {
        ...source, kind: 'material', head: 'bronze', language: 'en', region: 'passage', start: 0, end: 6 }, grant);
    });
    const both = await read(200);
    expect(both).toEqual({ keys: ['bronze', 'silver', ...words.slice(0, 6)], hits: 2, cut: true });
    await mutateFactAccess(db, [doc, saved.id], { purpose: ['teaching'], bumpEpoch: true });
    expect((await read(200)).keys).toEqual(both.keys);
    await mutateFactAccess(db, [doc, saved.id], { purpose: grant, bumpEpoch: true });
    for (const id of [doc, saved.id]) {
      await mutateFactAccess(db, id, { purpose: ['storage'], bumpEpoch: true });
      expect(await read()).toEqual(control);
      expect(await (await fetch(origin + '/api/materials/' + saved.id + '/original')).text()).toBe(text);
      await mutateFactAccess(db, id, { purpose: grant, bumpEpoch: true });
      expect(await read(200)).toEqual(both);
    }
    const paperId = stableId('copy'), id = stableId('question');
    const { send } = studioTestCommands(db, [content], 'man446', 'teaching');
    const [original] = await db.tx({ learner: studioLearner }, tx => listFactsStatus(tx, [saved.id]));
    await send('content.saveQuestion', 'source', { id, purpose: 'teaching', asset: {
      ...simpleQuestionAsset('purple', 'bronze'), ...questionAssessmentContract('青铜'),
      basis: [{ id: saved.id, rev: 1, type: materialType, epoch: original!.accessEpoch }],
    } });
    await seedStudio(db, async seed => {
      const paper = { title: '练习', savedAt: yesterday() };
      const item = { id: 'q1', kind: 'exact', prompt: 'bronze', answers: ['青铜'], selfCheck: false, explanation: null };
      await seed(stableId('linked'), workbookPaperType, { ...paper, materialId: saved.id, questions: [item] }, grant);
      await seed(paperId, workbookPaperType,
        { ...paper, materialId: null, questions: [{ ...item, sourceQuestionRef: { id, rev: 1 } }] }, grant);
      await seed(questionMark, 'learner.studyMark', { kind: 'question', paperId, paperRev: 1,
        questionId: item.id, head: item.prompt, language: 'en', region: 'stem', start: 0, end: 6 }, grant);
    });
    const questionStatus = async () => (await fetch(origin + '/api/memorize/card?id=' + questionMark)).status;
    expect(await questionStatus()).toBe(200);
    expect(await read(200)).toMatchObject({ keys: both.keys, hits: both.hits });
    const [question] = await db.tx({ learner: studioLearner }, tx => listFactsStatus(tx, [id]));
    await seedStudio(db, seed =>
      seed(stableId('concept'), 'activity.workspaceEntry', { kind: 'concept', title: 'yellow', body: '词义',
        tags: [], links: [], basis: [{ id, rev: 1, epoch: question!.accessEpoch }] }, grant));
    expect((await read(200)).hits).toBe(3);
    await seedStudio(db, seed => seed(hold, 'companion.memoryHold', { target: doc, held: true }, ['storage']));
    expect(await questionStatus()).toBe(404);
    expect(await read()).toEqual(control);
    await mutateFactAccess(db, [hold, doc], { retract: true });
    expect(await read()).toEqual(control);
    await seedStudio(db, async (_, tx, tick) => {
      await tx.insert('tombstones', { learner_id: studioLearner, id: doc, kind: 'fact', generation: tick });
      await tx.query('DELETE FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [studioLearner, doc]);
      await tx.query('DELETE FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, doc]);
    });
    expect(await read()).toEqual(control);
  } finally { await close(); }
}, { timeout: 60_000 });

studioPgTest('MAN-375 首周次日先开原卷订正，另有同概念不同题才换题', async db => {
  const [activity, plan] = await loadStudioTestModules('activity', 'plan');
  const organizer = openOrganizer(db, activity, plan, hooks);
  const { send } = studioTestCommands(db, [activity], 'man375', 'storage');
  const concept = stableId('man375-concept'), original = stableId('man375-paper'), next = stableId('man375-next');
  const share = (id: string) => send('activity.setWorkspaceTeaching', id, { id, expectedRev: 1, enabled: true });
  await send('activity.saveWorkspaceEntry', 'concept', {
    id: concept, entry: { kind: 'concept', title: '加法', body: '合并数量', tags: [], links: [] }, basis: [] });
  await share(concept);
  const save = async (id: string, prompt: string, savedAt: string) => {
    await savePaper(send, id, prompt, [{ ...numericQ, prompt, conceptIds: [concept] }], savedAt, 'paper-' + id);
    await share(id);
  };
  await save(original, '1 + 1 = ?', yesterday());
  const attempt = stableId('man375-attempt');
  await submitAttempt(send, original, attempt, 'man375-attempt', { q1: '3' }, yesterday());
  await share(attempt);
  await save(stableId('man375-copy'), '1 + 1 = ?', new Date().toISOString());
  await save(next, '2 + 0 = ?', new Date().toISOString());
  const checkTarget = async (id: string, action: string) => {
    const { items } = await organizer.today(localTzParams());
    const [target] = items;
    expect(target?.candidate.open).toEqual({ kind: 'activity', id, rev: 2 });
    expect(target?.why[0]).toContain(`3 分钟${action}`);
    expect(items.slice(1).every(i => i.why[0] === i.candidate.reason)).toBe(true);
    await expect(organizer.open(new URLSearchParams({ kind: 'activity', id, rev: '2' })))
      .resolves.toMatchObject({ href: '/papers/' + id });
  };
  await checkTarget(original, '回原卷订正');
  await send('activity.recordWorkbookCorrection', 'correct', {
    id: stableId('man375-correction'), data: { paperId: original, attempt: { id: attempt, rev: 2 }, itemId: 'q1' },
  });
  await checkTarget(next, '换一道同类题');
});

studioPgTest('已提交试卷的未订正错题流向今天、订正后退场、照护暂停时诚实抑制', async db => {
  const [activity, plan, companion] = await loadStudioTestModules('activity', 'plan', 'companion');
  const gate = openCarePause(db, companion);
  const organizer = openOrganizer(db, activity, plan, hooks, gate);
  const { send } = studioTestCommands(db, [activity, plan], 'cmd', 'storage', { hooks });
  const today = () => organizer.today(localTzParams());

  const paperId = factId(stableId('wb-paper', 'pending-corrections'));
  await savePaper(send, paperId, '订正卷', [
    numericQ, { id: 'q2', kind: 'rubric', prompt: '解释等式', rubric: '说明算理', rubricVersion: workbookRubricVersion, explanation: null }]);
  const attemptId = stableId('wb-attempt', 'pending-corrections');
  const attempt = (await submitAttempt(send, paperId, attemptId, 'pc-attempt-1', { q1: '9', q2: '接近' })).wrote[0]!;
  await seedRubricAssessment(db, {
    id: stableId('wb-rubric', 'pending-corrections'), paperId, attemptId: attempt.id, questionId: 'q2',
    requestId: 'pc-rubric', rubric: '说明算理', verdict: 'partial', feedback: '不完整', evidence: ['接近'] });

  const first = await today();
  expect(first.anxious).toBe(false);
  expect(first.items[0]?.candidate.id).toBe(`correction:${paperId}@1`);
  expect(first.items[0]?.candidate.pendingCorrection)
    .toMatchObject({ incorrectCount: 1, partialCount: 1, itemIds: ['q1', 'q2'], attemptId: attempt.id, attemptRev: attempt.rev });
  expect(first.items[0]?.candidate.open).toEqual({ kind: 'activity', id: paperId, rev: 1 });
  await expect(organizer.open(new URLSearchParams({ kind: 'activity', id: paperId, rev: '1' })))
    .resolves.toEqual({ kind: 'activity', id: paperId, rev: 1, href: '/papers/' + paperId });

  await gate.pause('pc-pause');
  const paused = await today();
  expect(paused.paused).toBe(true);
  expect(paused.items.every(item => item.candidate.id.startsWith('pack/'))).toBe(true);
  expect(paused.items.some(item => item.candidate.id.startsWith('correction:'))).toBe(false);
  await gate.resume();

  const examDate = new Date(Date.parse(first.day) + 2 * 86_400_000).toISOString().slice(0, 10);
  await organizer.rule({
    requestId: 'pc-exam-rule', expectedRev: null,
    data: { kind: 'exam', date: examDate, title: '订正卷考试', scope: [], weights: [] } });
  await organizer.rule({
    requestId: 'pc-anxious', expectedRev: null,
    data: { kind: 'session', date: first.day, condition: 'anxious', minutes: 15,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString() } });
  const examToday = await today();
  expect(examToday.anxious).toBe(true);
  expect(examToday.examTaper).toMatchObject({
    stage: 'steady', date: examDate, title: '订正卷考试',
    reviews: [{ title: first.items[0]?.candidate.title, open: { kind: 'activity', id: paperId, rev: 1 } }],
  });

  const pocketTopics = async () => (await organizer.pocketCheatsheet(localTzParams())).data.panels
    .flatMap(p => p.items).filter(item => item.tag === '考前防雷').map(item => item.title);
  {
    using snapshots = vi.spyOn(db, 'snapshot');
    using derive = vi.spyOn(loadedDeriver(plan, `${planTodayDeriver}@1`, 'plan.today'), 'derive');
    expect(examToday.examTaper?.pocketTopics).toEqual(['订正卷']);
    expect(await pocketTopics()).toEqual(examToday.examTaper?.pocketTopics);
    const audio = await organizer.commuteAudio(localTzParams());
    expect(audio.segments.some(segment => segment.spokenText.includes('订正卷'))).toBe(true);
    expect(derive).not.toHaveBeenCalled();
    expect(snapshots).toHaveBeenCalledTimes(2);
  }

  for (const [key, itemId] of [['correction', 'q1'], ['correction-rubric', 'q2']] as const) {
    await send('activity.recordWorkbookCorrection', key, {
      id: stableId('wb-correction', key), data: { paperId, attempt: { id: attempt.id, rev: attempt.rev }, itemId } });
  }
  const corrected = await today();
  expect(corrected.items.every(item => !item.candidate.id.startsWith('correction:'))).toBe(true);
  expect(corrected.examTaper?.reviews.some(review => review.open.id === paperId)).toBe(false);
  expect(await pocketTopics()).toEqual([]);
});
studioPgTest('MAN-390 串讲段在重试、刷新和并发下只建一份笔记，重放前复核权限与代次', async db => {
  const [activity, plan] = await loadStudioTestModules('activity', 'plan');
  let at = '2027-01-04T09:00:00.000Z';
  const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => at);
  const { origin, close } = await startStudioHttp(db, { organizer });
  const audio = () => organizer.commuteAudio(new URLSearchParams({ timeZone: 'UTC' }));
  const api = studioJsonApi<{ id: string }>(origin);
  const save = (body: unknown) => api('POST', '/api/organizer/notes', body);
  const facts = async () => (await db.query(
    "SELECT id FROM facts WHERE learner_id=$1 AND type='activity.organizerNote'", [studioLearner],
  )).rows;
  try {
    const episode = await audio(), segment = episode.segments[0]!, request = episode.bookmarks[segment.segmentId]!;
    const [first, concurrent] = await Promise.all([save(request), save(request)]);
    expect(first).toMatchObject({ status: 200, watermark: '0', body: { requestId: request.requestId, rev: 1 } });
    expect(concurrent).toEqual(first);
    await save(request);
    at = '2027-01-04T17:00:00.000Z';
    expect(await save((await audio()).bookmarks[segment.segmentId])).toEqual(first);
    expect((await organizer.snapshot()).notes).toMatchObject([{ id: first.body.id, markdown: segment.spokenText }]);
    expect(await facts()).toEqual([{ id: first.body.id }]);
    // 单人宿主只在装配处切换测试身份，两个学习者共享同一 PG schema。
    const other = learnerId(stableId('second-390'));
    await db.query('INSERT INTO learners(id) VALUES ($1)', [other]);
    const original = identity.studioHost;
    const host = vi.spyOn(identity, 'studioHost').mockImplementation((db, opts) => original(db, { ...opts, learner: other }));
    const learner = vi.spyOn(identity, 'studioLearner', 'get').mockReturnValue(other);
    try {
      const second = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => at);
      const otherAudio = await second.commuteAudio(new URLSearchParams({ timeZone: 'UTC' }));
      await expect(second.note(request, '0')).rejects.toMatchObject({ status: 410 });
      const saved = await second.note(otherAudio.bookmarks[segment.segmentId], '0');
      expect(saved.id).not.toBe(first.body.id);
      expect((await second.snapshot()).notes.map(n => n.id)).toEqual([saved.id]);
    } finally { learner.mockRestore(); host.mockRestore(); }
    at = '2027-01-05T09:00:00.000Z';
    const next = await audio(), same = next.segments[0]!;
    expect(same.spokenText).toBe(segment.spokenText);
    expect((await save(next.bookmarks[same.segmentId])).status).toBe(200);
    expect(await save(request)).toEqual(first);
    expect(await facts()).toHaveLength(2);
    const { generation } = await eraseStudioFact(db, factId(first.body.id), stableId('erase-390'), {
      commandTypes: ['activity.organizerCreateNote'],
    });
    expect((await save(request)).status).toBe(409);
    expect((await save({ ...request, deletionWatermark: generation })).status).toBe(410);
    expect((await organizer.snapshot()).notes).toHaveLength(1);
    expect(await facts()).toHaveLength(1);
    at = '2027-01-04T09:00:00.000Z';
    const fresh = (await audio()).bookmarks[segment.segmentId]!;
    expect(fresh.requestId).not.toBe(request.requestId);
    expect((await save(fresh)).status).toBe(200);
    // 安静期只提供休息段。有独立作答后再验证不同主题与开场的书签。
    const [content, companion] = await loadStudioTestModules('content', 'companion');
    const { send } = studioTestCommands(db, [activity, content], 'man390', 'storage');
    const concept = stableId('concept-390'), paperId = factId(stableId('paper-390'));
    const topics = [[concept, '主题'], [stableId('other-390'), '另一主题']] as const;
    await createStudyConcepts(send, stableId('note-390'), '课堂笔记', '主题与另一主题', topics);
    expect((await audio()).segments.some(s => s.conceptId)).toBe(false);
    const questions = topics.map(([id], i) => ({ ...numericQ, id: 'q' + i, conceptIds: [id] }));
    await savePaper(send, paperId, '课堂练习', questions, at);
    await displayPaperItems(openWorkbook(db, activity), paperId, 1, ['q0', 'q1']);
    await submitAttempt(send, paperId, stableId('quiz-390'), 'attempt-390', { q0: '1', q1: '2' }, at);
    const lesson = await audio(), topic = lesson.bookmarks[lesson.segments.find(s => s.conceptId === concept)!.segmentId]!;
    expect(lesson.segments.filter(s => s.conceptId)).toHaveLength(2);
    const intro = lesson.segments[0]!.segmentId;
    const savedIntro = await save(lesson.bookmarks[intro]);
    expect(savedIntro.status).toBe(200);
    at = '2027-01-04T17:00:00.000Z';
    expect(await save((await audio()).bookmarks[intro])).toEqual(savedIntro);
    expect((await save({ ...topic, commute: lesson.bookmarks[intro]!.commute })).status).toBe(410);
    at = '2027-01-04T09:00:00.000Z';
    const savedTopic = await save(topic);
    expect(savedTopic.status).toBe(200);
    for (const purpose of [['storage'], ['storage', 'teaching']] as const) {
      await mutateFactAccess(db, concept, { purpose: [...purpose], bumpEpoch: true });
      for (const old of Object.values(lesson.bookmarks)) expect((await save(old)).status).toBe(410);
    }
    const renewed = (await audio()).bookmarks[topic.commute.segmentId]!;
    expect(renewed.commute.basis).not.toBe(topic.commute.basis);
    expect(await save(renewed)).toEqual(savedTopic);
    expect(await facts()).toHaveLength(4);
    const claim = stableId('refusal-390');
    const { sendAs } = studioTestCommands(db, [activity, companion], 'directive-390', 'teaching');
    await saveTurnDirective(sendAs, claim, '不要推另一主题', { kind: 'learner_request' }, [topics[1][0]]);
    const refused = await audio();
    expect(refused.segments.map(s => s.conceptId)).not.toContain(stableId('other-390'));
    const cycleAccess = async (id: string) => {
      await mutateFactAccess(db, id, { purpose: ['storage'], bumpEpoch: true });
      await mutateFactAccess(db, id, { purpose: ['storage', 'teaching'], bumpEpoch: true });
    };
    await cycleAccess(claim);
    expect((await audio()).segments).toEqual(refused.segments);
    expect((await save(Object.values(refused.bookmarks)[0])).status).toBe(410);
    const crystal = stableId('crystal-390');
    await organizer.rule({ requestId: 'exam-390', expectedRev: null,
      data: { kind: 'exam', date: '2027-01-06', title: '期末', scope: [], weights: [] } });
    await seedStudio(db, async seed => {
      const sourceRefs = ['a', 'b', 'c'].map(key => ({ id: stableId('attempt-390', key), rev: 1, accessEpoch: '0', itemId: 'q' }));
      for (const { id } of sourceRefs) await seed(id, 'activity.workbookAttempt', { feedback: [{ questionId: 'q', result: 'incorrect' }] });
      await seed(crystal, 'companion.mistakeCrystal', { conceptId: concept, patternKey: 'unit', rule: '先检查单位', sourceRefs });
    });
    const exam = await audio(), mistake = exam.segments.find(s => s.sourceFactId)!;
    expect(mistake.sourceFactId).toBe(stableId('misconception', concept, 'unit'));
    await cycleAccess(crystal);
    expect((await audio()).segments).toEqual(exam.segments);
    expect((await save(exam.bookmarks[mistake.segmentId])).status).toBe(410);
    expect(await facts()).toHaveLength(4);
  } finally { await close(); }
});

studioPgTest('MAN-675 明日预演独立取练习证据，今日过滤与排程不变', async db => {
  const [activity, content, plan] = await loadStudioTestModules('activity', 'content', 'plan');
  const { send } = studioTestCommands(db, [activity, content, plan], 'man675-tomorrow', 'storage');
  const now = new Date().toISOString();
  const timeZone = localTzParams().get('timeZone')!;
  const idOf = (key: string) => factId(stableId('man675-tomorrow', key));
  const concepts = Array.from({ length: 8 }, (_, i) => idOf(`concept-${i}`));
  await createStudyConcepts(send, idOf('note'), '轮转笔记', '概念轮转', concepts.map((id, i) => [id, `轮转概念${i}`]));
  const paperId = idOf('paper'), attemptId = idOf('attempt');
  const questions = concepts.map((conceptId, i) => ({
    id: `q${i}`, kind: 'exact', prompt: `解方程 x+4=${i + 6}`, answers: ['2'], selfCheck: false, conceptIds: [conceptId],
  }));
  await savePaper(send, paperId, '轮转卷', questions, new Date(Date.parse(now) - 60_000).toISOString());
  await displayPaperItems(openWorkbook(db, activity), paperId, 1, questions.map(q => q.id));
  await submitAttempt(send, paperId, attemptId, attemptId, Object.fromEntries(questions.map(q => [q.id, '2'])), now);
  const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => now);
  const deriver = loadedDeriver<unknown, TodayInput, TodayPlan>(plan, `${planTodayDeriver}@1`, 'plan.today');
  using derive = vi.spyOn(deriver, 'derive');
  using preview = vi.spyOn(todayExtras, 'resolveTomorrowWarmupPreview');
  const practiceKeys = (input: TodayInput) => {
    const ids = input.candidates.filter(c => c.id.startsWith('concept:')).map(c => c.id);
    const stats = { correct: 1, total: 1, lastAtMs: Date.parse(now) };
    expect(input.practice).toEqual(Object.fromEntries(ids.map(id => [id, stats])));
    return ids;
  };
  const readKeys = async (duration?: string) => {
    derive.mockClear();
    preview.mockClear();
    await organizer.today(new URLSearchParams({ timeZone, ...(duration && { duration }) }));
    return [practiceKeys(derive.mock.calls[0]![0] as TodayInput), practiceKeys(preview.mock.calls[0]![3]!)] as const;
  };
  const [today, tomorrow] = await readKeys();
  expect(today).toHaveLength(6);
  expect(tomorrow).toHaveLength(6);
  expect(tomorrow.some(id => !today.includes(id))).toBe(true);
  expect(await readKeys('3min')).toEqual([[], tomorrow]);
});

studioPgTest('MAN-485 同机会仅锁定首答，旧页收敛且新机会独立计入', async db => {
  const { deckId, origin, close } = await man485Setup(db);
  try {
    const api = studioJsonApi<Record<string, unknown>>(origin);
    const res = await api('GET', `/api/memorize/session?deck=${deckId}&timeZone=UTC`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const first = res.body as { day: string; cards: { key: string; opportunity: string }[] };
    const day = first.day, alpha = first.cards[0]!;
    const facts = async () => (await db.query<{ data: { createdAt: string; signal: Record<string, unknown> } }>(
      "SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=" +
      "(f.learner_id,f.id,f.current_rev) WHERE f.learner_id=$1 AND f.type='learner.vocabEncounter' ORDER BY f.id",
      [studioLearner])).rows.map(row => row.data);
    const post = (opportunity: string, requestId: string, outcome: string, hintUsed = false, latencyMs = 120) =>
      api('POST', '/api/memorize/encounter', {
        key: 'alpha', lang: 'en', deckId, day, opportunity, requestId, deletionWatermark: '0',
        signal: { outcome, hintUsed, latencyMs, taskMode: 'recognize', sourceOrigin: 'imported' } });
    const locked = await post(alpha.opportunity, 'man485-first-request', 'incorrect');
    expect(locked).toMatchObject({ status: 200, body: { requestId: 'man485-first-request' } });
    const stale = await post(alpha.opportunity, 'man485-other-page-request', 'correct');
    expect(stale).toMatchObject({ status: 200, body: { converged: true, requestId: 'man485-first-request' } });
    expect((await post(alpha.opportunity, 'man485-first-request', 'incorrect')).status).toBe(200);
    const recorded = await facts();
    expect(recorded).toHaveLength(1);
    const scope = vocabScheduleKey({ deckId, lang: 'en', key: 'alpha' });
    const nextOpportunity = memorizeOpportunity(scope, { updatedAt: recorded[0]!.createdAt, encounters: 1 });
    const revealed = await post(nextOpportunity, 'man485-revealed-request', 'revealed', true, 300);
    expect(revealed).toMatchObject({ status: 200, body: { requestId: 'man485-revealed-request' } });
    const upgrade = await post(nextOpportunity, 'man485-upgrade-request', 'correct');
    expect(upgrade).toMatchObject({ status: 200, body: { converged: true, requestId: 'man485-revealed-request' } });
    const updated = await facts();
    expect(updated).toMatchObject([
      { opportunity: alpha.opportunity, signal: { outcome: 'incorrect', hintUsed: false, latencyMs: 120 } },
      { opportunity: nextOpportunity, signal: { outcome: 'revealed', hintUsed: true, latencyMs: 300 } },
    ]);
    const freshOpportunity = memorizeOpportunity(scope, { updatedAt: updated[1]!.createdAt, encounters: 2 });
    const independent = await post(freshOpportunity, 'man485-new-opportunity', 'correct');
    expect(independent).toMatchObject({ status: 200, body: { requestId: 'man485-new-opportunity' } });
    expect(independent.body).not.toHaveProperty('converged');
    expect(await facts()).toHaveLength(3);
  } finally { await close(); }
}, { timeout: 60_000 });
