import { expect, it } from 'vitest';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../organizer.ts';

async function grantTeachingAccess(db: Parameters<typeof mutateFactAccess>[0], ids: readonly string[]) {
  await mutateFactAccess(db, ids, { purpose: ['storage', 'teaching'] });
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async () => {
    await tx.query(
      'UPDATE fact_revs SET purpose=$2 WHERE learner_id=$1 AND fact_id=ANY($3::text[])',
      [studioLearner, ['storage', 'teaching'], ids],
    );
  }));
}

it('MAN-141: Day 2 carries the real yesterday mistake into Today top-card reason and isolates save_only materials', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, plan] = await loadStudioTestModules('activity', 'plan');
    const hooks = { onFactsChanged: async () => {} };
    const { send } = studioTestCommands(db, [activity, plan], 'man141-arc', 'storage', { hooks });
    const paperId = '01ARZ3NDEKTSV4RRFFQ69G5FA6';
    const attemptId = '01ARZ3NDEKTSV4RRFFQ69G5FA7';
    const privatePaperId = '01ARZ3NDEKTSV4RRFFQ69G5FAA';
    const privateAttemptId = '01ARZ3NDEKTSV4RRFFQ69G5FA9';
    const saveOnlyMaterialId = factId('01ARZ3NDEKTSV4RRFFQ69G5FA8');
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(
        tx,
        tick,
        saveOnlyMaterialId,
        materialType,
        { title: '仅保存私密材料', text: '不授权教学的草稿', savedAt: '2026-12-08T22:30:00.000Z' },
        ['storage'],
      );
    }));
    await send('activity.saveWorkbookPaper', 'man141-paper', {
      id: paperId,
      data: {
        title: '楞次定律方向 · 首日微课',
        savedAt: '2026-12-08T21:00:00.000Z',
        questions: [{ id: 'q1', kind: 'numeric', prompt: '楞次定律方向', answer: 2, tolerance: 0, unit: null, explanation: null }],
      },
    });
    await send('activity.submitWorkbookAttempt', 'man141-attempt', {
      id: attemptId,
      data: { paperId, requestId: 'man141-attempt', submittedAt: '2026-12-08T21:05:00.000Z', answers: { q1: '9' } },
    });
    await grantTeachingAccess(db, [paperId, attemptId]);
    await send('activity.saveWorkbookPaper', 'man141-priv-paper', {
      id: privatePaperId,
      data: {
        title: '仅存储私密练习',
        savedAt: '2026-12-08T22:45:00.000Z',
        questions: [{ id: 'q1', kind: 'numeric', prompt: '私密题', answer: 1, tolerance: 0, unit: null, explanation: null }],
      },
    });
    await send('activity.submitWorkbookAttempt', 'man141-priv-attempt', {
      id: privateAttemptId,
      data: { paperId: privatePaperId, requestId: 'man141-priv-attempt', submittedAt: '2026-12-08T22:50:00.000Z', answers: { q1: '8' } },
    });

    const day2Organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => '2026-12-09T10:00:00.000Z');
    const today = await day2Organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    expect(today.firstWeekArc).toMatchObject({
      active: true,
      accountAgeDays: 1,
      day2: {
        day: 2,
        conceptTitle: '楞次定律方向',
        workMinutes: 3,
        href: `/papers/${paperId}?from=/today&attempt=${attemptId}&item=q1`,
      },
    });
    expect(today.items[0]?.why[0]).toContain('昨天你花 3 分钟弄通了「楞次定律方向」');
    expect(today.items[0]?.candidate.title).toContain('楞次定律方向');
    expect(JSON.stringify(today.firstWeekArc)).not.toContain('仅保存私密材料');

    const day10Organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => '2026-12-18T10:00:00.000Z');
    const day10 = await day10Organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    expect(day10.firstWeekArc).toEqual({ active: false });

    const saved = await day2Organizer.rule({
      requestId: 'man141-standard-rhythm',
      expectedRev: null,
      data: { kind: 'standard_rhythm', date: '2026-12-09' },
    });
    const afterOverride = await day2Organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    expect(afterOverride.rules).toContainEqual(
      expect.objectContaining({ id: saved.id, rev: saved.rev, data: { kind: 'standard_rhythm', date: '2026-12-09' } }),
    );
    await day2Organizer.rule({
      requestId: 'man141-standard-rhythm-undo',
      id: saved.id,
      expectedRev: saved.rev,
      data: null,
    });
    const afterUndo = await day2Organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    expect(afterUndo.rules.some(rule => rule.data.kind === 'standard_rhythm')).toBe(false);

    await mutateFactAccess(db, attemptId, { purpose: ['storage'] });
    const afterRevoke = await day2Organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    expect(afterRevoke.firstWeekArc).toMatchObject({ active: true, day2: null });
  }, { postgres: false });
}, 25_000);

