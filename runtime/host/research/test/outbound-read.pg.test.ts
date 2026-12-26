import { expect } from 'vitest';
import { factId, FactReadDeniedError, learnerId, readLearnerClock, type FactSnapshot } from '@mangekyo/kernel/host-api';
import { stableId, studioLearner, teachingRead } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { seedMemoryHold, seedStudioFacts, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { numericQ, savePaper, submitAttempt } from '../../companion/test/companion-test-helpers.ts';
import { priorDiscussion } from '../../knowledge/discussion-history.ts';
import { readLearningSdk, readPythonAttempts } from '../../companion/learning-sdk.ts';
import { studioWorkbookSourceResolver } from '../../knowledge/posttest-reads.ts';
import { recheckFactBasis } from '../research-shared.ts';

const scope = { learner: studioLearner };
const methods = ['attempts', 'evidence_slice'] as const;
const asOf = '2026-12-11T00:01:00.000Z';
const access = (track: (fact: FactSnapshot) => void, maySend: (fact: FactSnapshot) => boolean = () => true) =>
  ({ turn: stableId('turn'), known: () => false, trackRetention() {}, trackNegative() {}, track, maySend });

studioPgTest('MAN-679 rejects foreign or denied model witnesses and a grant lost between reads', async db => {
  const ids = ['first', 'second'].map(key => factId(stableId('outbound', key)));
  const { send } = studioTestCommands(db, await loadStudioTestModules('activity'), 'outbound', 'storage');
  const grant = (id: string, expectedRev: number, enabled: boolean) =>
    send('activity.setWorkspaceTeaching', id + expectedRev, { id, expectedRev, enabled });
  for (const id of ids) {
    await send('activity.saveWorkspaceEntry', id, {
      id, entry: { kind: 'concept', title: id, body: id, tags: [], links: [] }, basis: [],
    });
  }
  const [first, second] = await db.snapshot(scope, tx =>
    Promise.all(ids.map(id => teachingRead(tx).fact(id, { mode: 'following' }))));
  const stale = { status: 409, responseCode: 'basis_stale' }, changed = { reason: 'changed' };
  const verify = (fact: FactSnapshot, allowed = true, purpose: Parameters<typeof recheckFactBasis>[1] = 'teaching') =>
    db.snapshot(scope, tx => recheckFactBasis(tx, purpose, [fact], () => allowed));
  await expect(verify(first!)).resolves.toMatchObject({ purpose: 'teaching', recipient: 'model' });
  await expect(verify(first!, true, 'background-research')).rejects.toMatchObject(stale);
  await expect(verify(first!, false)).rejects.toMatchObject(stale);
  const learner = learnerId(stableId('other'));
  await expect(verify({ ...first!, ref: { ...first!.ref, learner } })).rejects.toMatchObject(changed);
  const delivered: string[] = [];
  await expect(db.snapshot(scope, tx => recheckFactBasis(tx, 'teaching', [first!, second!], () => true, {
    async check(_, fact) {
      delivered.push(fact.ref.id);
      if (fact.ref.id === first!.ref.id) {
        await grant(second!.ref.id, second!.ref.rev, false);
        await grant(second!.ref.id, second!.ref.rev + 1, true);
      }
    },
  }))).rejects.toMatchObject(changed);
  expect(delivered).toEqual([first!.ref.id]);
  await seedMemoryHold(db, stableId('hold', first!.ref.id), first!.ref.id);
  await expect(verify(first!)).rejects.toMatchObject(stale);
  await db.snapshot(scope, async tx => {
    const resolve = studioWorkbookSourceResolver('teaching', () => true);
    const unavailable = { reason: 'recipient' }, { ref, type, accessEpoch } = first!;
    for (const target of [
      { kind: 'source' as const, ref: ref.id },
      { kind: 'capsule' as const, basis: [{ ...ref, learner, type, accessEpoch, mode: 'pinned' as const }] },
    ]) await expect(resolve(tx, teachingRead(tx), target)).rejects.toMatchObject(unavailable);
  });

  // 可选读取也必须中断，不能把第二份作答的见证变化吞成空数据。
  const attempts = ['read-changed', 'other-attempt'].map(key => factId(stableId(key)));
  const submittedAt = '2026-12-11T00:00:00.000Z';
  await seedStudioFacts(db, attempts.map(id => [id, 'activity.workbookAttempt', { submittedAt }]));
  await db.snapshot(scope, async tx => {
    const cutoff = await readLearnerClock(tx);
    const error = new FactReadDeniedError('changed', 'witness changed');
    const deny = (): never => { throw error; };
    for (const method of methods) {
      const opened = new Set<string>();
      const policy = access(() => {}, fact => opened.add(fact.ref.id).size === 1 || deny());
      await expect(readLearningSdk(tx, { method, args: {} }, policy, asOf, cutoff), method).rejects.toBe(error);
      expect(opened, method).toEqual(new Set(attempts));
    }
    const [id] = attempts;
    await expect(priorDiscussion(tx, id!, id!, new Set(), deny)).rejects.toBe(error);
  });
});

studioPgTest('MAN-679 excludes held attempts and papers from SDK rows, evidence and witnesses', async db => {
  const { send } = studioTestCommands(db, await loadStudioTestModules('activity'), 'sdk-hold', 'storage');
  const paperId = stableId('sdk-paper'), id = stableId('sdk-attempt');
  await savePaper(send, paperId, '小测', [numericQ], asOf);
  await submitAttempt(send, paperId, id, 'sdk-attempt', { q1: '2' }, asOf);
  for (const [key, target] of [['paper-use', paperId], ['attempt-use', id]] as const) {
    await send('activity.setWorkspaceTeaching', key, { id: target, expectedRev: 1, enabled: true });
  }
  const seen = new Set<string>();
  const policy = access(fact => seen.add(fact.ref.id));
  const sdk = (method: typeof methods[number], args = {}) => db.snapshot(scope, async tx =>
    readLearningSdk(tx, { method, args }, policy, asOf, await readLearnerClock(tx)));
  await expect(sdk('attempts')).resolves.toMatchObject({ value: [{ id, paper_id: paperId }] });
  expect(seen.has(id)).toBe(true);
  seen.clear();
  await expect(sdk('evidence_slice', { exam_pacing: true }))
    .resolves.toMatchObject({ value: { events: [{ ref: id }] } });
  expect(seen.has(id)).toBe(true);
  await seedMemoryHold(db, stableId('hold', id), id);
  seen.clear();
  await expect(sdk('attempts')).resolves.toEqual({ value: [] });
  for (const args of [{}, { exam_pacing: true }, { exam_pacing_items: true }]) {
    const result = await sdk('evidence_slice', args);
    expect(result).toMatchObject({ value: { events: [] } });
    expect(JSON.stringify(result)).not.toContain(id);
  }
  await expect(db.snapshot(scope, tx => readPythonAttempts(tx, { refs: [{ id }] }, policy)))
    .resolves.toMatchObject({ ok: false, code: 'not_found' });
  expect(seen.size).toBe(0);
  await seedMemoryHold(db, stableId('hold', paperId), paperId);
  for (const method of methods) {
    await expect(sdk(method, { paper_ids: [paperId] })).resolves.toMatchObject({ ok: false, code: 'not_found' });
  }
  expect(seen.size).toBe(0);
});
