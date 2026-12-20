import { expect } from 'vitest';
import { commandId, eraseOriginal, factId } from '@mangekyo/kernel/host-api';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { displayPaperItems, mutateFactAccess, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../organizer.ts';

studioPgTest('MAN-393 pocket reconciliation follows learning day, fallback & cross-day replay', async db => {
  const [activity, content, plan] = await loadStudioTestModules('activity', 'content', 'plan');
  const { send } = studioTestCommands(db, [activity, content, plan], 'man393-cmd', 'storage');
  const workbook = openWorkbook(db, activity);
  const noteId = factId(stableId('man393-note'));
  const conceptId = factId(stableId('man393-concept'));
  const paperId = factId(stableId('man393-paper'));
  const attemptId = factId(stableId('man393-attempt'));
  const examId = factId(stableId('man393-exam'));
  await send('activity.saveWorkspaceEntry', 'note', {
    id: noteId, entry: { kind: 'page', title: '物理笔记', body: '楞次定律', tags: [], links: [] }, basis: [],
  }, 'teaching');
  await send('content.createKnowledgeEntity', 'concept', {
    id: conceptId, purpose: 'teaching',
    entity: { kind: 'concept', canonicalName: '电磁感应', aliases: [], merged_into: null },
    resolution: {
      decision: 'no-match', reason: '新概念', candidates: [],
      sourceUses: [{ id: noteId, rev: 1, accessEpoch: '0' }],
    },
  }, 'teaching');
  await send('activity.saveWorkbookPaper', 'paper', {
    id: paperId, data: {
      title: '电磁练习', materialId: null, savedAt: '2027-01-01T00:00:00.000Z',
      questions: [{
        id: 'q1', kind: 'exact', prompt: '判方向', answers: ['顺时针'], selfCheck: false, conceptIds: [conceptId],
      }],
    },
  });
  await displayPaperItems(workbook, paperId, 1, ['q1']);
  await send('activity.submitWorkbookAttempt', 'attempt', {
    id: attemptId, data: {
      paperId, requestId: attemptId, submittedAt: '2027-01-01T01:00:00.000Z', answers: { q1: '逆时针' },
    },
  });
  await send('plan.saveRule', 'exam', {
    id: examId, expectedRev: null,
    data: { kind: 'exam', date: '2027-01-05', scope: ['电磁感应'], weights: [] },
  });

  // 2027-01-03 08:00 Asia/Tokyo === 2027-01-02T23:00:00.000Z
  let at = '2027-01-02T23:00:00.000Z';
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => at);
  const tokyoSheet = (await organizer.pocketCheatsheet(new URLSearchParams({ timeZone: 'Asia/Tokyo' }))).data;
  expect(tokyoSheet.generatedDate).toBe('2027-01-03');
  const firstItem = tokyoSheet.panels.flatMap(p => p.items)[0]!;
  const tokyoInput = {
    requestId: stableId('man393-tokyo'), version: tokyoSheet.version, generatedDate: tokyoSheet.generatedDate,
    timeZone: 'Asia/Tokyo', deletionWatermark: '0',
    marks: [{ code: firstItem.code, topic: firstItem.title, mark: 'checked' as const }],
  };
  const saved = await organizer.reconcilePocketCheatsheet(tokyoInput, '0');
  expect(saved.acknowledgment).toBeDefined();
  const noteAfterSave = (await organizer.snapshot()).notes.find(n => n.id === saved.acknowledgment!.id);
  expect(noteAfterSave?.title).toBe('口袋卡已看完 · 2027-01-03');

  // Other side of UTC midnight is still 2027-01-03 in Asia/Tokyo; negative zone America/Los_Angeles is 2027-01-02.
  at = '2027-01-03T02:00:00.000Z';
  const laSheet = (await organizer.pocketCheatsheet(new URLSearchParams({ timeZone: 'America/Los_Angeles' }))).data;
  expect(laSheet.generatedDate).toBe('2027-01-02');
  const laItem = laSheet.panels.flatMap(p => p.items)[0]!;
  const laSaved = await organizer.reconcilePocketCheatsheet({
    requestId: stableId('man393-la'), version: laSheet.version, generatedDate: laSheet.generatedDate,
    timeZone: 'America/Los_Angeles', deletionWatermark: '0',
    marks: [{ code: laItem.code, topic: laItem.title, mark: 'checked' }],
  }, '0');
  expect((await organizer.snapshot()).notes.find(n => n.id === laSaved.acknowledgment!.id)?.title)
    .toBe('口袋卡已看完 · 2027-01-02');

  // Cross Tokyo local midnight -> 2027-01-04 00:01 Asia/Tokyo (2027-01-03T15:01:00.000Z).
  at = '2027-01-03T15:01:00.000Z';
  const replayed = await organizer.reconcilePocketCheatsheet(tokyoInput, '0');
  expect(replayed).toEqual(saved);
  expect((await organizer.snapshot()).notes.filter(n => n.title.includes('2027-01-03'))).toHaveLength(1);
  expect((await organizer.snapshot()).notes.find(n => n.id === saved.acknowledgment!.id)?.title)
    .toBe('口袋卡已看完 · 2027-01-03');
  // Historical uncommitted card from 2027-01-03 cannot be reconciled on 2027-01-04.
  await expect(organizer.reconcilePocketCheatsheet({ ...tokyoInput, requestId: stableId('man393-stale') }, '0'))
    .rejects.toMatchObject({ status: 409, responseCode: 'pocket_sheet_stale' });

  // Invalid and omitted timeZone degrade safely and consistently between read and reconcile.
  const invalidSheet = (await organizer.pocketCheatsheet(new URLSearchParams({ timeZone: 'Invalid/Zone' }))).data;
  expect(invalidSheet.timeZone).toBe('UTC');
  expect(invalidSheet.generatedDate).toBe('2027-01-03');
  const invItem = invalidSheet.panels.flatMap(p => p.items)[0]!;
  const invSaved = await organizer.reconcilePocketCheatsheet({
    requestId: stableId('man393-invalid-tz'), version: invalidSheet.version, generatedDate: invalidSheet.generatedDate,
    timeZone: 'Invalid/Zone', deletionWatermark: '0',
    marks: [{ code: invItem.code, topic: invItem.title, mark: 'checked' }],
  }, '0');
  expect(invSaved.acknowledgment).toBeDefined();

  const omittedSheet = (await organizer.pocketCheatsheet(new URLSearchParams())).data;
  const omItem = omittedSheet.panels.flatMap(p => p.items)[0]!;
  const omSaved = await organizer.reconcilePocketCheatsheet({
    requestId: stableId('man393-omitted-tz'), version: omittedSheet.version, generatedDate: omittedSheet.generatedDate,
    deletionWatermark: '0', marks: [{ code: omItem.code, topic: omItem.title, mark: 'checked' }],
  }, '0');
  expect(omSaved.acknowledgment).toBeDefined();
}, { timeout: 30_000 });

