import { expect } from 'vitest';
import { factId, type Db, type FactId } from '@mangekyo/kernel/host-api';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import {
  displayPaperItems, eraseStudioFact, mutateFactAccess, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId } from '../../core/identity.ts';
import { openOrganizer } from '../organizer.ts';

async function seedPocketEnv(
  db: Db, prefix: string,
  concepts: readonly { key: string; name: string; prompt: string; answer: string; wrong: string }[],
  paperTitle: string,
) {
  const [activity, content, plan] = await loadStudioTestModules('activity', 'content', 'plan');
  const { send } = studioTestCommands(db, [activity, content, plan], `${prefix}-cmd`, 'storage');
  const noteId = factId(stableId(`${prefix}-note`));
  const paperId = factId(stableId(`${prefix}-paper`));
  const attemptId = factId(stableId(`${prefix}-attempt`));
  const examId = factId(stableId(`${prefix}-exam`));
  const conceptIds = concepts.map(c => factId(stableId(`${prefix}-concept-${c.key}`)));
  await send('activity.saveWorkspaceEntry', 'note', {
    id: noteId, entry: { kind: 'page', title: '电磁笔记', body: concepts.map(c => c.name).join('与'), tags: [], links: [] },
    basis: [],
  }, 'teaching');
  for (const [i, c] of concepts.entries()) {
    await send('content.createKnowledgeEntity', c.key, {
      id: conceptIds[i]!, purpose: 'teaching',
      entity: { kind: 'concept', canonicalName: c.name, aliases: [], merged_into: null },
      resolution: {
        decision: 'no-match', reason: '新概念', candidates: [],
        sourceUses: [{ id: noteId, rev: 1, accessEpoch: '0' }],
      },
    }, 'teaching');
  }
  const qIds = concepts.map((_, i) => `q${i + 1}`);
  await send('activity.saveWorkbookPaper', 'paper', {
    id: paperId, data: {
      title: paperTitle, materialId: null, savedAt: '2027-01-01T00:00:00.000Z',
      questions: concepts.map((c, i) => ({
        id: qIds[i]!, kind: 'exact', prompt: c.prompt, answers: [c.answer], selfCheck: false,
        conceptIds: [conceptIds[i]!],
      })),
    },
  });
  await displayPaperItems(openWorkbook(db, activity), paperId, 1, qIds);
  await send('activity.submitWorkbookAttempt', 'attempt', {
    id: attemptId, data: {
      paperId, requestId: attemptId, submittedAt: '2027-01-01T01:00:00.000Z',
      answers: Object.fromEntries(concepts.map((c, i) => [qIds[i]!, c.wrong])),
    },
  });
  await send('plan.saveRule', 'exam', {
    id: examId, expectedRev: null,
    data: { kind: 'exam', date: '2027-01-05', scope: concepts.map(c => c.name), weights: [] },
  });
  let at = '2027-01-02T23:00:00.000Z';
  const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => at);
  return { organizer, conceptIds, setAt: (iso: string) => { at = iso; } };
}

studioPgTest('MAN-393 pocket reconciliation follows learning day, fallback & cross-day replay', async db => {
  const { organizer, setAt } = await seedPocketEnv(db, 'man393', [
    { key: 'a', name: '电磁感应', prompt: '判方向', answer: '顺时针', wrong: '逆时针' },
  ], '电磁练习');
  const readSheet = async (tz?: string) =>
    (await organizer.pocketCheatsheet(new URLSearchParams(tz ? { timeZone: tz } : {}))).data;
  const saveFirst = async (reqKey: string, sheet: Awaited<ReturnType<typeof readSheet>>, tz?: string) => {
    const item = sheet.panels.flatMap(p => p.items)[0]!;
    const input = {
      requestId: stableId(reqKey), version: sheet.version, generatedDate: sheet.generatedDate,
      ...(tz ? { timeZone: tz } : {}), deletionWatermark: '0',
      marks: [{ code: item.code, topic: item.title, mark: 'checked' as const }],
    };
    return { input, saved: await organizer.reconcilePocketCheatsheet(input, '0') };
  };
  const noteTitle = async (id: string) => (await organizer.snapshot()).notes.find(n => n.id === id)?.title;

  const tokyoSheet = await readSheet('Asia/Tokyo');
  expect(tokyoSheet.generatedDate).toBe('2027-01-03');
  const { input: tokyoInput, saved } = await saveFirst('man393-tokyo', tokyoSheet, 'Asia/Tokyo');
  expect(saved.acknowledgment).toBeDefined();
  expect(await noteTitle(saved.acknowledgment!.id)).toBe('口袋卡已看完 · 2027-01-03');

  setAt('2027-01-03T02:00:00.000Z');
  const laSheet = await readSheet('America/Los_Angeles');
  expect(laSheet.generatedDate).toBe('2027-01-02');
  const { saved: laSaved } = await saveFirst('man393-la', laSheet, 'America/Los_Angeles');
  expect(await noteTitle(laSaved.acknowledgment!.id)).toBe('口袋卡已看完 · 2027-01-02');

  setAt('2027-01-03T15:01:00.000Z');
  expect(await organizer.reconcilePocketCheatsheet(tokyoInput, '0')).toEqual(saved);
  const notesAfter = (await organizer.snapshot()).notes;
  expect([
    notesAfter.filter(n => n.title.includes('2027-01-03')).length,
    notesAfter.find(n => n.id === saved.acknowledgment!.id)?.title,
  ]).toEqual([1, '口袋卡已看完 · 2027-01-03']);
  await expect(organizer.reconcilePocketCheatsheet({ ...tokyoInput, requestId: stableId('man393-stale') }, '0'))
    .rejects.toMatchObject({ status: 409, responseCode: 'pocket_sheet_stale' });

  const invalidSheet = await readSheet('Invalid/Zone');
  expect([invalidSheet.timeZone, invalidSheet.generatedDate]).toEqual(['UTC', '2027-01-03']);
  expect((await saveFirst('man393-invalid-tz', invalidSheet, 'Invalid/Zone')).saved.acknowledgment).toBeDefined();
  expect((await saveFirst('man393-omitted-tz', await readSheet())).saved.acknowledgment).toBeDefined();
}, { timeout: 30_000 });

