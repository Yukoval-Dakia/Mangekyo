import { expect } from 'vitest';
import { commandId, factId, type Revision, type Tick } from '../../../../kernel/src/declarations/ids.ts';
import { createCommandHandler } from '../../../../kernel/src/commands/handle.ts';
import { createCommandReadContext } from '../../../../kernel/src/commands/reads.ts';
import type { ReadTransaction } from '../../../../kernel/src/db/types.ts';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { projectHelpExposure, type AdmittedHelpEvent } from '@mangekyo/module-activity/views/help-exposure';
import { helpExposure, helpExposureType, type HelpTarget } from '@mangekyo/module-activity/views/help-exposure-values';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { setWorkspaceTeachingCommand } from '@mangekyo/module-activity/views/workspace-entry-values';
import { stableId, studioLearner as learner } from '../../core/identity.ts';
import { loadStudioTestModule, loadStudioTestModules } from './modules.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { openTakeaway } from '../../classroom-workbook/takeaway.ts';
import { studioWorkbookEvidence } from '../../research/retention-posttest.ts';
import { seedDerivationSlot, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';

const baseQuestions = [
  { id: 'q1', kind: 'exact' as const, prompt: '两点确定一条什么？', answers: ['直线'] },
  { id: 'q2', kind: 'exact' as const, prompt: '平行四边形对角线怎样？', answers: ['互相平分'] },
];

studioPgTest('records own-words takeaways with delay-safe L0 exposure in PostgreSQL', async db => {
  const activity = await loadStudioTestModule('activity');
  const takeaways = openTakeaway(db, activity);
  const workbook = openWorkbook(db, activity, { onResearchFactsChanged: async () => {} });
  const read = (tx: ReadTransaction) => createCommandReadContext(tx, storagePurpose);

  const paper = await workbook.save({ requestId: 'cap22-paper', title: '错题卷', questions: baseQuestions });
  const attempt = (await workbook.submit(paper.id, { requestId: 'cap22-attempt', answers: { q1: '线段', q2: '互相平分' } })).attempts[0]!;
  const attemptRev = 1 as Revision;
  const openArgs = { paperRev: paper.revision!, itemId: 'q1', sourcePaperId: paper.id, sourceAttempt: { id: attempt.id, rev: attemptRev }, sourceItemId: 'q1' };

  await expect(takeaways.mutate(paper.id, attempt.id, 'save', { requestId: 'bad-item', attemptRev, itemId: 'q2', text: '先想定义' })).rejects.toMatchObject({ status: 400 });
  const saveArgs = { requestId: 'takeaway-1', attemptRev, itemId: 'q1', text: '先定两点' };
  const saved = await takeaways.mutate(paper.id, attempt.id, 'save', saveArgs) as { id: string; undo_token: string };
  const pin = await db.snapshot({ learner }, tx => read(tx).fact(factId(saved.id), { mode: 'following' }));
  expect(pin).toMatchObject({ type: 'companion.claim', purpose: [storagePurpose], value: { sticky: true, text: '先定两点' } });
  expect(saved.id).toMatch(/^[0-9A-Z]{26}$/);
  expect(saved.undo_token).toMatch(/^[0-9A-Z]{26}$/);
  expect(await takeaways.read(paper.id, attempt.id, 'q1')).toMatchObject({ source: { attempt: { id: attempt.id, rev: 1 }, itemId: 'q1', href: `/papers/${paper.id}?attempt=${attempt.id}&item=q1` } });
  expect(await takeaways.mutate(paper.id, attempt.id, 'save', saveArgs)).toEqual(saved);

  const opened = await takeaways.mutate(paper.id, undefined, 'open', openArgs) as { kind: string; text: string; displayRef: string };
  expect(opened).toMatchObject({ kind: 'own-words', text: '先定两点' });
  expect(opened.displayRef).toMatch(/^[\w-]{43}$/);
  await expect(takeaways.mutate(paper.id, undefined, 'display', { ...openArgs, displayRef: '0'.repeat(43) })).rejects.toMatchObject({ status: 403 });
  expect(await takeaways.mutate(paper.id, undefined, 'display', { ...openArgs, displayRef: opened.displayRef })).toMatchObject({ recorded: true });

  const dependent = stableId('takeaway-dependent');
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick => seedDerivationSlot(tx, tick, {
    id: dependent, slotType: 'test.slot', slotKey: saved.id, deriver: 'test', value: {}, rememberHead: false,
    manifest: { version: 1, learner, purpose: 'storage', gatherTick: tick, inputs: [{ kind: 'fact', id: saved.id, rev: 1, accessEpoch: '0', mode: 'pinned' }] },
  })));

  expect(await takeaways.mutate(paper.id, undefined, 'undo', { undo_token: saved.undo_token })).toMatchObject({ status: 'withdrawn' });
  expect(await takeaways.read(paper.id, attempt.id, 'q1')).not.toHaveProperty('source');
  expect(await db.snapshot({ learner }, async tx =>
    (await tx.query<{ lifecycle: string }>('SELECT lifecycle FROM derivations WHERE learner_id=$1 AND id=$2', [learner, dependent])).rows[0]?.lifecycle)).toBe('stale');
  await expect(takeaways.mutate(paper.id, undefined, 'open', openArgs)).rejects.toMatchObject({ status: 404 });

  await takeaways.mutate(paper.id, attempt.id, 'save', { requestId: 'takeaway-2', attemptRev, itemId: 'q1', text: '定两点2' });
  await takeaways.mutate(paper.id, undefined, 'open', openArgs);
  const events = await db.snapshot({ learner }, async tx => {
    const submission = await read(tx).fact(factId(attempt.id), { mode: 'following' });
    const birth = await readActivitySubmissionBirth({ learner, query: tx.query }, submission.ref, 'activity.workbookAttempt');
    const { rows } = await tx.query<{ id: string; tick: string }>(
      `SELECT f.id, r.tick::text FROM fact_revs r JOIN facts f ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
       JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
       WHERE f.type=$1 AND r.data->'mount'->>'activityId'=$2 AND r.data->>'kind' IN ('opened','displayed')`, [helpExposureType, paper.id]);
    const mount: HelpTarget = { activityId: factId(paper.id), issuance: { id: factId(paper.id), rev: paper.revision! as Revision }, item: { itemId: 'q1' } };
    const admitted: AdmittedHelpEvent[] = [];
    for (const row of rows) {
      const event = await read(tx).fact(factId(row.id), { mode: 'following' });
      admitted.push({ ref: event.ref, admittedAt: row.tick as Tick, value: helpExposure(event.value) });
    }
    return projectHelpExposure({ submission: { ref: submission.ref, target: mount, cutoff: birth!.tick }, events: admitted, coverage: null });
  });
  expect(events.kind).not.toBe('exposed');

  const saved3 = await takeaways.mutate(paper.id, attempt.id, 'save', { requestId: 'takeaway-3', attemptRev, itemId: 'q1', text: '不可越权' }) as { id: string };
  await db.snapshot({ learner }, async tx => {
    expect((await read(tx).fact(factId(saved3.id), { mode: 'following' })).purpose).toEqual(['storage']);
    await expect(createCommandReadContext(tx, 'teaching').fact(factId(saved3.id), { mode: 'following' })).rejects.toMatchObject({ reason: 'purpose' });
  });
});

