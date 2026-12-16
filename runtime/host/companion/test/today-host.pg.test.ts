import { expect, vi } from 'vitest';
import { commandId, eraseOriginal, learnerId, listFactsStatus } from '@mangekyo/kernel/host-api';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { planTodayDeriver } from '@mangekyo/module-plan/views/today';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { workbookPaperType, workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import { captureMaterial } from '@mangekyo/module-capture/views/intake-document';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { vocabDeckChunkId, vocabDeckChunkType, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { workbookAppealGradeType } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { openIntake } from '../../core/intake.ts';
import { openCarePause } from '../../core/care-pause.ts';
import * as identity from '../../core/identity.ts';
import { loadedDeriver, stableId, studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { openMemorize } from '../../classroom-workbook/memorize.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { displayPaperItems, mutateFactAccess, seedRubricAssessment, seedStudioFact, simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';
import { startStudioHttp, studioJsonApi, uploadForm } from './fixtures/studio-http.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';

const hooks = { onFactsChanged: async () => {} };
const numericQ = { id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: null };
const localTzParams = () => new URLSearchParams({ timeZone: new Date().getUTCHours() >= 12 ? 'America/Los_Angeles' : 'Asia/Tokyo' });
const yesterday = () => new Date(Date.now() - 86_400_000).toISOString();

type Send = ReturnType<typeof studioTestCommands>['send'];

function savePaper(send: Send, id: string, title: string, questions: object[], savedAt = new Date().toISOString(), key = 'paper') {
  return send('activity.saveWorkbookPaper', key, { id, data: { title, materialId: null, savedAt, questions } });
}

function submitAttempt(send: Send, paperId: string, id: string, requestId: string,
  answers: Record<string, string>, submittedAt = new Date().toISOString()) {
  return send('activity.submitWorkbookAttempt', 'attempt', { id, data: { paperId, requestId, submittedAt, answers } });
}

studioPgTest('MAN-379/407 今天只归因本次返卷中当前获准、已判定且能定位科目的失分', async db => {
  const [activity, plan] = await loadStudioTestModules('activity', 'plan');
  let date = '2027-01-05';
  const now = () => date + 'T12:00:00.000Z';
  const organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, now);
  const { send } = studioTestCommands(db, [activity], 'man379', 'storage');
  const config = openStudioTestConfig('man407-', {}, { intake: true });
  const intake = openIntake(db, ...await loadStudioTestModules('capture', 'content'));
  const { origin, close } = await startStudioHttp(db, { organizer, intake, workbook: openWorkbook(db, activity) });
  const api = studioJsonApi<Awaited<ReturnType<typeof organizer.today>>>(origin);
  const today = async () => {
    const res = await api('GET', '/api/today?timeZone=UTC');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const scope = ['物理', '化学', '生物'], materialId = stableId('intake-material', 'man407-first');
  const seal = async (requestId: string, hour: string, paper = false) => {
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2027-01-05T' + hour + ':00:00.000Z');
    try {
      const body = uploadForm({
        requestId: 'man407-' + requestId, title: '【考后封存】期末卷', purposePreset: 'save_only',
        deletionWatermark: (await intake.lifecycle.state()).watermark,
        intent: paper ? 'exam-return' : undefined,
      }, [{ filename: 'exam.txt', mediaType: 'text/plain', content: requestId }]);
      const res = await fetch(origin + '/api/intake', { method: 'POST', body });
      expect(res.status).toBe(201);
      const receipt = await res.json() as { id: string; teaching: boolean; examReturn?: true };
      expect(receipt.teaching).toBe(false);
      expect(receipt.examReturn).toBe(paper || undefined);
      return receipt.id;
    } finally { vi.useRealTimers(); }
  };
  const share = (id: string, enabled = true) => send('activity.setWorkspaceTeaching', id + enabled, { id, expectedRev: enabled ? 1 : 2, enabled });
  const submit = async (name: string, answers: Record<string, string>, sourceId: string | null = materialId) => {
    const paperId = stableId('paper', name), id = stableId('attempt', name);
    const at = sourceId ? '2027-01-05T12:00:00.000Z' : '2027-01-02T09:00:00.000Z';
    const questions = Object.keys(answers).map(key => ({
      ...(key === 'pending' ? { kind: 'rubric', prompt: '说明理由', rubric: '解释', rubricVersion: workbookRubricVersion, explanation: null } : numericQ),
      id: key, conceptIds: (key === 'mixed' ? ['a', 'b'] : [key === 'b' ? 'b' : 'a']).map(k => stableId('concept', k)),
    }));
    await send('activity.saveWorkbookPaper', name, { id: paperId, data: { title: name, materialId: sourceId, savedAt: at, questions } });
    await share(paperId);
    await send('activity.submitWorkbookAttempt', name + '-attempt', { id, data: { paperId, requestId: name, submittedAt: at, answers } });
    await share(id);
    return id;
  };
  try {
    await organizer.rule({ requestId: 'exam-379', expectedRev: null, data: { kind: 'exam', date: '2027-01-04', title: '期末', scope, weights: [] } });
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      for (const [key, subject] of [['a', 'physics'], ['b', '化学']] as const)
        await seedStudioFact(tx, tick, stableId('concept', key), 'activity.workspaceEntry',
          { kind: 'concept', title: key, body: key, basis: [], tags: ['学科：' + subject], links: [] }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, stableId('policy'), 'plan.triagePolicy', { entries: [{ scopeId: '化学', tier: 'parked' }] }, ['storage']);
    }));
    await submit('before-exam', { a: '3' }, null);
    expect((await today()).examLossAttribution).toBeUndefined();
    await seal('journal', '09');
    expect((await today()).postExamAutopsy).toMatchObject({ state: 'none', returnedCount: 0, originalHref: null, windowEndsAt: null });
    expect(await seal('first', '10', true)).toBe(materialId);
    const enable = (id: string) => api('POST', '/api/materials/' + id + '/enable-learning', {
      expectedRev: 1, expectedMaterialRev: 1, teachingConfirmed: true, unsealConfirmed: true, backgroundResearch: false,
    });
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
    expect(one.postExamAutopsy?.correction?.href).toBe(
      '/papers/' + stableId('paper', 'one-loss') + '?from=%2Ftoday&attempt=' + first + '&item=q1',
    );
    const target = await api('GET', '/api/papers/' + stableId('paper', 'one-loss'));
    expect(target.body).toMatchObject({ attempts: [expect.objectContaining({ id: first, correctionItemIds: expect.arrayContaining(['q1']) })] });
    await seal('after', '11');
    const after = await today();
    expect(after.postExamAutopsy).toEqual(one.postExamAutopsy);
    expect(after.examLossAttribution).toEqual(one.examLossAttribution);
    const other = await seal('second', '12', true);
    const split = await today();
    expect(split.postExamAutopsy).toMatchObject({
      returnedCount: 2, windowEndsAt: '2027-01-07T12:00:00.000Z', originalHref, correction: one.postExamAutopsy?.correction,
      originals: [{ originalHref, exposure: 'consented' }, { originalHref: '/materials/saved/' + other, exposure: 'none' }],
    });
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
    date = '2027-01-06';
    await organizer.rule({ requestId: 'exam-379-next', expectedRev: null, data: { kind: 'exam', date, title: '下场', scope, weights: [] } });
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
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, originalId, captureSourceType, {
      kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: now(), unit: { kind: 'capture', title: '答题照片', blocks: [] },
      originals: [{ blobRef: originalId, name: 'a.png', mediaType: 'image/png', size: 12, sha256: 'c'.repeat(64) }],
      workbookAttachment: { paperId, itemId: 'a', scope: 'inherit' },
    }, ['storage', 'teaching'])));
    await send('activity.submitWorkbookAttempt', 'photo-only', { id: attemptId, data: {
      paperId, requestId: 'photo-only', submittedAt: now(), answers: {}, questionAttachments: { a: [{ originalId, rev: 1 }] },
    } });
    await share(attemptId);
    expect((await today()).examLossAttribution).toBeUndefined();
    const paperPath = '/api/papers/' + paperId;
    const correct = (itemId = 'a', attemptRev = 2) => api('POST', paperPath + '/attempts/' + attemptId + '/corrections', {
      itemId, attemptRev, requestId: 'photo-correction', note: '漏写单位',
    });
    expect((await correct()).status).toBe(403);
    const gradeId = stableId(workbookAppealGradeType, paperId, attemptId, 'a', '2');
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, gradeId, workbookAppealGradeType, {
      paperId, attemptId, itemId: 'a', attemptRev: 2, verdict: 'partial', resolvedAt: now(),
      basis: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
        inputs: [{ kind: 'fact', mode: 'following', id: originalId, rev: 1, accessEpoch: '0' }] },
    }, ['storage', 'teaching'])));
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
  } finally { await close(); config.close(); }
});

