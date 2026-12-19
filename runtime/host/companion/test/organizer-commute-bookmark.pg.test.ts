import { expect, vi } from 'vitest';
import {
  commandId, eraseOriginal, ExternalSourceUncheckedError, factId,
  type DbTransaction, type ExternalSourceCheck, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { ExternalSourceGuardPort } from '../../core/context.ts';
import * as identity from '../../core/identity.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openStudioEndpointHost } from '../../core/endpoint-kit.ts';
import * as planning from '../../knowledge/organizer-planning.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { conceptId, fixture } from '../../classroom-workbook/test/workbook-evidence.ts';

const hooks = { onFactsChanged: async () => {} };
const paused = () => new Promise<void>(resolve => setTimeout(resolve, 500));

type HostOverrides = { readonly lockDurations: number[] };

function instrumentStudioHost(overrides: HostOverrides) {
  const original = identity.studioHost;
  let active = false;
  let beforeLock: (() => Promise<void>) | undefined;
  let beforeLockRepeat = false;
  let onLock: ((tx: DbTransaction) => void) | undefined;
  const spy = vi.spyOn(identity, 'studioHost').mockImplementation((db, options) => {
    const host = original(db, options);
    if (!active) return host;
    return {
      ...host,
      lockedTx: async <T>(run: (tx: DbTransaction) => Promise<T>) => {
        const inject = beforeLock;
        if (inject) {
          if (!beforeLockRepeat) beforeLock = undefined;
          await inject();
        }
        return host.lockedTx(async tx => {
          const started = performance.now();
          const hook = onLock;
          if (hook) {
            onLock = undefined;
            hook(tx);
          }
          try {
            return await run(tx);
          } finally {
            overrides.lockDurations.push(performance.now() - started);
          }
        });
      },
    };
  });
  return {
    start() { active = true; },
    stop() { active = false; },
    armBeforeLock(run: () => Promise<void>, repeat = false) {
      beforeLock = run;
      beforeLockRepeat = repeat;
    },
    armOnLock(run: (tx: DbTransaction) => void) { onLock = run; },
    spy,
  };
}

studioPgTest('MAN-663 通勤书签锁外准备仅装配一次且不阻塞并发轻写', async db => {
  const base = await fixture(db);
  const at = base.now;
  const organizer = openOrganizer(db, base.activity, base.plan, hooks, undefined, undefined, () => at);
  await base.firstAnswer();
  const params = new URLSearchParams({ timeZone: base.timeZone });
  const episode = await organizer.commuteAudio(params);
  const segment = episode.segments.find(item => item.conceptId === conceptId) ?? episode.segments[0]!;
  const request = episode.bookmarks[segment.segmentId]!;
  const originalPlanning = planning.planningFlow;
  let counting = false;
  let reopens = 0;
  using planningSpy = vi.spyOn(planning, 'planningFlow').mockImplementation(async tx => {
    if (counting) {
      reopens += 1;
      await paused();
    }
    return originalPlanning(tx);
  });
  const durations: number[] = [];
  const host = instrumentStudioHost({ lockDurations: durations });
  let lightWrite: Promise<unknown> | undefined;
  let lightWait = 0;
  try {
    host.start();
    host.armOnLock(() => {
      const started = performance.now();
      lightWrite = organizer.rule({
        requestId: 'man663-light-rule', expectedRev: null,
        data: { kind: 'exam', date: '2027-01-08', title: '并发轻写', scope: [], weights: [] },
      }).then(() => {
        lightWait = performance.now() - started;
      });
    });
    counting = true;
    const started = performance.now();
    const saved = await organizer.note(request, request.deletionWatermark);
    const elapsed = performance.now() - started;
    counting = false;
    await lightWrite;
    expect(saved).toMatchObject({ id: expect.any(String), rev: 1, requestId: request.requestId });
    expect(reopens).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(400);
    expect(durations[0]).toBeLessThan(250);
    expect(lightWait).toBeLessThan(250);
  } finally {
    counting = false;
    host.stop();
    host.spy.mockRestore();
  }
});

studioPgTest('MAN-663 通勤书签并发变更锁外重算并以专用冲突码拒绝', async db => {
  const base = await fixture(db);
  const at = base.now;
  const organizer = openOrganizer(db, base.activity, base.plan, hooks, undefined, undefined, () => at);
  await base.firstAnswer();
  const params = new URLSearchParams({ timeZone: base.timeZone });
  const bookmark = async (kind?: 'intro') => {
    const episode = await organizer.commuteAudio(params);
    const segment = kind === 'intro'
      ? episode.segments.find(item => item.kind === 'intro') ?? episode.segments[0]!
      : episode.segments.find(item => item.conceptId === conceptId) ?? episode.segments[0]!;
    return episode.bookmarks[segment.segmentId]!;
  };
  const [companion] = await loadStudioTestModules('companion');
  const claims = studioTestCommands(db, [companion], 'man663-claims', 'storage');
  const host = instrumentStudioHost({ lockDurations: [] });
  const originalPlanning = planning.planningFlow;
  let counting = false;
  let reopens = 0;
  using planningSpy = vi.spyOn(planning, 'planningFlow').mockImplementation(async tx => {
    if (counting) reopens += 1;
    return originalPlanning(tx);
  });
  const saveWith = async (mutate: () => Promise<void>, kind?: 'intro') => {
    const request = await bookmark(kind);
    host.armBeforeLock(mutate);
    host.start();
    counting = true;
    try {
      return await organizer.note(request, request.deletionWatermark);
    } finally {
      counting = false;
      host.stop();
    }
  };
  try {
    await expect(saveWith(() => mutateFactAccess(db, conceptId, {
      purpose: ['storage'], bumpEpoch: true,
    }))).rejects.toMatchObject({ status: 410 });
    await mutateFactAccess(db, conceptId, { purpose: ['storage', 'teaching'], bumpEpoch: true });
    await expect(saveWith(async () => {
      await mutateFactAccess(db, conceptId, { purpose: ['storage'], bumpEpoch: true });
      await mutateFactAccess(db, conceptId, { purpose: ['storage', 'teaching'], bumpEpoch: true });
    })).rejects.toMatchObject({ status: 410 });
    await expect(saveWith(async () => {
      const receipt = await claims.send('companion.setMemoryHold', 'hold-concept', { target: conceptId, held: true });
      expect(receipt.state).toBe('done');
    })).rejects.toMatchObject({ status: 410 });
    await claims.send('companion.setMemoryHold', 'release-concept', { target: conceptId, held: false });
    reopens = 0;
    await expect(saveWith(async () => {
      const receipt = await base.send('activity.setStudyGoal', 'man663-goal', {
        id: stableId('man663-goal'), data: { text: '新的学习目标', status: 'active' },
      });
      expect(receipt.state).toBe('done');
    })).resolves.toMatchObject({ rev: 1 });
    expect(reopens).toBe(2);
    const temp = factId(stableId('man663-temp-note'));
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioFact(
      tx, tick, temp, 'activity.organizerNote', { title: '临时', markdown: '临时', source: null }, ['storage'],
    )));
    await expect(saveWith(async () => {
      await eraseOriginal(db, { learner: studioLearner }, {
        actor: 'learner', confirmed: true, requestId: commandId(stableId('man663-erase-temp')),
        root: temp, expectedRev: 1,
      }, async () => ({ ids: [temp], commandTypes: [], hasObject: false }), async () => {});
    })).rejects.toMatchObject({ status: 409, code: 'deletion_watermark_stale' });
    const request = await bookmark();
    host.armBeforeLock(() => db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async () => {})), true);
    host.start();
    await expect(organizer.note(request, request.deletionWatermark))
      .rejects.toMatchObject({ status: 409, responseCode: 'commute_bookmark_stale' });
    host.stop();
  } finally {
    host.stop();
    host.spy.mockRestore();
  }
});

