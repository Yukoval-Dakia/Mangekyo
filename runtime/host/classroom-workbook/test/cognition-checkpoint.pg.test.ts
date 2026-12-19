import { expect } from 'vitest';
import {
  commandId, eraseOriginal, publishCognitionCheckpoint, readCognitionCheckpoint,
} from '@mangekyo/kernel/host-api';
import { defaultRetentionMethod } from '@mangekyo/module-learner/views/retention';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { displayPaperItems, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { readMasterySnapshot } from '../../knowledge/graph-mastery-read.ts';
import { fixture, id, paperId, scopedPython } from './workbook-evidence.ts';

studioPgTest('MAN-641 认知检查点只重放后缀，重授、解缓、擦除及版本变化不能复用旧状态', async db => {
  const { host, workbook, question, savePaper, firstAnswer, submit } = await fixture(db);
  await using python = scopedPython();
  const first = await firstAnswer();
  const next = id('next');
  const inspect = (method = defaultRetentionMethod) => host.snapshot(tx => readCognitionCheckpoint(tx, method));
  const asOf = new Date(Date.now() + 60_000).toISOString();
  const reports: unknown[] = [];
  const derive: PythonDeriverHost['derive'] = async (...args) => {
    const result = await python.derive(...args);
    if (result.kind === 'ok') reports.push(result.replay);
    return result;
  };
  const read = (mode: 'publish' | 'full' | 'auto') => host.lockedTx(async tx => {
    const snapshot = await readMasterySnapshot(tx, 'storage', async () => {}, asOf, 'storage', { derive }, {
      prepareCheckpoint: mode === 'publish', ...(mode === 'full' && { permits: () => true }),
    });
    if (snapshot.checkpoint) await publishCognitionCheckpoint(tx, snapshot.checkpoint);
    return { attempts: snapshot.attempts, mastery: snapshot.mastery, view: snapshot.cognition };
  });
  await read('publish');
  expect(reports.at(-1)).toMatchObject({ reused: 0, replayed: 1 });
  expect((await inspect())?.prefix?.attempts).toHaveLength(1);
  expect(await inspect('cognition@7')).toBeUndefined();
  const slot = { learner: host.learner, type: 'kernel.cognitionCheckpoint', key: 'graph' };
  await expect(host.snapshot(tx => host.read(tx, 'storage').slot(slot, { mode: 'following' }))).rejects.toThrow();
  await expect(host.snapshot(tx => host.read(tx, 'storage').range(slot.type, {}))).rejects.toThrow();
  await savePaper('next', next, [question]);
  await displayPaperItems(workbook, next, 1, ['q1']);
  await submit('second', next, '2', new Date().toISOString());
  expect((await inspect())?.prefix?.appended).toEqual([id('second')]);
  const full = await read('full');
  expect(await read('auto')).toEqual(full);
  expect(reports.at(-1)).toMatchObject({ reused: 1, replayed: 1 });
  const [companion] = await loadStudioTestModules('companion');
  const claims = studioTestCommands(db, [companion], id, 'storage');
  const staged = await host.snapshot(tx =>
    readMasterySnapshot(tx, 'storage', async () => {}, asOf, 'storage', { derive }, { prepareCheckpoint: true }));
  if (!staged.checkpoint) throw new Error('missing candidate');
  const expired = staged.checkpoint;
  await expect(db.snapshot(host.scope, tx => readMasterySnapshot(tx, 'storage', async () => {}, asOf, 'storage', {
    async derive(...args) {
      await claims.send('companion.setMemoryHold', 'hold', { target: first, held: true });
      return derive(...args);
    },
  }))).rejects.toMatchObject({ code: 'auth_barrier_stale' });
  expect(await inspect()).toBeUndefined();
  expect((await read('auto')).attempts).toHaveLength(1);
  await claims.send('companion.setMemoryHold', 'release', { target: first, held: false });
  await host.lockedTx(tx => publishCognitionCheckpoint(tx, expired));
  expect(await inspect()).toBeUndefined();
  await read('publish');
  expect(reports.at(-1)).toMatchObject({ reused: 0, replayed: 2 });
  for (const rev of [1, 2, 3]) {
    await workbook.setTeaching(paperId, first, { paperRev: rev, attemptRev: rev, enabled: rev !== 2 });
    expect(await inspect()).toBeUndefined();
    await read('publish');
    expect(reports.at(-1)).toMatchObject({ reused: 0, replayed: 2 });
    expect(await inspect()).toBeDefined();
  }
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase')), root: first, expectedRev: 4,
  }, async () => ({
    ids: [first], commandTypes: ['activity.submitWorkbookAttempt'], hasObject: false,
  }), async () => {});
  expect(await inspect()).toBeUndefined();
  expect((await read('publish')).attempts.map(row => row.submission.id)).toEqual([id('second')]);
  expect(reports.at(-1)).toMatchObject({ reused: 0, replayed: 1 });
});