studioPgTest('MAN-446 配对交入双端获准才影响今天选词、实际背诵与首切', async db => {
  const [activity, plan, capture, content] = await loadStudioTestModules('activity', 'plan', 'capture', 'content');
  const organizer = openOrganizer(db, activity, plan, hooks);
  const config = openStudioTestConfig('man446-', {}, { intake: true });
  const intake = openIntake(db, capture, content);
  const { origin, close } = await startStudioHttp(db, { organizer, intake, routePacks: [openMemorize(db, hooks).routes] });
  const deckId = stableId('deck'), hold = stableId('hold'), grant = ['storage', 'teaching'];
  const words = ['red', 'blue', 'green', 'black', 'white', 'pink', 'yellow', 'purple', 'silver', 'bronze'];
  const mark = stableId('mark'), cue = stableId('cue'), questionMark = stableId('question-mark');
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
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      const entries = words.map(head => ({ head, lang: 'en', gloss: head, mediaKeys: [], tags: [] }));
      await seedStudioFact(tx, tick, deckId, vocabDeckType, { title: '词书', lang: 'en', enabled: true,
        entryCount: entries.length, mediaCount: 0, mediaManifest: [], importedAt: yesterday() }, ['storage']);
      await seedStudioFact(tx, tick, vocabDeckChunkId(deckId, 0), vocabDeckChunkType, { deckId, entries, index: 0 }, ['storage']);
      await seedStudioFact(tx, tick, stableId('independent'), materialType, { title: '笔记', text: 'silver' }, grant);
    }));
    const control = await read();
    expect(control).toEqual({ keys: ['silver', ...words.slice(0, 7)], hits: 1, cut: false });
    const text = 'bronze ' + '一段独立阅读材料。'.repeat(180);
    const saved = await intake.capture({ requestId: 'man446-intake', deletionWatermark: '0', purposePreset: 'learning',
      title: '文档', filename: 'read.txt', bytes: Buffer.from(text) });
    if (!('id' in saved)) throw Error();
    const doc = identity.intakeIdFor(factId(saved.id));
    expect(await read()).toEqual({ keys: ['silver', 'bronze', ...words.slice(0, 6)], hits: 2, cut: true });
    const source = { materialId: saved.id, materialRev: 1 };
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, cue, 'learner.vocabCue', { ...source, state: 'stuck', word: 'bronze', offset: 0 }, ['teaching']);
      await seedStudioFact(tx, tick, mark, 'learner.studyMark', {
        ...source, kind: 'material', head: 'bronze', language: 'en', region: 'passage', start: 0, end: 6,
      }, grant);
    }));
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
      ...simpleQuestionAsset('purple', 'bronze'), basis: [{ id: saved.id, rev: 1, type: materialType, epoch: original!.accessEpoch }],
    } });
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      const paper = { title: '练习', savedAt: yesterday() }, item = { ...numericQ, prompt: 'bronze' };
      await seedStudioFact(tx, tick, stableId('linked'), workbookPaperType, { ...paper, materialId: saved.id, questions: [item] }, grant);
      await seedStudioFact(tx, tick, paperId, workbookPaperType, {
        ...paper, materialId: null, questions: [{ ...item, sourceQuestionRef: { id, rev: 1 } }],
      }, grant);
      await seedStudioFact(tx, tick, questionMark, 'learner.studyMark', { kind: 'question', paperId, paperRev: 1,
        questionId: item.id, head: item.prompt, language: 'en', region: 'stem', start: 0, end: 6 }, grant);
    }));
    const questionStatus = async () => (await fetch(origin + '/api/memorize/card?id=' + questionMark)).status;
    expect(await questionStatus()).toBe(200);
    expect(await read(200)).toMatchObject({ keys: both.keys, hits: both.hits });
    const [question] = await db.tx({ learner: studioLearner }, tx => listFactsStatus(tx, [id]));
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, stableId('concept'), 'activity.workspaceEntry', { kind: 'concept', title: 'yellow', body: '词义',
        tags: [], links: [], basis: [{ id, rev: 1, epoch: question!.accessEpoch }] }, grant)));
    expect((await read(200)).hits).toBe(3);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, hold, 'companion.memoryHold', { target: doc, held: true }, ['storage'])));
    expect(await questionStatus()).toBe(404);
    expect(await read()).toEqual(control);
    await mutateFactAccess(db, [hold, doc], { retract: true });
    expect(await read()).toEqual(control);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await tx.insert('tombstones', { learner_id: studioLearner, id: doc, kind: 'fact', generation: tick });
      await tx.query('DELETE FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [studioLearner, doc]);
      await tx.query('DELETE FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, doc]);
    }));
    expect(await read()).toEqual(control);
  } finally { await close(); config.close(); }
});