it('MAN-141: uses per-item pacing duration for Day 2 and ignores unread material uploads in Day 4 rhythm', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, plan] = await loadStudioTestModules('activity', 'plan');
    const hooks = { onFactsChanged: async () => {} };
    const { send } = studioTestCommands(db, [activity, plan], 'man141-pacing', 'storage', { hooks });
    const paperId = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
    const attemptId = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
    await send('activity.saveWorkbookPaper', 'man141-multi-paper', {
      id: paperId,
      data: {
        title: '电磁综合小测',
        savedAt: '2026-12-08T20:00:00.000Z',
        questions: [
          { id: 'q1', kind: 'numeric', prompt: '法拉第电磁感应', answer: 1, tolerance: 0, unit: null, explanation: null },
          { id: 'q2', kind: 'numeric', prompt: '洛伦兹力方向', answer: 2, tolerance: 0, unit: null, explanation: null },
        ],
      },
    });
    await send('activity.submitWorkbookAttempt', 'man141-multi-attempt', {
      id: attemptId,
      data: {
        paperId,
        paperRev: 1,
        requestId: 'man141-multi-attempt',
        submittedAt: '2026-12-08T20:40:00.000Z',
        effectiveDurationMs: 40 * 60_000,
        pacing: {
          version: 1,
          items: [
            { questionId: 'q1', effectiveDurationMs: 38 * 60_000, skipped: false, returned: false },
            { questionId: 'q2', effectiveDurationMs: 2 * 60_000, skipped: false, returned: false },
          ],
        },
        answers: { q1: '1', q2: '9' },
      },
    });
    await grantTeachingAccess(db, [paperId, attemptId]);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(
        tx, tick, factId('01ARZ3NDEKTSV4RRFFQ69G5FB3'), materialType,
        { title: '未读讲义一', text: '纯文字讲义一', savedAt: '2026-12-08T21:00:00.000Z' },
        ['storage', 'teaching'],
      );
      await seedStudioFact(
        tx, tick, factId('01ARZ3NDEKTSV4RRFFQ69G5FB4'), materialType,
        { title: '未读讲义二', text: '纯文字讲义二', savedAt: '2026-12-09T21:00:00.000Z' },
        ['storage', 'teaching'],
      );
    }));

    const day2Organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => '2026-12-09T10:00:00.000Z');
    const day2 = await day2Organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    expect(day2.firstWeekArc).toMatchObject({
      active: true,
      day2: { conceptTitle: '洛伦兹力方向', workMinutes: 2 },
    });

    const day4Organizer = openOrganizer(db, activity, plan, hooks, undefined, undefined, () => '2026-12-12T10:00:00.000Z');
    const day4 = await day4Organizer.today(new URLSearchParams({ timeZone: 'UTC' }));
    expect(day4.firstWeekArc).toMatchObject({ active: true });
    if (day4.firstWeekArc?.active && day4.firstWeekArc.day4) {
      expect(day4.firstWeekArc.day4.rhythm.inclination).toBeNull();
    }
  }, { postgres: false });
}, 25_000);
