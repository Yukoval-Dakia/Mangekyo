import { expect, vi } from 'vitest';
import { commandId, eraseOriginal, factId, readSlotDerivations, type Revision } from '@mangekyo/kernel/host-api';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { workbookPresentationType } from '@mangekyo/module-activity/views/workbook-presentation-values';
import { workbookAttemptType, workbookGradingVersion, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { workbookAppealGradeType } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { mutateFactAccess, seedStudioFact, seedStudioRevisions, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createModelCompetitionScheduler, type ModelCompetitionChange } from '../faculty-signals.ts';

const conceptId = (index: number) => factId(stableId('man659-concept', String(index)));
const attemptId = (index: number) => factId(stableId('man659-attempt', String(index)));
const paperId = (index: number) => factId(stableId('man659-paper', String(index)));
const timestamp = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();

function attemptData(index: number, conceptIds: readonly string[]) {
  const paperIdValue = paperId(index);
  const questions = conceptIds.map((concept, item) => ({
    id: `q${item + 1}`, kind: 'numeric' as const, prompt: `第${item + 1}题`, answer: item + 1, tolerance: 0, unit: null,
    conceptIds: [concept],
  }));
  return {
    requestId: `req-man659-${index}`, submittedAt: timestamp(index), gradingVersion: workbookGradingVersion, paperId: paperIdValue,
    paper: { title: `练习${index}`, materialId: null, savedAt: timestamp(index), questions },
    answers: Object.fromEntries(questions.map(question => [question.id, 0])),
    feedback: questions.map(question => ({
      questionId: question.id, result: 'incorrect' as const, answer: 0,
      expected: { kind: 'numeric' as const, value: question.answer, tolerance: 0, unit: null }, explanation: null,
    })),
  };
}

const change = (factType: string, kind: string, id: string): ModelCompetitionChange => ({
  factType, kind, ref: { id, rev: 1 as Revision },
});

studioPgTest('MAN-659 模型竞争只重算受影响概念，无变化短路并保持授权失效安全', async db => {
  const host = studioHost(db);
  const concepts = Array.from({ length: 320 }, (_, index) => conceptId(index));
  const historical = Array.from({ length: 80 }, (_, index) => {
    const id = attemptId(index);
    return { id, data: attemptData(index, concepts.slice(index * 4, index * 4 + 4)) };
  });
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const concept of concepts) {
      await seedStudioFact(tx, tick, concept, 'content.asset', {
        kind: 'concept', title: concept, blocks: [], basis: [],
      }, ['storage', 'teaching']);
    }
    for (const attempt of historical) {
      await seedStudioFact(tx, tick, attempt.id, workbookAttemptType, attempt.data, ['storage']);
    }
  }));
  const scheduler = createModelCompetitionScheduler(db, { debounceMs: 20 });
  const derivedCount = async () => (await db.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM derivations WHERE learner_id=$1 AND slot_type=$2',
    [studioLearner, modelCompetitionType])).rows[0]!.count;
  const supersededCount = async () => (await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM derivations WHERE learner_id=$1 AND slot_type=$2 AND lifecycle='superseded'",
    [studioLearner, modelCompetitionType])).rows[0]!.count;
  const slotEvents = async (only?: readonly string[]) => (await db.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM change_set WHERE learner_id=$1 AND source_kind='slot'
      AND source_key::jsonb->>0=$2${only ? ' AND source_key::jsonb->>1=ANY($3::text[])' : ''}`,
    only ? [studioLearner, modelCompetitionType, only] : [studioLearner, modelCompetitionType],
  )).rows[0]!.count;
  const clock = async () => (await db.query<{ clock: string }>(
    'SELECT clock::text AS clock FROM learners WHERE id=$1', [studioLearner])).rows[0]!.clock;
  const slots = async (id: string) => host.snapshot(tx => readSlotDerivations(tx, {
    slotTypes: [modelCompetitionType], slotKeys: [id], order: 'effective_desc',
  }));
  const current = async (id: string) => (await slots(id)).find(row => row.lifecycle === 'effective' && row.slotCurrentId === row.id);

  expect(new Set(await scheduler.runNow())).toEqual(new Set(concepts));
  expect(await derivedCount()).toBe(320);
  expect(await slotEvents()).toBe(320);
  const noChangeClock = await clock();
  const noChangeTx = vi.spyOn(db, 'tx');
  expect(await scheduler.runNow()).toEqual([]);
  expect(noChangeTx).not.toHaveBeenCalled();
  noChangeTx.mockRestore();
  expect(await derivedCount()).toBe(320);
  expect(await slotEvents()).toBe(320);
  expect(await clock()).toBe(noChangeClock);

  const questionAsset = factId(stableId('man659-question-asset', '0'));
  const conceptEdge = factId(stableId('man659-concept-edge', '0'));
  const questionHold = factId(stableId('man659-question-hold', '0'));
  const holdPaper = factId(stableId('man659-hold-paper', '0'));
  const questionTarget = concepts[250]!;
  const paperConcept = concepts[251]!;
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, questionAsset, assetType, {
      kind: 'question', title: '模型竞争题', promptBlockId: 'p',
      blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: '题面' } }],
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, conceptEdge, knowledgeEdgeType, {
      kind: 'targets_concept', scope: 'man659',
      sourceUses: [{ id: questionAsset, rev: 1, accessEpoch: '0' }, { id: questionTarget, rev: 1, accessEpoch: '0' }],
      from: { kind: 'question', sourceUse: { id: questionAsset, rev: 1, accessEpoch: '0' } },
      to: { kind: 'concept', sourceUse: { id: questionTarget, rev: 1, accessEpoch: '0' } },
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, holdPaper, workbookPaperType, attemptData(84, [paperConcept]).paper, ['storage']);
    await seedStudioFact(tx, tick, questionHold, memoryHoldType, { target: questionAsset, held: true }, ['storage']);
  }));
  scheduler.notifyFactsChanged([change(memoryHoldType, 'create', questionHold)]);
  const holdDerived = await scheduler.runNow();
  expect(new Set(holdDerived)).toEqual(new Set(concepts));
  expect(holdDerived).toEqual(expect.arrayContaining([questionTarget, paperConcept, concepts[10]!]));

  const submit = async (index: number, changedConcepts: readonly string[]) => {
    const id = factId(stableId('man659-new-attempt', String(index)));
    const before = { derived: await derivedCount(), superseded: await supersededCount(), events: await slotEvents() };
    const old = await Promise.all(changedConcepts.map(current));
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id, workbookAttemptType, attemptData(index, changedConcepts), ['storage'])));
    const beforeTick = await clock();
    expect(scheduler.notifyFactsChanged([change(workbookAttemptType, 'create', id)])).toBe(true);
    const publishTx = vi.spyOn(db, 'tx');
    const affected = await scheduler.runNow();
    expect(publishTx).toHaveBeenCalledTimes(changedConcepts.length);
    publishTx.mockRestore();
    expect(new Set(affected)).toEqual(new Set(changedConcepts));
    expect(await derivedCount()).toBe(before.derived + changedConcepts.length);
    expect(await supersededCount()).toBe(before.superseded + changedConcepts.length);
    expect(await slotEvents()).toBe(before.events + changedConcepts.length * 2);
    expect(BigInt(await clock()) - BigInt(beforeTick)).toBe(BigInt(changedConcepts.length));
    for (const [position, concept] of changedConcepts.entries()) {
      const rows = await slots(concept);
      expect(rows.filter(row => row.lifecycle === 'effective' && row.slotCurrentId === row.id)).toHaveLength(1);
      expect(rows.find(row => row.id === old[position]!.id)).toMatchObject({ lifecycle: 'superseded' });
      expect((await current(concept))!.id).not.toBe(old[position]!.id);
    }
    const untouched = concepts.find(concept => !changedConcepts.includes(concept))!;
    const untouchedBefore = await current(untouched);
    expect((await slots(untouched)).filter(row => row.id === untouchedBefore!.id)).toMatchObject([{ lifecycle: 'effective' }]);
  };

  await submit(80, [concepts[316]!, concepts[317]!]);
  await submit(81, [concepts[312]!]);
  await submit(82, [concepts[308]!, concepts[309]!]);

  const assertRecomputed = async (targets: readonly string[], action: () => Promise<void>) => {
    const before = { derived: await derivedCount(), superseded: await supersededCount(), events: await slotEvents() };
    const previous = await Promise.all(targets.map(current));
    await action();
    const beforeRunClock = await clock();
    const derived = await scheduler.runNow();
    expect(new Set(derived)).toEqual(new Set(targets));
    expect(await derivedCount()).toBe(before.derived + targets.length);
    expect(await supersededCount()).toBe(before.superseded + targets.length);
    expect(await slotEvents()).toBe(before.events + targets.length * 2);
    expect(BigInt(await clock()) - BigInt(beforeRunClock)).toBe(BigInt(targets.length));
    for (const [position, target] of targets.entries()) {
      const rows = await slots(target);
      expect(rows.find(row => row.id === previous[position]!.id)).toMatchObject({ lifecycle: 'superseded' });
      expect((await current(target))!.id).not.toBe(previous[position]!.id);
      expect(rows.filter(row => row.lifecycle === 'effective')).toHaveLength(1);
    }
  };
  const group = (index: number) => concepts.slice(index * 4, index * 4 + 4);

  await assertRecomputed(group(75), async () => {
    await mutateFactAccess(db, historical[75]!.id, { bumpEpoch: true });
    scheduler.notifyFactsChanged([change(workbookAttemptType, 'set_purpose', historical[75]!.id)]);
  });
  await assertRecomputed(group(70), async () => {
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
      kind: 'correct', id: historical[70]!.id, expectedRev: 1 as Revision, data: historical[70]!.data,
    }], 659);
    scheduler.notifyFactsChanged([change(workbookAttemptType, 'correct', historical[70]!.id)]);
  });
  const holdId = factId(stableId('man659-hold', historical[71]!.id));
  await assertRecomputed(group(71), async () => {
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, holdId, memoryHoldType, { target: historical[71]!.id, held: true }, ['storage'])));
    scheduler.notifyFactsChanged([change(memoryHoldType, 'create', holdId)]);
  });

  const helpPaper = paperId(75);
  const helpId = factId(stableId('man659-help', '0'));
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, helpPaper, workbookPaperType, historical[75]!.data.paper, ['storage'])));
  await assertRecomputed([group(75)[0]!], async () => {
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, helpId, helpExposureType, { mount: { activityId: helpPaper, item: { itemId: 'q1' } } }, ['storage'])));
    scheduler.notifyFactsChanged([change(helpExposureType, 'create', helpId)]);
  });

  const presentationId = factId(stableId('man659-presentation', '0'));
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, presentationId, workbookPresentationType, {
      paper: { id: helpPaper, rev: 1 }, items: ['q1'], kind: 'question', phase: 'permit',
    }, ['storage'])));
  await mutateFactAccess(db, presentationId, { retract: true });
  const presentationSnapshots = vi.spyOn(db, 'snapshot');
  expect(scheduler.notifyFactsChanged([change(workbookPresentationType, 'retract', presentationId)])).toBe(true);
  expect(await scheduler.runNow()).toEqual([]);
  expect(presentationSnapshots.mock.calls.length).toBeLessThan(50);
  presentationSnapshots.mockRestore();

  const helpShiftId = factId(stableId('man659-help-shift', '0'));
  const shiftConcepts = [concepts[316]!, concepts[308]!];
  await assertRecomputed(shiftConcepts, async () => {
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const [position, concept] of shiftConcepts.entries())
        await seedStudioFact(tx, tick, paperId(84 + position), workbookPaperType, attemptData(84 + position, [concept]).paper, ['storage']);
      await seedStudioRevisions(tx, tick, helpShiftId, helpExposureType, [
        { mount: { activityId: paperId(84), item: { itemId: 'q1' } } },
        { mount: { activityId: paperId(85), item: { itemId: 'q1' } } },
      ], ['storage']);
    }));
    scheduler.notifyFactsChanged([{ ...change(helpExposureType, 'correct', helpShiftId), force: true }]);
  });

  const paperFactId = factId(stableId('man659-new-paper', '0'));
  const paperTargets = [concepts[264]!, concepts[265]!];
  await assertRecomputed(paperTargets, async () => {
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, paperFactId, workbookPaperType, attemptData(83, paperTargets).paper, ['storage'])));
    scheduler.notifyFactsChanged([{ ...change(workbookPaperType, 'create', paperFactId), force: true }]);
  });

  const gradeId = factId(stableId('man659-appeal', '0'));
  await assertRecomputed(group(67), async () => {
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, gradeId, workbookAppealGradeType, {
        paperId: paperId(67), attemptId: historical[67]!.id, attemptRev: 1, itemId: 'q1',
      }, ['storage'])));
    scheduler.notifyFactsChanged([{ ...change(workbookAppealGradeType, 'create', gradeId), force: true }]);
  });

  const misId = factId(stableId('man659-misconception', '0'));
  const misTargets = [concepts[252]!, concepts[256]!];
  const contributionData = (concept: string) => ({
    source: { id: historical[0]!.id, rev: 1, accessEpoch: '0' }, origin: workbookAttemptType, itemId: 'q1', conceptId: concept,
  });
  await assertRecomputed(misTargets, async () => {
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioRevisions(tx, tick, misId, misconceptionType, [
        contributionData(misTargets[0]!), contributionData(misTargets[1]!),
      ], ['storage'])));
    scheduler.notifyFactsChanged([{ ...change(misconceptionType, 'correct', misId), force: true }]);
  });

  await assertRecomputed(group(72), async () => {
    await db.query(
      `UPDATE derivations SET freshness='behind' WHERE learner_id=$1 AND slot_type=$2
        AND slot_key=ANY($3::text[]) AND lifecycle='effective'`,
      [studioLearner, modelCompetitionType, group(72)],
    );
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
      kind: 'correct', id: historical[72]!.id, expectedRev: 1 as Revision, data: historical[72]!.data,
    }], 660);
    scheduler.notifyFactsChanged([change(workbookAttemptType, 'correct', historical[72]!.id)]);
  });

  const failTargets = group(76);
  const failBefore = { derived: await derivedCount(), superseded: await supersededCount(), events: await slotEvents() };
  const failPrevious = await Promise.all(failTargets.map(current));
  await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
    kind: 'correct', id: historical[76]!.id, expectedRev: 1 as Revision, data: historical[76]!.data,
  }], 661);
  scheduler.notifyFactsChanged([change(workbookAttemptType, 'correct', historical[76]!.id)]);
  const failOnce = vi.spyOn(db, 'snapshot').mockRejectedValueOnce(new Error('model-competition-failure'));
  await expect(scheduler.runNow()).rejects.toThrow('model-competition-failure');
  failOnce.mockRestore();
  for (let attempt = 0; attempt < 100 && await derivedCount() < failBefore.derived + failTargets.length; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(await derivedCount()).toBe(failBefore.derived + failTargets.length);
  expect(await supersededCount()).toBe(failBefore.superseded + failTargets.length);
  expect(await slotEvents()).toBe(failBefore.events + failTargets.length * 2);
  for (const [position, target] of failTargets.entries()) {
    expect((await slots(target)).find(row => row.id === failPrevious[position]!.id)).toMatchObject({ lifecycle: 'superseded' });
    expect((await current(target))!.id).not.toBe(failPrevious[position]!.id);
  }

  const revoked = group(74);
  const revokedPrevious = await Promise.all(revoked.map(current));
  const beforeRevokeDerived = await derivedCount();
  await mutateFactAccess(db, historical[74]!.id, { retract: true });
  scheduler.notifyFactsChanged([change(workbookAttemptType, 'retract', historical[74]!.id)]);
  expect(new Set(await scheduler.runNow())).toEqual(new Set(revoked));
  expect(await derivedCount()).toBe(beforeRevokeDerived);
  for (const [position, target] of revoked.entries()) {
    expect(await current(target)).toBeUndefined();
    expect((await slots(target)).find(row => row.id === revokedPrevious[position]!.id)).toMatchObject({ lifecycle: 'stale' });
  }

  const erased = group(73);
  const erasedPrevious = await Promise.all(erased.map(current));
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(stableId('man659-erase')), root: historical[73]!.id, expectedRev: 1,
  }, async () => ({ ids: [historical[73]!.id], commandTypes: [] }), async () => {});
  scheduler.notifyFactsChanged([change(workbookAttemptType, 'retract', historical[73]!.id)]);
  await scheduler.runNow();
  for (const [position, target] of erased.entries()) {
    expect(await current(target)).toBeUndefined();
    expect((await slots(target)).find(row => row.id === erasedPrevious[position]!.id)).toMatchObject({ lifecycle: 'stale' });
  }

  const delayedId = (index: number) => factId(stableId('man659-concurrent', String(index)));
  const concurrentConcepts = [concepts[304]!, concepts[305]!];
  const interaction = [delayedId(0), delayedId(1)];
  for (const [position, id] of interaction.entries()) {
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id, workbookAttemptType, attemptData(90 + position, [concurrentConcepts[position]!]), ['storage'])));
  }
  const originalSnapshot = db.snapshot.bind(db);
  let delayed = false;
  vi.spyOn(db, 'snapshot').mockImplementation(async (...args) => {
    if (!delayed) {
      delayed = true;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return originalSnapshot(...args);
  });
  const beforeConcurrent = await derivedCount();
  const running = scheduler.runNow({ conceptIds: [concepts[316]!] });
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(await scheduler.runNow({ conceptIds: [concurrentConcepts[0]!] })).toEqual([]);
  scheduler.notifyFactsChanged([change(workbookAttemptType, 'create', interaction[1]!)]);
  await running;
  for (let attempt = 0; attempt < 100 && await derivedCount() < beforeConcurrent + 2; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(await derivedCount()).toBe(beforeConcurrent + 2);
  expect(await current(concurrentConcepts[0]!)).toBeDefined();
  expect(await current(concurrentConcepts[1]!)).toBeDefined();
  vi.restoreAllMocks();
  const forceBefore = await derivedCount();
  const forced = await scheduler.runNow({ force: true });
  expect(forced.length).toBeGreaterThan(100);
  expect(await derivedCount()).toBeGreaterThan(forceBefore + 100);
  let snapshotCalls = 0;
  const countedSnapshot = db.snapshot.bind(db);
  vi.spyOn(db, 'snapshot').mockImplementation(async (...args) => {
    snapshotCalls += 1;
    if (snapshotCalls === 1) await new Promise(resolve => setTimeout(resolve, 60));
    return countedSnapshot(...args);
  });
  const noArgRun = scheduler.runNow({ conceptIds: [concepts[316]!] });
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(await scheduler.runNow()).toEqual([]);
  await noArgRun;
  let lastCalls = -1, stable = 0;
  for (let attempt = 0; attempt < 300 && (snapshotCalls < 20 || stable < 5); attempt += 1) {
    if (snapshotCalls === lastCalls) stable += 1;
    else { lastCalls = snapshotCalls; stable = 0; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(snapshotCalls).toBeGreaterThanOrEqual(20);
  vi.restoreAllMocks();
  scheduler.stop();
}, { timeout: 60_000 });