studioPgTest('MAN-375 首周次日先开原卷订正，另有同概念不同题才换题', async db => {
  const [activity, plan] = await loadStudioTestModules('activity', 'plan');
  const organizer = openOrganizer(db, activity, plan, hooks);
  const { send } = studioTestCommands(db, [activity], 'man375', 'storage');
  const concept = stableId('man375-concept'), original = stableId('man375-paper'), next = stableId('man375-next');
  const share = (id: string) => send('activity.setWorkspaceTeaching', id, { id, expectedRev: 1, enabled: true });
  await send('activity.saveWorkspaceEntry', 'concept', {
    id: concept, entry: { kind: 'concept', title: '加法', body: '合并数量', tags: [], links: [] }, basis: [],
  });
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
    numericQ, { id: 'q2', kind: 'rubric', prompt: '解释等式', rubric: '说明算理', rubricVersion: workbookRubricVersion, explanation: null },
  ]);
  const attemptId = stableId('wb-attempt', 'pending-corrections');
  const attempt = (await submitAttempt(send, paperId, attemptId, 'pc-attempt-1', { q1: '9', q2: '接近' })).wrote[0]!;
  await seedRubricAssessment(db, {
    id: stableId('wb-rubric', 'pending-corrections'), paperId, attemptId: attempt.id, questionId: 'q2',
    requestId: 'pc-rubric', rubric: '说明算理', verdict: 'partial', feedback: '不完整', evidence: ['接近'],
  });

  const first = await today();
  expect(first.anxious).toBe(false);
  expect(first.items[0]?.candidate.id).toBe(`correction:${paperId}@1`);
  expect(first.items[0]?.candidate.pendingCorrection)
    .toMatchObject({ incorrectCount: 1, partialCount: 1, itemIds: ['q1', 'q2'], attemptId: attempt.id, attemptRev: attempt.rev });
  expect(first.items[0]?.why.join(' ')).toContain('未订正');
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
    data: { kind: 'exam', date: examDate, title: '订正卷考试', scope: [], weights: [] },
  });
  await organizer.rule({
    requestId: 'pc-anxious', expectedRev: null,
    data: { kind: 'session', date: first.day, condition: 'anxious', minutes: 15,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
  });
  const examToday = await today();
  expect(examToday.anxious).toBe(true);
  expect(examToday.examTaper).toMatchObject({
    stage: 'steady', date: examDate, title: '订正卷考试',
    reviews: [{ title: first.items[0]?.candidate.title, open: { kind: 'activity', id: paperId, rev: 1 } }],
  });

  const snapshots = vi.spyOn(db, 'snapshot');
  const todayDeriver = loadedDeriver(plan, `${planTodayDeriver}@1`, 'plan.today');
  const derive = vi.spyOn(todayDeriver, 'derive');
  try {
    expect(examToday.examTaper?.pocketTopics).toEqual(['订正卷']);
    const sheet = await organizer.pocketCheatsheet(localTzParams());
    expect(sheet.data.panels.flatMap(panel => panel.items).filter(item => item.tag === '考前防雷').map(item => item.title))
      .toEqual(examToday.examTaper?.pocketTopics);
    const audio = await organizer.commuteAudio(localTzParams());
    expect(audio.segments.some(segment => segment.spokenText.includes('订正卷'))).toBe(true);
    expect(derive).not.toHaveBeenCalled();
    expect(snapshots).toHaveBeenCalledTimes(2);
  } finally {
    derive.mockRestore();
    snapshots.mockRestore();
  }

  for (const [key, itemId] of [['correction', 'q1'], ['correction-rubric', 'q2']] as const) {
    await send('activity.recordWorkbookCorrection', key, {
      id: stableId('wb-correction', key), data: { paperId, attempt: { id: attempt.id, rev: attempt.rev }, itemId },
    });
  }
  const corrected = await today();
  expect(corrected.items.every(item => !item.candidate.id.startsWith('correction:'))).toBe(true);
  expect(corrected.examTaper?.reviews.some(review => review.open.id === paperId)).toBe(false);
  const updated = await organizer.pocketCheatsheet(localTzParams());
  expect(updated.data.panels.flatMap(panel => panel.items).some(item => item.tag === '考前防雷')).toBe(false);
});