studioPgTest('MAN-459 pocket replay ignores mark order, rejects mutated set & allows new save', async db => {
  const { organizer, conceptIds, setAt } = await seedPocketEnv(db, 'man459', [
    { key: 'a', name: '楞次定律', prompt: '方向', answer: '顺时针', wrong: '逆时针' },
    { key: 'b', name: '法拉第定律', prompt: '电动势', answer: '2V', wrong: '1V' },
  ], '电磁综合');
  setAt('2027-01-03T01:00:00.000Z');
  const sheet = (await organizer.pocketCheatsheet(new URLSearchParams({ timeZone: 'Asia/Tokyo' }))).data;
  const items = sheet.panels.flatMap(p => p.items);
  expect(items.length).toBeGreaterThanOrEqual(2);
  const [i0, i1] = [items[0]!, items[1]!];
  const firstMarks = [
    { code: i1.code, topic: i1.title, mark: 'flagged' as const },
    { code: i0.code, topic: i0.title, mark: 'checked' as const },
  ];
  const base = {
    requestId: stableId('man459-pending'), version: sheet.version, generatedDate: sheet.generatedDate,
    timeZone: 'Asia/Tokyo', deletionWatermark: '0',
  };
  const reconcile = (patch: Record<string, unknown> = {}) =>
    organizer.reconcilePocketCheatsheet({ ...base, marks: firstMarks, ...patch }, '0');
  const noteCount = async () => (await organizer.snapshot()).notes.length;

  const saved = await reconcile();
  expect(saved).toMatchObject({ stabilizedCount: 1, flaggedCount: 1 });
  expect([saved.notesCreated.length, Boolean(saved.acknowledgment)]).toEqual([1, true]);
  expect([await reconcile({ marks: [...firstMarks].reverse() }), await noteCount()]).toEqual([saved, 2]);
  await expect(reconcile({ marks: [{ code: i1.code, topic: i1.title, mark: 'checked' }] }))
    .rejects.toMatchObject({ status: 409, responseCode: 'pocket_sheet_stale' });

  const second = await reconcile({ requestId: stableId('man459-second') });
  expect([second.notesCreated[0]!.id !== saved.notesCreated[0]!.id, await noteCount()]).toEqual([true, 4]);

  const messyReqId = stableId('man459-messy');
  const messyMarks = [
    { code: ` ${i1.code.toLowerCase()} `, topic: ` ${i1.title} `, mark: 'flagged' as const },
    { code: ` ${i0.code.toLowerCase()} `, topic: ` ${i0.title} `, mark: 'checked' as const },
  ];
  const messySaved = await reconcile({ requestId: messyReqId, marks: messyMarks });
  expect(messySaved.notesCreated[0]).toMatchObject({ code: i1.code, topic: i1.title });
  const { id } = messySaved.notesCreated[0]!;
  const versions = async () => (await organizer.snapshot()).notes.find(n => n.id === id)!.versions;
  const initial = (await versions())[0]!;
  expect(initial.markdown).toContain(i1.title);
  const edit = (expectedRev: number, title: string) =>
    organizer.note({ id, expectedRev, requestId: stableId('edit', title), title, markdown: title });
  await edit(1, '另一端');
  await expect(edit(1, '本地')).rejects.toMatchObject({ status: 409 });
  await edit(2, '合并后');
  expect((await versions()).map(v => v.markdown).sort()).toEqual([initial.markdown, '另一端', '合并后'].sort());
  expect([await reconcile({ requestId: messyReqId }), await noteCount()]).toEqual([messySaved, 6]);

  await mutateFactAccess(db, conceptIds[0]!, { bumpEpoch: true });
  await expect(reconcile({ requestId: stableId('man459-after-auth') }))
    .rejects.toMatchObject({ status: 409, responseCode: 'pocket_sheet_stale' });
  await eraseStudioFact(db, saved.notesCreated[0]!.id as FactId, stableId('erase-m459'), {
    commandTypes: ['activity.organizerCreateNote'], hasObject: false,
  });
  await expect(reconcile()).rejects.toMatchObject({ code: 'deletion_watermark_stale' });
}, { timeout: 30_000 });
