import { expect } from 'vitest';
import { commandId, eraseOriginal, factId, listLiveFactRows, type Revision } from '@mangekyo/kernel/host-api';
import { workbookPresentationType } from '@mangekyo/module-activity/views/workbook-presentation-values';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { loadExposedQuestionIds, openIqdb } from '../../knowledge/iqdb.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  displayPaperItems, mutateFactAccess, questionAssessmentContract, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import {
  readyVerification, readVerificationContext, seedVerification,
} from '../../companion/test/fixtures/question-verification.ts';
import { openWorkbook } from '../workbook.ts';
import { openClassrooms } from '../classroom.ts';

studioPgTest('MAN-672 S2 仅授权且送达的题库题回写，许可、备课、暂缓与重放不增加曝光', async db => {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const hooks = createStudioCommandHooks();
  const book = openWorkbook(db, activity);
  const rooms = openClassrooms(db, activity, hooks);
  const host = studioHost(db);
  const bank = openIqdb(db, false, async () => { throw Error(); }, content, hooks);
  const { send } = studioTestCommands(db, [content], 'display', 'storage');
  const id = factId(stableId('exposure-question')), rev = 1 as Revision;
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const material = factId(stableId('display-material'));
  const type = 'activity.textMaterial';
  await write([{
    kind: 'create', id: material, factType: type, purpose: ['storage', 'teaching'], data: { title: 'm', text: 't' },
  }], 1);
  const asset = {
    ...simpleQuestionAsset('sample', '2-1'), ...questionAssessmentContract('1'),
    basis: [{ id: material, rev, type, epoch: '0' }],
  };
  await send('content.saveQuestion', id, { id, purpose: 'teaching', asset });
  const { tick, recheck } = await readVerificationContext(db, studioLearner, id);
  const ref = { id, rev, accessEpoch: '0' as const, recheck };
  const ready = readyVerification(ref, '1');
  await seedVerification(db, studioLearner, ref, tick, 'content/question-verification', ready, true);
  const count = async () => (await bank.questions()).questions.find(q => q.id === id)?.exposureCount ?? 0;
  const records = () => host.snapshot(tx => listLiveFactRows(tx, {
    types: [workbookPresentationType], purpose: 'teaching', jsonField: ['kind', 'bank_display'],
  }));
  const paper = await host.lockedTx(tx => book.issueBank(tx, {
    requestId: 'exposure-paper', questionRefs: [{ id, rev }],
  }));
  const items = (await book.get(paper.id)).questions.map(q => q.id);
  await displayPaperItems(book, paper.id, 1, items);
  expect(await records()).toHaveLength(0);
  expect(await count()).toBe(0);
  const submission = await book.submit(paper.id, { requestId: 'exposure-answer', answers: { [items[0]!]: '1' } });
  await book.setTeaching(paper.id, submission.attempts[0]!.id, { paperRev: 1, attemptRev: 1, enabled: true });
  expect(await count()).toBe(1);
  expect(await records()).toHaveLength(1);
  const data = { kind: 'question', paper: { id: paper.id, rev: 2 }, items };
  const permit = await book.recordPresentation(paper.id, { ...data, phase: 'permit' });
  await expect(book.recordPresentation(paper.id, { ...data, phase: 'displayed', permit: id })).rejects.toThrow();
  expect(await records()).toHaveLength(1);
  const deliver = () => book.recordPresentation(paper.id, { ...data, phase: 'displayed', ...permit });
  await Promise.all([deliver(), deliver()]);
  expect(await count()).toBe(1);
  const prepare = (requestId: string, prompt = '2-1') => rooms.prepInBackground({
    requestId, topic: 't', blocks: [{
      id: 'check', kind: 'question', title: 'q', questionRef: { source: 'iqdb', id, rev },
      snapshot: { prompt, kind: 'short-answer' },
    }],
  });
  const room = await prepare('exposure-room');
  const show = (lesson = room) => rooms.recordQuestionDisplay(factId(lesson.id), 'check', { rev: lesson.rev });
  await expect(rooms.recordQuestionDisplay(room.id, 'check', { rev: room.rev + 1 })).rejects.toThrow();
  await show(await prepare('wrong-prompt', 'unrelated'));
  expect(await count()).toBe(1);
  await Promise.all([show(), show()]);
  expect(await count()).toBe(2);
  expect((await host.snapshot(loadExposedQuestionIds)).has(id)).toBe(true);
  for (const [index, target] of [id, material].entries()) {
    const marker = factId(stableId('memory-hold', target));
    await write([{
      kind: 'create', id: marker, factType: 'companion.memoryHold', purpose: ['storage'], data: { target, held: true },
    }], 2 * index + 2);
    const heldRoom = await prepare('display-held-' + index);
    await show(heldRoom);
    expect(await count()).toBe(0);
    expect((await host.snapshot(loadExposedQuestionIds)).has(id)).toBe(false);
    await write([{
      kind: 'correct', id: marker, expectedRev: rev, data: { target, held: false },
    }], 2 * index + 3);
    await show(heldRoom);
    expect(await count()).toBe(2);
  }
  await mutateFactAccess(db, material, { purpose: ['storage'] });
  await show(await prepare('storage-only'));
  expect(await count()).toBe(0);
  expect(await records()).toHaveLength(2);
  await mutateFactAccess(db, material, { purpose: ['storage', 'teaching'] });
  expect(await count()).toBe(2);
  await mutateFactAccess(db, id, { purpose: ['storage'] });
  await show(await prepare('revoked-question'));
  expect(await count()).toBe(0);
  expect(await records()).toHaveLength(2);
  await mutateFactAccess(db, id, { purpose: ['storage', 'teaching'] });
  expect(await count()).toBe(2);
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-q')), root: id, expectedRev: 1,
  }, async () => ({ ids: [id], commandTypes: [], hasObject: false }), async () => {});
  await show(await prepare('erased-question'));
  expect(await count()).toBe(0);
  expect((await host.snapshot(loadExposedQuestionIds)).has(id)).toBe(false);
  expect(await records()).toHaveLength(2);
});

