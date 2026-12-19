import { expect } from 'vitest';
import { factId, learnerId, readLearnerClock, type FactSnapshot } from '@mangekyo/kernel/host-api';
import { stableId, studioLearner, teachingRead } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { readLearningSdk, readPythonAttempts } from '../../companion/learning-sdk.ts';
import { studioWorkbookSourceResolver } from '../../knowledge/posttest-reads.ts';
import { recheckFactBasis } from '../research-shared.ts';

studioPgTest('MAN-679 rejects foreign or denied model witnesses and a grant lost between reads', async db => {
  const scope = { learner: studioLearner };
  const ids = ['first', 'second'].map(key => factId(stableId('outbound', key)));
  const modules = await loadStudioTestModules('activity');
  const { send } = studioTestCommands(db, modules, 'outbound', 'storage');
  const grant = (id: string, expectedRev: number, enabled: boolean) =>
    send('activity.setWorkspaceTeaching', id + expectedRev, { id, expectedRev, enabled });
  for (const id of ids) {
    await send('activity.saveWorkspaceEntry', id, {
      id, entry: { kind: 'concept', title: id, body: id, tags: [], links: [] }, basis: [],
    });
  }
  const [first, second] = await db.snapshot(scope, tx =>
    Promise.all(ids.map(id => teachingRead(tx).fact(id, { mode: 'following' }))));
  const stale = { status: 409, responseCode: 'basis_stale' };
  const verify = (fact: FactSnapshot, allowed: boolean) => db.snapshot(scope, tx =>
    recheckFactBasis(tx, 'teaching', [fact], () => allowed));
  await expect(verify(first!, true)).resolves.toMatchObject({ purpose: 'teaching', recipient: 'model' });
  await expect(db.snapshot(scope, tx => recheckFactBasis(tx, 'background-research', [first!], () => true)))
    .rejects.toMatchObject(stale);
  await expect(verify(first!, false)).rejects.toMatchObject(stale);
  const changed = { reason: 'changed' };
  const learner = learnerId(stableId('other'));
  await expect(verify({ ...first!, ref: { ...first!.ref, learner } }, true)).rejects.toMatchObject(changed);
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
  await db.tx(scope, tx => tx.withLearnerWrite(tick => seedStudioFact(
    tx, tick, stableId('hold', first!.ref.id), memoryHoldType, { held: true, target: first!.ref.id }, ['storage'],
  )));
  await expect(verify(first!, true)).rejects.toMatchObject(stale);
  await db.snapshot(scope, async tx => {
    const resolve = studioWorkbookSourceResolver('teaching', () => true);
    const unavailable = { reason: 'recipient' };
    const { ref, type, accessEpoch } = first!;
    await expect(resolve(tx, teachingRead(tx), { kind: 'source', ref: ref.id })).rejects.toMatchObject(unavailable);
    await expect(resolve(tx, teachingRead(tx), {
      kind: 'capsule', basis: [{ ...ref, learner, type, accessEpoch, mode: 'pinned' }],
    })).rejects.toMatchObject(unavailable);
  });
});

studioPgTest('MAN-679 excludes held attempts and papers from SDK rows, evidence and witnesses', async db => {
  const scope = { learner: studioLearner };
  const modules = await loadStudioTestModules('activity');
  const { send } = studioTestCommands(db, modules, 'sdk-hold', 'storage');
  const paperId = stableId('sdk-paper');
  const id = stableId('sdk-attempt');
  const asOf = '2026-12-11T00:01:00.000Z';
  await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: {
    title: '小测', materialId: null, savedAt: asOf,
    questions: [{ id: 'q1', kind: 'numeric', prompt: '1+1', answer: 2, tolerance: 0, unit: null, explanation: null }],
  } });
  await send('activity.setWorkspaceTeaching', 'paper-use', { id: paperId, expectedRev: 1, enabled: true });
  await send('activity.submitWorkbookAttempt', 'attempt', { id, data: {
    paperId, requestId: 'sdk-attempt', submittedAt: asOf, answers: { q1: '2' },
  } });
  await send('activity.setWorkspaceTeaching', 'attempt-use', { id, expectedRev: 1, enabled: true });
  const held = (target: string) => db.tx(scope, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, stableId('hold', target), memoryHoldType, { held: true, target }, ['storage'])));
  const seen = new Set<string>();
  const access = {
    turn: stableId('turn'), maySend: () => true, known: () => false,
    track: (fact: FactSnapshot) => seen.add(fact.ref.id), trackRetention() {}, trackNegative() {},
  };
  const sdk = (method: 'attempts' | 'evidence_slice', args = {}) => db.snapshot(scope, async tx =>
    readLearningSdk(tx, { method, args }, access, asOf, await readLearnerClock(tx)));
  await expect(sdk('attempts')).resolves.toMatchObject({ value: [{ id, paper_id: paperId }] });
  await expect(sdk('evidence_slice', { exam_pacing: true })).resolves.toMatchObject({
    value: { events: [{ ref: id }] },
  });
  expect(seen.has(id)).toBe(true);
  await held(id);
  seen.clear();
  await expect(sdk('attempts')).resolves.toEqual({ value: [] });
  for (const args of [{}, { exam_pacing: true }, { exam_pacing_items: true }]) {
    const result = await sdk('evidence_slice', args);
    expect(result).toMatchObject({ value: { events: [] } });
    expect(JSON.stringify(result)).not.toContain(id);
  }
  await expect(db.snapshot(scope, tx => readPythonAttempts(tx, { refs: [{ id }] }, access)))
    .resolves.toMatchObject({ ok: false, code: 'not_found' });
  expect(seen.size).toBe(0);
  await held(paperId);
  for (const method of ['attempts', 'evidence_slice'] as const) {
    await expect(sdk(method, { paper_ids: [paperId] })).resolves.toMatchObject({ ok: false, code: 'not_found' });
  }
  expect(seen.size).toBe(0);
});
