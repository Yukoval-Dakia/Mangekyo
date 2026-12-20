import { expect, vi } from 'vitest';
import {
  commandId, eraseOriginal, ExternalSourceUncheckedError, factId,
  type DbTransaction, type ExternalSourceCheck, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { ExternalSourceGuardPort } from '../../core/context.ts';
import * as planning from '../../knowledge/organizer-planning.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openStudioEndpointHost } from '../../core/endpoint-kit.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { mutateFactAccess, studioPgTest } from './fixtures/studio-pg.ts';
import { conceptId } from '../../classroom-workbook/test/workbook-evidence.ts';
import { seedStudio } from './companion-test-helpers.ts';
import { commute, instrumentStudioHost, paused } from './organizer-commute-harness.ts';

const eraseNote = (db: Parameters<typeof eraseOriginal>[0], key: string, root: ReturnType<typeof factId>) =>
  eraseOriginal(db, { learner: studioLearner }, {
    actor: 'learner', confirmed: true, requestId: commandId(stableId(key)), root, expectedRev: 1,
  }, async () => ({ ids: [root], commandTypes: [], hasObject: false }), async () => {});
const seedTempNote = (db: Parameters<typeof seedStudio>[0], key: string) => {
  const id = factId(stableId(key));
  return seedStudio(db, seed =>
    seed(id, 'activity.organizerNote', { title: '临时', markdown: '临时', source: null }, ['storage'])).then(() => id);
};

studioPgTest('MAN-663 通勤书签锁外准备仅装配一次且不阻塞并发轻写', async db => {
  const { organizer, bookmark } = await commute(db), request = await bookmark();
  const originalPlanning = planning.planningFlow, durations: number[] = [];
  let counting = false, reopens = 0, lightWrite: Promise<unknown> | undefined, lightWait = 0;
  using planningSpy = vi.spyOn(planning, 'planningFlow').mockImplementation(async tx => {
    if (counting) { reopens += 1; await paused(); }
    return originalPlanning(tx);
  });
  const host = instrumentStudioHost({ lockDurations: durations });
  try {
    host.start();
    host.armOnLock(() => {
      const started = performance.now();
      lightWrite = organizer.rule({
        requestId: 'man663-light-rule', expectedRev: null,
        data: { kind: 'exam', date: '2027-01-08', title: '并发轻写', scope: [], weights: [] },
      }).then(() => { lightWait = performance.now() - started; });
    });
    counting = true;
    const started = performance.now(), saved = await organizer.note(request, request.deletionWatermark);
    const elapsed = performance.now() - started;
    counting = false;
    await lightWrite;
    expect([saved, reopens, elapsed >= 400, durations[0]! < 250, lightWait < 250])
      .toMatchObject([{ id: expect.any(String), rev: 1, requestId: request.requestId }, 1, true, true, true]);
  } finally { counting = false; host.stop(); host.spy.mockRestore(); }
});

studioPgTest('MAN-663 通勤书签并发变更锁外重算并以专用冲突码拒绝', async db => {
  const { base, organizer, bookmark } = await commute(db), [companion] = await loadStudioTestModules('companion');
  const claims = studioTestCommands(db, [companion], 'man663-claims', 'storage');
  const host = instrumentStudioHost({ lockDurations: [] }), originalPlanning = planning.planningFlow;
  let counting = false, reopens = 0;
  using planningSpy = vi.spyOn(planning, 'planningFlow').mockImplementation(async tx => {
    if (counting) reopens += 1;
    return originalPlanning(tx);
  });
  const saveWith = async (mutate: () => Promise<void>) => {
    const request = await bookmark();
    host.armBeforeLock(mutate);
    host.start();
    counting = true;
    try { return await organizer.note(request, request.deletionWatermark); }
    finally { counting = false; host.stop(); }
  };
  try {
    const grant = (purpose: string[]) => mutateFactAccess(db, conceptId, { purpose, bumpEpoch: true });
    const restore = () => grant(['storage', 'teaching']);
    await expect(saveWith(() => grant(['storage']))).rejects.toMatchObject({ status: 410 });
    await restore();
    await expect(saveWith(async () => { await grant(['storage']); await restore(); })).rejects.toMatchObject({ status: 410 });
    await expect(saveWith(async () => {
      expect((await claims.send('companion.setMemoryHold', 'hold-concept', { target: conceptId, held: true })).state)
        .toBe('done');
    })).rejects.toMatchObject({ status: 410 });
    await claims.send('companion.setMemoryHold', 'release-concept', { target: conceptId, held: false });
    reopens = 0;
    await expect(saveWith(async () => {
      expect((await base.send('activity.setStudyGoal', 'man663-goal', {
        id: stableId('man663-goal'), data: { text: '新的学习目标', status: 'active' },
      })).state).toBe('done');
    })).resolves.toMatchObject({ rev: 1 });
    expect(reopens).toBe(2);
    const temp = await seedTempNote(db, 'man663-temp-note');
    await expect(saveWith(async () => { await eraseNote(db, 'man663-erase-temp', temp); }))
      .rejects.toMatchObject({ status: 409, code: 'deletion_watermark_stale' });
    const request = await bookmark();
    host.armBeforeLock(() => db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async () => {})), true);
    host.start();
    await expect(organizer.note(request, request.deletionWatermark))
      .rejects.toMatchObject({ status: 409, responseCode: 'commute_bookmark_stale' });
  } finally { host.stop(); host.spy.mockRestore(); }
});

