import { expect } from 'vitest';
import { factId, listLiveFactRows, type Db, type FactId, type Revision } from '@mangekyo/kernel/host-api';
import { workbookPresentationType } from '@mangekyo/module-activity/views/workbook-presentation-values';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { loadExposedQuestionIds, openIqdb } from '../../knowledge/iqdb.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import {
  displayPaperItems, eraseStudioFact, mutateFactAccess, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { openWorkbook } from '../workbook.ts';
import { openClassrooms } from '../classroom.ts';
import { saveVerifiedQuestion } from './workbook-evidence.ts';

async function setupExposureEnv(db: Db, matKey: string) {
  const [activity, content] = await loadStudioTestModules('activity', 'content');
  const hooks = createStudioCommandHooks();
  const host = studioHost(db);
  const book = openWorkbook(db, activity);
  const rooms = openClassrooms(db, activity, hooks);
  const bank = openIqdb(db, false, async () => { throw Error(); }, content, hooks);
  const { send } = studioTestCommands(db, [content], 'display', 'storage');
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const material = factId(stableId(matKey));
  const type = 'activity.textMaterial';
  await write([{
    kind: 'create', id: material, factType: type, purpose: ['storage', 'teaching'], data: { title: 'm', text: 't' },
  }], 1);
  const basis = [{ id: material, rev: 1 as Revision, type, epoch: '0' }];
  const count = async (qid: FactId) => (await bank.questions()).questions.find(q => q.id === qid)?.exposureCount ?? 0;
  const records = () => host.snapshot(tx => listLiveFactRows(tx, {
    types: [workbookPresentationType], purpose: 'teaching', jsonField: ['kind', 'bank_display'],
  }));
  const addQ = (qid: FactId, title: string, prompt: string) =>
    saveVerifiedQuestion(db, send, qid, title, { prompt, extraAsset: { basis } });
  return { host, book, rooms, write, material, count, records, addQ };
}

studioPgTest('MAN-672 S2 仅授权且送达的题库题回写，许可、备课、暂缓与重放不增加曝光', async db => {
  const { host, book, rooms, write, material, count, records, addQ } = await setupExposureEnv(db, 'display-material');
  const id = factId(stableId('exposure-question'));
  const rev = 1 as Revision;
  await addQ(id, 'sample', '2-1');
  const paper = await host.lockedTx(tx => book.issueBank(tx, {
    requestId: 'exposure-paper', questionRefs: [{ id, rev }],
  }));
  const items = (await book.get(paper.id)).questions.map(q => q.id);
  await displayPaperItems(book, paper.id, 1, items);
  expect([(await records()).length, await count(id)]).toEqual([0, 0]);
  const submission = await book.submit(paper.id, { requestId: 'exposure-answer', answers: { [items[0]!]: '1' } });
  await book.setTeaching(paper.id, submission.attempts[0]!.id, { paperRev: 1, attemptRev: 1, enabled: true });
  expect([await count(id), (await records()).length]).toEqual([1, 1]);
  const data = { kind: 'question', paper: { id: paper.id, rev: 2 }, items };
  const permit = await book.recordPresentation(paper.id, { ...data, phase: 'permit' });
  await expect(book.recordPresentation(paper.id, { ...data, phase: 'displayed', permit: id })).rejects.toThrow();
  expect(await records()).toHaveLength(1);
  const deliver = () => book.recordPresentation(paper.id, { ...data, phase: 'displayed', ...permit });
  await Promise.all([deliver(), deliver()]);
  expect(await count(id)).toBe(1);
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
  expect(await count(id)).toBe(1);
  await Promise.all([show(), show()]);
  expect([await count(id), (await host.snapshot(loadExposedQuestionIds)).has(id)]).toEqual([2, true]);
  for (const [index, target] of [id, material].entries()) {
    const marker = factId(stableId('memory-hold', target));
    await write([{
      kind: 'create', id: marker, factType: 'companion.memoryHold', purpose: ['storage'], data: { target, held: true },
    }], 2 * index + 2);
    const heldRoom = await prepare('display-held-' + index);
    await show(heldRoom);
    expect([await count(id), (await host.snapshot(loadExposedQuestionIds)).has(id)]).toEqual([0, false]);
    await write([{ kind: 'correct', id: marker, expectedRev: rev, data: { target, held: false } }], 2 * index + 3);
    await show(heldRoom);
    expect(await count(id)).toBe(2);
  }
  for (const [target, req] of [[material, 'storage-only'], [id, 'revoked-question']] as const) {
    await mutateFactAccess(db, target, { purpose: ['storage'] });
    await show(await prepare(req));
    expect([await count(id), (await records()).length]).toEqual([0, 2]);
    await mutateFactAccess(db, target, { purpose: ['storage', 'teaching'] });
    expect(await count(id)).toBe(2);
  }
  await eraseStudioFact(db, id, stableId('erase-q'), { hasObject: false });
  await show(await prepare('erased-question'));
  expect([await count(id), (await host.snapshot(loadExposedQuestionIds)).has(id), (await records()).length])
    .toEqual([0, false, 2]);
});