studioPgTest('empty today enables builtin pack when noModel probe is true or debugPack=1, omits when model available, and yesterday completion resumes', async db => {
  const [activity, plan] = await loadStudioTestModules('activity', 'plan');
  let modelUnavailable = false;
  const organizer = openOrganizer(db, activity, plan, hooks, undefined, async () => modelUnavailable);
  const today = (opts?: { lastOpenedAt?: string; debugPack?: boolean }) =>
    organizer.today(new URLSearchParams({
      ...Object.fromEntries(localTzParams()),
      ...(opts?.lastOpenedAt ? { lastOpenedAt: opts.lastOpenedAt } : {}),
      ...(opts?.debugPack ? { debugPack: '1' } : {}),
    }));

  const defaultEmpty = await today();
  expect(defaultEmpty.items).toEqual([]);
  expect(defaultEmpty.protectedItems).toEqual([]);

  modelUnavailable = true;
  const noModelToday = await today();
  expect(noModelToday.items[0]?.candidate.id.startsWith('pack/')).toBe(true);
  modelUnavailable = false;

  const packCandidate = (await today({ debugPack: true })).items[0]?.candidate;
  expect(packCandidate?.open).toMatchObject({ kind: 'pack', rev: 1 });
  expect(packCandidate?.id.startsWith('pack/')).toBe(true);
  await organizer.submit({ id: packCandidate!.open!.id, rev: packCandidate!.open!.rev, requestId: 'continuity-pack-attempt', choice: 0, consent: 'teaching' });
  const afterPack = await today({ debugPack: true });
  expect(afterPack.protectedItems[0]?.state).toBe('completed');
  expect(afterPack.protectedItems.some(item => item.id === packCandidate!.id && item.state === 'completed')).toBe(true);
  expect((await today()).protectedItems.some(item => item.id.startsWith('pack/'))).toBe(false);

  const { send } = studioTestCommands(db, [activity, plan], 'today-continuity', 'storage', { hooks });
  const paperId = factId(stableId('today-continuity', 'paper'));
  await savePaper(send, paperId, '昨天的复习卷', [numericQ]);
  const attemptId = factId(stableId('today-continuity', 'attempt'));
  await submitAttempt(send, paperId, attemptId, 'continuity-attempt', { q1: '2' }, yesterday());

  const resumed = await today({ lastOpenedAt: yesterday() });
  expect(resumed.continuity).toMatchObject({ completedTitle: '昨天的复习卷', nextTitle: resumed.items[0]?.candidate.title });
});