studioPgTest('MAN-663 通勤书签幂等重试保留编辑并拒绝已撤回笔记', async db => {
  const base = await fixture(db);
  let at = base.now;
  const organizer = openOrganizer(db, base.activity, base.plan, hooks, undefined, undefined, () => at);
  await base.firstAnswer();
  const params = new URLSearchParams({ timeZone: base.timeZone });
  const episode = await organizer.commuteAudio(params);
  const segment = episode.segments.find(item => item.conceptId === conceptId) ?? episode.segments[0]!;
  const request = episode.bookmarks[segment.segmentId]!;
  const dayIn = (zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, dateStyle: 'short' })
    .format(new Date(request.commute.at));
  const otherZone = ['Pacific/Kiritimati', 'Pacific/Pago_Pago']
    .find(zone => dayIn(zone) !== dayIn(request.commute.timeZone))!;
  await expect(organizer.note({
    ...request,
    commute: { ...request.commute, timeZone: otherZone },
  }, request.deletionWatermark)).rejects.toMatchObject({ status: 410 });
  const first = await organizer.note(request, request.deletionWatermark);
  const edited = await organizer.note({
    requestId: 'man663-edit', id: first.id, rev: first.rev,
    title: '用户修改', markdown: '保留用户后续编辑',
  });
  expect(edited.rev).toBe(2);
  at = new Date(Date.parse(base.now) + 86_400_000).toISOString();
  await expect(organizer.note(request, request.deletionWatermark)).resolves.toEqual(first);
  expect((await organizer.snapshot()).notes.find(note => note.id === first.id))
    .toMatchObject({ title: '用户修改', markdown: '保留用户后续编辑' });
  await db.query(
    'UPDATE facts SET retracted_rev=current_rev WHERE learner_id=$1 AND id=$2',
    [studioLearner, factId(first.id)],
  );
  await expect(organizer.note(request, request.deletionWatermark)).rejects.toMatchObject({ status: 410 });
});

studioPgTest('MAN-663 preparedWrite 重试外源未核验错误后收敛为删除水位冲突', async db => {
  const root = factId(stableId('man663-unchecked-root'));
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioFact(
    tx, tick, root, 'activity.organizerNote', { title: '临时', markdown: '临时', source: null }, ['storage'],
  )));
  let attempts = 0;
  const guard = {
    readScope: () => ({
      async prepareWrite(
        project: (tx: ReadTransaction, check: ExternalSourceCheck) => Promise<{ clock: string; value: unknown }>,
        publish: (tx: DbTransaction, prepared: unknown) => Promise<unknown>,
      ) {
        attempts += 1;
        const prepared = await db.snapshot({ learner: studioLearner }, tx =>
          project(tx, async () => {}));
        if (attempts === 1) {
          await eraseOriginal(db, { learner: studioLearner }, {
            actor: 'learner', confirmed: true, requestId: commandId(stableId('man663-unchecked-erase')),
            root, expectedRev: 1,
          }, async () => ({ ids: [root], commandTypes: [], hasObject: false }), async () => {});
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
