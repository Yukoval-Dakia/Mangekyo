import { expect } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { displayPaperItems, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId } from '../../core/identity.ts';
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