studioPgTest('新材料按真实保存时间进入今天并在衍生后退场', async db => {
  const [activity, plan, companion, capture, content] = await loadStudioTestModules('activity', 'plan', 'companion', 'capture', 'content');
  const gate = openCarePause(db, companion);
  const organizer = openOrganizer(db, activity, plan, hooks, gate);
  const { send } = studioTestCommands(db, [capture, content, activity, plan], 'cmd', 'storage', {
    hooks, crossModuleWrites: { [captureMaterial]: { create: [materialType] } },
  });
  const saveMaterial = async (key: string, savedAt?: string) => {
    const id = factId(stableId('material', key));
    await send(captureMaterial, key, { id, data: { title: key, text: key, ...(savedAt ? { savedAt } : {}) } });
    return id;
  };
  const legacyId = await saveMaterial('legacy');
  const materialId = await saveMaterial('fresh', new Date().toISOString());
  const paperId = factId(stableId('wb-paper', 'fresh-material'));
  await savePaper(send, paperId, '错题卷', [numericQ]);
  await submitAttempt(send, paperId, stableId('wb-attempt', 'fresh-material'), 'fresh-attempt', { q1: '9' });

  const today = await organizer.today(localTzParams());
  expect(today.items[0]?.candidate.id).toBe(`correction:${paperId}@1`);
  expect(today.items[1]?.candidate.id).toBe(`material:${materialId}@1`);
  expect(today.items.every(({ candidate }) => candidate.id !== `material:${legacyId}@1`)).toBe(true);
  await expect(organizer.open(new URLSearchParams({ kind: 'material', id: materialId, rev: '1' })))
    .resolves.toEqual({ kind: 'material', id: materialId, rev: 1, href: '/materials/saved/' + materialId });

  await gate.pause('fresh-pause');
  expect((await organizer.today(localTzParams())).items.every(({ candidate }) =>
    !candidate.id.startsWith('material:') && !candidate.id.startsWith('correction:'))).toBe(true);
  await gate.resume();

  await send('activity.submitTurn', 'turn', { id: stableId('turn', 'fresh-material'), data: { sessionId: materialId, caseId: 'companion',
    parentId: null, answer: '读这份材料', attachment: { id: materialId, title: 'fresh', text: 'fresh', mode: 'ask' },
    allowBackgroundUnderstanding: true, model: 'test', baseUrl: 'http://127.0.0.1:9/v1' } });
  expect((await organizer.today(localTzParams())).items.every(({ candidate }) => candidate.id !== `material:${materialId}@1`)).toBe(true);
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
    const root = factId(first.body.id);
    const { generation } = await eraseOriginal(db, { learner: studioLearner }, {
      actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-390')), root, expectedRev: 1,
    }, async () => ({ ids: [root], commandTypes: ['activity.organizerCreateNote'], hasObject: false }), async () => {});
    expect((await save(request)).status).toBe(409);
    expect((await save({ ...request, deletionWatermark: generation })).status).toBe(410);
    expect((await organizer.snapshot()).notes).toHaveLength(1);
    expect(await facts()).toHaveLength(1);
    at = '2027-01-04T09:00:00.000Z';
    const fresh = (await audio()).bookmarks[segment.segmentId]!;
    expect(fresh.requestId).not.toBe(request.requestId);
    expect((await save(fresh)).status).toBe(200);
    // 安静期只提供休息段。有独立作答后再验证不同主题与开场的书签。
    const [content] = await loadStudioTestModules('content');
    const { send } = studioTestCommands(db, [activity, content], 'man390', 'storage');
    const concept = stableId('concept-390'), paperId = factId(stableId('paper-390')), note = stableId('note-390');
    await send('activity.saveWorkspaceEntry', 'note', {
      id: note, entry: { kind: 'page', title: '课堂笔记', body: '主题与另一主题', tags: [], links: [] }, basis: [],
    }, 'teaching');
    const topics = [[concept, '主题'], [stableId('other-390'), '另一主题']] as const;
    for (const [id, canonicalName] of topics) await send('content.createKnowledgeEntity', id, {
      id, purpose: 'teaching', entity: { kind: 'concept', canonicalName, aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: note, rev: 1, accessEpoch: '0' }] },
    }, 'teaching');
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
    const claim = stableId('refusal-390'), turn = stableId('turn-390'), text = '不要推另一主题';
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, turn, 'activity.studyTurn', { sessionId: turn, caseId: 'companion', memoryVersion: 1, workspaceRevision: 'w1', answer: text });
      await seedStudioFact(tx, tick, claim, 'companion.claim', structuredClaim({
        action: 'remember', origin: 'turn', category: 'refusal', authority: 'directive', text,
        scope: { kind: 'general' }, valid_until: null, supersedes: null,
        refusal: { goal: text, intent_key: 'skip-topic', reopen_condition: { kind: 'learner_request' } },
        evidence_refs: [{ id: turn, rev: 1, accessEpoch: '0', start: 0, excerpt: text }],
      }));
    }));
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
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      const sourceRefs = ['a', 'b', 'c'].map(key => ({ id: stableId('attempt-390', key), rev: 1, accessEpoch: '0', itemId: 'q' }));
      for (const { id } of sourceRefs) await seedStudioFact(tx, tick, id, 'activity.workbookAttempt',
        { feedback: [{ questionId: 'q', result: 'incorrect' }] });
      await seedStudioFact(tx, tick, crystal, 'companion.mistakeCrystal',
        { conceptId: concept, patternKey: 'unit', rule: '先检查单位', sourceRefs });
    }));
    const exam = await audio(), mistake = exam.segments.find(s => s.sourceFactId)!;
    expect(mistake.sourceFactId).toBe(stableId('misconception', concept, 'unit'));
    await cycleAccess(crystal);
    expect((await audio()).segments).toEqual(exam.segments);
    expect((await save(exam.bookmarks[mistake.segmentId])).status).toBe(410);
    expect(await facts()).toHaveLength(4);
  } finally { await close(); }
});