studioPgTest('anchors own-words L0 exposure to the frozen issuance and stays fail-closed', async db => {
  const activity = await loadStudioTestModule('activity');
  const takeaways = openTakeaway(db, activity);
  const workbook = openWorkbook(db, activity, { onResearchFactsChanged: async () => {} });
  const handle = createCommandHandler(db, { modules: [activity], hooks: { async onFactsChanged() {} } });
  const grant = (id: string, expectedRev: number, enabled: boolean) =>
    handle({ learner, actor: 'learner', purpose: storagePurpose, id: commandId(stableId('grant', id, String(expectedRev), String(enabled))),
      type: setWorkspaceTeachingCommand, input: { id, expectedRev, enabled } });
  const readEvidence = (paperId: string, attemptId: string) => db.snapshot({ learner }, async tx => {
    const read = createCommandReadContext(tx, 'teaching'), reader = studioWorkbookEvidence('teaching', () => true);
    return reader.readWorkbookEvidence(tx, read, await reader.openRetentionTarget(tx, read, factId(paperId), 'q1'), factId(attemptId));
  });

  const paper = await workbook.save({ requestId: 's11-paper', title: '错题卷', questions: baseQuestions });
  const attempt = (await workbook.submit(paper.id, { requestId: 's11-attempt', answers: { q1: '线段', q2: '互相平分' } })).attempts[0]!;
  const attemptRev = 1 as Revision;
  const openArgs = { paperRev: paper.revision!, itemId: 'q1', sourcePaperId: paper.id, sourceAttempt: { id: attempt.id, rev: attemptRev }, sourceItemId: 'q1' };
  const saved = await takeaways.mutate(paper.id, attempt.id, 'save', { requestId: 's11-takeaway', attemptRev, itemId: 'q1', text: '先定两点' }) as { id: string };
  const opened = await takeaways.mutate(paper.id, undefined, 'open', openArgs) as { displayRef: string };
  await takeaways.mutate(paper.id, undefined, 'display', { ...openArgs, displayRef: opened.displayRef });
  const reviewAttempt = (await workbook.submit(paper.id, { requestId: 's11-attempt-2', answers: { q1: '直线', q2: '互相平分' } })).attempts[0]!;
  expect((await grant(paper.id, 1, true)).state).toBe('done');
  expect((await takeaways.read(paper.id, reviewAttempt.id, 'q1') as { helpLevel: string }).helpLevel).toBe('hinted');

  const displayIds = (await db.snapshot({ learner }, tx => tx.query<{ id: string }>(
    `SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
     WHERE f.type=$1 AND r.rev=1 AND r.data->'mount'->>'activityId'=$2 AND r.data->>'kind'='displayed'`, [helpExposureType, paper.id]))).rows.map(r => r.id);
  expect(displayIds).toHaveLength(1);
  const workspace = openWorkspaceAccess(db, activity, ...await loadStudioTestModules('content', 'capture', 'plan'));
  const unrelated = stableId('ordinary-claim');
  await db.tx({ learner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, unrelated, 'companion.claim', { version: 0, quote: '普通记忆' }, ['storage'])));
  await expect(workspace.setTeaching(unrelated, { expectedRev: 1, enabled: true })).rejects.toMatchObject({ status: 404 });
  expect(await workspace.setTeaching(saved.id, { expectedRev: 1, enabled: true })).toMatchObject({ teaching: true, rev: 2 });
  for (const id of [displayIds[0]!, reviewAttempt.id]) await grant(id, 1, true);
  expect((await readEvidence(paper.id, reviewAttempt.id)).process.helpLevel).toBe('hinted');

  expect(await workspace.setTeaching(saved.id, { expectedRev: 2, enabled: false })).toMatchObject({ teaching: false, rev: 3 });
  expect((await readEvidence(paper.id, reviewAttempt.id)).process.helpLevel).toBe('unknown');
  expect((await takeaways.read(paper.id, reviewAttempt.id, 'q1') as { helpLevel: string }).helpLevel).toBe('hinted');

  const fresh = await workbook.save({ requestId: 's11-fresh', title: '干净卷', questions: [baseQuestions[0]!] });
  const freshAttempt = (await workbook.submit(fresh.id, { requestId: 's11-fresh-attempt', answers: { q1: '直线' } })).attempts[0]!;
  expect((await takeaways.read(fresh.id, freshAttempt.id, 'q1') as { helpLevel: string }).helpLevel).toBe('unknown');
});