studioPgTest('MAN-672 S2 真实 UI 顺序下多题展示后授权补记、旧卷版结果页按当前卷头累计且重复展示不重复计', async db => {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const hooks = createStudioCommandHooks();
  const book = openWorkbook(db, activity);
  const host = studioHost(db);
  const bank = openIqdb(db, false, async () => { throw Error(); }, content, hooks);
  const { send } = studioTestCommands(db, [content], 'display', 'storage');
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const material = factId(stableId('ui-material'));
  const materialType = 'activity.textMaterial';
  await write([{
    kind: 'create', id: material, factType: materialType, purpose: ['storage', 'teaching'], data: { title: 'm', text: 't' },
  }], 1);
  const questions: { id: ReturnType<typeof factId>; rev: Revision }[] = [];
  for (const [index, label] of ['a', 'b', 'c'].entries()) {
    const id = factId(stableId('ui-exposure-question', label));
    await send('content.saveQuestion', id, {
      id, purpose: 'teaching',
      asset: {
        ...simpleQuestionAsset(label, `1+${index + 1}`), ...questionAssessmentContract('1'),
        basis: [{ id: material, rev: 1 as Revision, type: materialType, epoch: '0' }],
      },
    });
    const { tick, recheck } = await readVerificationContext(db, studioLearner, id);
    const ref = { id, rev: 1 as Revision, accessEpoch: '0' as const, recheck };
    await seedVerification(db, studioLearner, ref, tick, 'content/question-verification', readyVerification(ref, '1'), true);
    questions.push({ id, rev: 1 as Revision });
  }
  const count = async (id: ReturnType<typeof factId>) =>
    (await bank.questions()).questions.find(q => q.id === id)?.exposureCount ?? 0;
  const records = () => host.snapshot(tx => listLiveFactRows(tx, {
    types: [workbookPresentationType], purpose: 'teaching', jsonField: ['kind', 'bank_display'],
  }));
  const paper = await host.lockedTx(tx => book.issueBank(tx, { requestId: 'ui-paper', questionRefs: questions }));
  const detail = await book.get(paper.id);
  const item = (id: ReturnType<typeof factId>) => {
    const found = detail.questions.find(q => q.sourceQuestionRef?.id === id);
    if (!found) throw Error('缺少试卷题位');
    return found.id;
  };
  const items = questions.map(q => item(q.id));
  const show = async (rev: number, ids: string[], attemptRef?: { id: string; rev: number }) => {
    const base = { kind: 'question' as const, paper: { id: paper.id, rev }, items: ids, ...(attemptRef ? { attemptRef } : {}) };
    const { permit } = await book.recordPresentation(paper.id, { ...base, phase: 'permit' }) as { permit: string };
    return await book.recordPresentation(paper.id, { ...base, phase: 'displayed', permit });
  };
  // 作答期逐题展示两题；尚未授予教学用途，不落曝光。
  await show(1, [items[0]!]);
  await show(1, [items[1]!]);
  expect(await count(questions[0]!.id)).toBe(0);
  expect(await count(questions[1]!.id)).toBe(0);
  expect(await records()).toHaveLength(0);
  const submission = await book.submit(paper.id, {
    requestId: 'ui-attempt', paperRev: 1, answers: Object.fromEntries(items.map(id => [id, '1'])),
  });
  const attemptId = submission.attempts[0]!.id;
  expect(submission.attempts[0]!.paperRev).toBe(1);
  const taught = await book.setTeaching(paper.id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  const attempt = taught.attempts.find(a => a.id === attemptId)!;
  expect(taught.revision).toBe(2);
  expect(attempt.rev).toBe(2);
  expect(await count(questions[0]!.id)).toBe(1);
  expect(await count(questions[1]!.id)).toBe(1);
  expect(await count(questions[2]!.id)).toBe(0);
  const backfilled = await records();
  expect(backfilled).toHaveLength(2);
  const paperRow = (await host.snapshot(tx => listLiveFactRows(tx, {
    types: ['activity.workbookPaper'], ids: [paper.id],
  })))[0]!;
  for (const row of backfilled) {
    expect(row.data).toMatchObject({ owner: { id: paper.id, rev: 2 }, epoch: paperRow.accessEpoch });
  }
  // 结果页仍用提交时固定的 attempt.paperRev=1 请求呈现：按当前卷头授权链累计新题位，重复展示去重。
  const attemptRef = { id: attemptId, rev: attempt.rev! };
  await show(1, [items[2]!], attemptRef);
  expect(await count(questions[2]!.id)).toBe(1);
  expect(await records()).toHaveLength(3);
  await show(1, [items[0]!], attemptRef);
  await show(1, [items[2]!], attemptRef);
  expect(await count(questions[0]!.id)).toBe(1);
  expect(await count(questions[1]!.id)).toBe(1);
  expect(await count(questions[2]!.id)).toBe(1);
  expect(await records()).toHaveLength(3);
  expect((await host.snapshot(loadExposedQuestionIds)).size).toBeGreaterThanOrEqual(3);
});
