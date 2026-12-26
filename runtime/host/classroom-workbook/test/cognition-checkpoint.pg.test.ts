import { expect } from 'vitest';
import { publishCognitionCheckpoint, readCognitionCheckpoint } from '@mangekyo/kernel/host-api';
import { defaultRetentionMethod } from '@mangekyo/module-learner/views/retention';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { displayPaperItems, eraseStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { readMasterySnapshot } from '../../knowledge/graph-mastery-read.ts';
import { id, paperId, scopedPython, fixture } from './workbook-evidence.ts';

studioPgTest('MAN-641 认知检查点只重放后缀，重授、解缓、擦除及版本变化不能复用旧状态', async db => {
  const base = await fixture(db);
  const { host, workbook, question, savePaper, firstAnswer, submit, hold } = base;
  await using python = scopedPython();
  const first = await firstAnswer();
  const next = id('next');
  const inspect = (method = defaultRetentionMethod) => host.snapshot(tx => readCognitionCheckpoint(tx, method));
  const asOf = new Date(Date.now() + 60_000).toISOString();
  let report: unknown;
  const derive: PythonDeriverHost['derive'] = async (...args) => {
    const result = await python.derive(...args);
    if (result.kind === 'ok') report = result.replay;
    return result;
  };
  const read = (mode: 'publish' | 'full' | 'auto') => host.lockedTx(async tx => {
    report = undefined;
    const snapshot = await readMasterySnapshot(tx, 'storage', async () => {}, asOf, 'storage', { derive }, {
      prepareCheckpoint: mode === 'publish', ...(mode === 'full' && { permits: () => true }),
    });
    if (snapshot.checkpoint) await publishCognitionCheckpoint(tx, snapshot.checkpoint);
    return { attempts: snapshot.attempts, mastery: snapshot.mastery, view: snapshot.cognition };
  });
  const rebuild = async (replayed: number) => {
    expect(await inspect()).toBeUndefined();
    const snapshot = await read('publish');
    expect(report).toMatchObject({ reused: 0, replayed });
    expect(await inspect()).toBeDefined();
    return snapshot;
  };
  await rebuild(1);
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
  expect(report).toMatchObject({ reused: 1, replayed: 1 });
  const staged = await host.snapshot(tx =>
    readMasterySnapshot(tx, 'storage', async () => {}, asOf, 'storage', { derive }, { prepareCheckpoint: true }));
  if (!staged.checkpoint) throw new Error('missing candidate');
  const expired = staged.checkpoint;
  await expect(db.snapshot(host.scope, tx => readMasterySnapshot(tx, 'storage', async () => {}, asOf, 'storage', {
    async derive(...args) {
      await hold('hold', first, true);
      return derive(...args);
    },
  }))).rejects.toMatchObject({ code: 'auth_barrier_stale' });
  expect(await inspect()).toBeUndefined();
  expect((await read('auto')).attempts).toHaveLength(1);
  await hold('release', first, false);
  await host.lockedTx(tx => publishCognitionCheckpoint(tx, expired));
  await rebuild(2);
  for (const rev of [1, 2, 3]) {
    await workbook.setTeaching(paperId, first, { paperRev: rev, attemptRev: rev, enabled: rev !== 2 });
    await rebuild(2);
  }
  await eraseStudioFact(db, first, id('erase'), { expectedRev: 4, commandTypes: ['activity.submitWorkbookAttempt'] });
  expect((await rebuild(1)).attempts.map(row => row.submission.id)).toEqual([id('second')]);
});