studioPgTest('MAN-459 pocket replay ignores mark order, rejects mutated set & allows new save', async db => {
  const [activity, content, plan] = await loadStudioTestModules('activity', 'content', 'plan');
  const { send } = studioTestCommands(db, [activity, content, plan], 'man459-cmd', 'storage');
  const workbook = openWorkbook(db, activity);
  const noteId = factId(stableId('man459-note'));
  const conceptA = factId(stableId('man459-concept-a'));
  const conceptB = factId(stableId('man459-concept-b'));
  const paperId = factId(stableId('man459-paper'));
  const attemptId = factId(stableId('man459-attempt'));
  const examId = factId(stableId('man459-exam'));
  await send('activity.saveWorkspaceEntry', 'note', {
    id: noteId, entry: { kind: 'page', title: '电磁笔记', body: '楞次定律与法拉第定律', tags: [], links: [] }, basis: [],
  }, 'teaching');
  for (const [cid, name, tag] of [[conceptA, '楞次定律', 'ca'], [conceptB, '法拉第定律', 'cb']] as const) {
    await send('content.createKnowledgeEntity', tag, {
      id: cid, purpose: 'teaching',
      entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
      resolution: {
        decision: 'no-match', reason: '新概念', candidates: [],
        sourceUses: [{ id: noteId, rev: 1, accessEpoch: '0' }],
      },
    }, 'teaching');
  }
  await send('activity.saveWorkbookPaper', 'paper', {
    id: paperId, data: {
      title: '电磁综合', materialId: null, savedAt: '2027-01-01T00:00:00.000Z',
      questions: [
        { id: 'q1', kind: 'exact', prompt: '方向', answers: ['顺时针'], selfCheck: false, conceptIds: [conceptA] },
        { id: 'q2', kind: 'exact', prompt: '电动势', answers: ['2V'], selfCheck: false, conceptIds: [conceptB] },
      ],
    },
  });
  await displayPaperItems(workbook, paperId, 1, ['q1', 'q2']);
  await send('activity.submitWorkbookAttempt', 'attempt', {
    id: attemptId, data: {
      paperId, requestId: attemptId, submittedAt: '2027-01-01T01:00:00.000Z', answers: { q1: '逆时针', q2: '1V' },
    },
  });
  await send('plan.saveRule', 'exam', {
    id: examId, expectedRev: null,
    data: { kind: 'exam', date: '2027-01-05', scope: ['楞次定律', '法拉第定律'], weights: [] },
  });

  const at = '2027-01-03T01:00:00.000Z';
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => at);
  const sheet = (await organizer.pocketCheatsheet(new URLSearchParams({ timeZone: 'Asia/Tokyo' }))).data;
  const items = sheet.panels.flatMap(p => p.items);
  expect(items.length).toBeGreaterThanOrEqual(2);
  const [i0, i1] = [items[0]!, items[1]!];
  const reqId = stableId('man459-pending');
  const firstMarks = [
    { code: i1.code, topic: i1.title, mark: 'flagged' as const },
    { code: i0.code, topic: i0.title, mark: 'checked' as const },
  ];
  const base = {
    requestId: reqId, version: sheet.version, generatedDate: sheet.generatedDate,
    timeZone: 'Asia/Tokyo', deletionWatermark: '0',
  };
  const saved = await organizer.reconcilePocketCheatsheet({ ...base, marks: firstMarks }, '0');
  expect(saved).toMatchObject({ stabilizedCount: 1, flaggedCount: 1 });
  expect(saved.notesCreated).toHaveLength(1);
  expect(saved.acknowledgment).toBeDefined();

  // Order-swapped replay with same pending requestId returns identical receipt & zero duplicate PG notes.
  const replayed = await organizer.reconcilePocketCheatsheet({
    ...base, marks: [...firstMarks].reverse(),
  }, '0');
  expect(replayed).toEqual(saved);
  expect((await organizer.snapshot()).notes).toHaveLength(2);

  // Reusing same requestId with genuinely changed set must conflict.
  await expect(organizer.reconcilePocketCheatsheet({
    ...base, marks: [{ code: i1.code, topic: i1.title, mark: 'checked' }],
  }, '0')).rejects.toMatchObject({ status: 409, responseCode: 'pocket_sheet_stale' });

  // Deliberate new save after confirmation (new requestId) succeeds without permanent title dedup.
  const second = await organizer.reconcilePocketCheatsheet({
    ...base, requestId: stableId('man459-second'), marks: firstMarks,
  }, '0');
  expect(second.notesCreated[0]!.id).not.toBe(saved.notesCreated[0]!.id);
  expect((await organizer.snapshot()).notes).toHaveLength(4);

  // Lowercase & padded code/topic canonicalize consistently across fresh write and replay.
  const messyReqId = stableId('man459-messy');
  const messyMarks = [
    { code: ` ${i1.code.toLowerCase()} `, topic: ` ${i1.title} `, mark: 'flagged' as const },
    { code: ` ${i0.code.toLowerCase()} `, topic: ` ${i0.title} `, mark: 'checked' as const },
  ];
  const messySaved = await organizer.reconcilePocketCheatsheet({
    ...base, requestId: messyReqId, marks: messyMarks,
  }, '0');
  expect(messySaved.notesCreated[0]).toMatchObject({ code: i1.code, topic: i1.title });
  const messyReplay = await organizer.reconcilePocketCheatsheet({
    ...base, requestId: messyReqId, marks: firstMarks,
  }, '0');
  expect(messyReplay).toEqual(messySaved);
  expect((await organizer.snapshot()).notes).toHaveLength(6);

  // Authority bump rejects stale uncommitted version; erasure watermark rejects stale watermark replay.
  await mutateFactAccess(db, conceptA, { bumpEpoch: true });
  await expect(organizer.reconcilePocketCheatsheet({
    ...base, requestId: stableId('man459-after-auth'), marks: firstMarks,
  }, '0')).rejects.toMatchObject({ status: 409, responseCode: 'pocket_sheet_stale' });
  const root = saved.notesCreated[0]!.id;
  await eraseOriginal(db, { learner: studioLearner }, {
    actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-m459')), root, expectedRev: 1,
  }, async () => ({ ids: [root], commandTypes: ['activity.organizerCreateNote'], hasObject: false }), async () => {});
  await expect(organizer.reconcilePocketCheatsheet({ ...base, marks: firstMarks }, '0'))
    .rejects.toMatchObject({ code: 'deletion_watermark_stale' });
}, { timeout: 30_000 });