studioPgTest('MAN-663 通勤书签幂等重试保留编辑并拒绝已撤回笔记', async db => {
  const { organizer, bookmark, advanceDay } = await commute(db), request = await bookmark();
  const dayIn = (zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, dateStyle: 'short' })
    .format(new Date(request.commute.at));
  const otherZone = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'].find(zone => dayIn(zone) !== dayIn(request.commute.timeZone))!;
  await expect(organizer.note(
    { ...request, commute: { ...request.commute, timeZone: otherZone } }, request.deletionWatermark,
  )).rejects.toMatchObject({ status: 410 });
  const first = await organizer.note(request, request.deletionWatermark);
  const edited = await organizer.note({
    requestId: 'man663-edit', id: first.id, rev: first.rev, title: '用户修改', markdown: '保留用户后续编辑',
  });
  advanceDay();
  expect([edited.rev, await organizer.note(request, request.deletionWatermark),
    (await organizer.snapshot()).notes.find(note => note.id === first.id)])
    .toMatchObject([2, first, { title: '用户修改', markdown: '保留用户后续编辑' }]);
  await db.query('UPDATE facts SET retracted_rev=current_rev WHERE learner_id=$1 AND id=$2', [studioLearner, factId(first.id)]);
  await expect(organizer.note(request, request.deletionWatermark)).rejects.toMatchObject({ status: 410 });
});

studioPgTest('MAN-663 preparedWrite 重试外源未核验错误后收敛为删除水位冲突', async db => {
  const root = await seedTempNote(db, 'man663-unchecked-root');
  let attempts = 0;
  const guard = {
    readScope: () => ({
      async prepareWrite(
        project: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<{ clock: string; value: unknown }>,
        publish: (tx: DbTransaction, prepared: unknown) => Promise<unknown>,
      ) {
        attempts += 1;
        const prepared = await db.snapshot({ learner: studioLearner }, tx => project(tx, async () => {}));
        if (attempts === 1) {
          await eraseNote(db, 'man663-unchecked-erase', root);
          throw new ExternalSourceUncheckedError('selection epoch changed');
        }
        return db.tx({ learner: studioLearner }, tx => publish(tx, prepared.value));
      },
    }),
  } as unknown as ExternalSourceGuardPort;
  const host = openStudioEndpointHost(db, undefined, guard);
  await expect(host.preparedWrite('0', async () => ({ ok: true }), async () => ({ saved: true })))
    .rejects.toMatchObject({ status: 409, code: 'deletion_watermark_stale' });
  expect(attempts).toBe(2);
});