studioPgTest('MAN-672 S2 真实 UI 顺序下多题展示后授权补记、旧卷版结果页按当前卷头累计且重复展示不重复计', async db => {
  const { host, book, count, records, addQ } = await setupExposureEnv(db, 'ui-material');
  const questions = await Promise.all(['a', 'b', 'c'].map((label, i) =>
    addQ(factId(stableId('ui-exposure-question', label)), label, `1+${i + 1}`)));
  const paper = await host.lockedTx(tx => book.issueBank(tx, { requestId: 'ui-paper', questionRefs: questions }));
  const detail = await book.get(paper.id);
  const items = questions.map(q => detail.questions.find(d => d.sourceQuestionRef?.id === q.id)!.id);
  const show = async (rev: number, ids: string[], attemptRef?: { id: string; rev: number }) => {
    const base = { kind: 'question' as const, paper: { id: paper.id, rev }, items: ids, ...(attemptRef ? { attemptRef } : {}) };
    const { permit } = await book.recordPresentation(paper.id, { ...base, phase: 'permit' }) as { permit: string };
    return book.recordPresentation(paper.id, { ...base, phase: 'displayed', permit });
  };
  await show(1, [items[0]!]);
  await show(1, [items[1]!]);
  expect([await count(questions[0]!.id), await count(questions[1]!.id), (await records()).length]).toEqual([0, 0, 0]);
  const submission = await book.submit(paper.id, {
    requestId: 'ui-attempt', paperRev: 1, answers: Object.fromEntries(items.map(item => [item, '1'])),
  });
  const attemptId = submission.attempts[0]!.id;
  expect(submission.attempts[0]!.paperRev).toBe(1);
  const taught = await book.setTeaching(paper.id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  const attempt = taught.attempts.find(a => a.id === attemptId)!;
  expect([taught.revision, attempt.rev]).toEqual([2, 2]);
  expect(await Promise.all(questions.map(q => count(q.id)))).toEqual([1, 1, 0]);
  const backfilled = await records();
  expect(backfilled).toHaveLength(2);
  const paperRow = (await host.snapshot(tx => listLiveFactRows(tx, {
    types: ['activity.workbookPaper'], ids: [paper.id],
  })))[0]!;
  for (const row of backfilled) {
    expect(row.data).toMatchObject({ owner: { id: paper.id, rev: 2 }, epoch: paperRow.accessEpoch });
  }
  const attemptRef = { id: attemptId, rev: attempt.rev! };
  await show(1, [items[2]!], attemptRef);
  expect([await count(questions[2]!.id), (await records()).length]).toEqual([1, 3]);
  await show(1, [items[0]!], attemptRef);
  await show(1, [items[2]!], attemptRef);
  expect([
    ...(await Promise.all(questions.map(q => count(q.id)))),
    (await records()).length,
    (await host.snapshot(loadExposedQuestionIds)).size >= 3,
  ]).toEqual([1, 1, 1, 3, true]);
});
