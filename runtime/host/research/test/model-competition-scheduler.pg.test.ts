import { expect, vi } from 'vitest';
import { factId, readSlotDerivations, type Revision } from '@mangekyo/kernel/host-api';
import { helpExposureType } from '@mangekyo/module-activity/views/help-exposure-values';
import { workbookPresentationType } from '@mangekyo/module-activity/views/workbook-presentation-values';
import { gradeNumericAttempt } from './fixtures/research-pg.ts';
import { workbookAttemptType, workbookPaper, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { workbookAppealGradeType } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import {
  conceptAsset, eraseStudioFact, holdSeed, knowledgeEdge, lockedWrite, mutateFactAccess, seedFactRows,
  seedStudioBatch, seedStudioFact, seedStudioRevisions, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createModelCompetitionScheduler, type ModelCompetitionChange } from '../faculty-signals.ts';

const targetsEdge = (question: string, concept: string, scope: string) =>
  knowledgeEdge('targets_concept', 'question', question, 'concept', concept, { scope });
const conceptId = (index: number) => factId(stableId('man659-concept', String(index)));
const attemptId = (index: number) => factId(stableId('man659-attempt', String(index)));
const paperId = (index: number) => factId(stableId('man659-paper', String(index)));
const timestamp = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();

function attemptData(index: number, conceptIds: readonly string[]) {
  const questions = conceptIds.map((concept, item) => ({
    id: `q${item + 1}`, kind: 'numeric' as const, prompt: `第${item + 1}题`, conceptIds: [concept],
    answer: item + 1, tolerance: 0, unit: null,
  }));
  const savedAt = timestamp(index);
  const paper = workbookPaper({ title: `练习${index}`, materialId: null, savedAt, questions });
  return gradeNumericAttempt(paperId(index), paper, `req-man659-${index}`, savedAt);
}

studioPgTest('MAN-673 历史作答和概念边均越过 200 条后仍能找到唯一关联', async db => {
  const scheduler = createModelCompetitionScheduler(db);
  const target = conceptId(201);
  const question = factId(stableId('tail-question')), other = factId(stableId('other-question'));
  const edges = Array.from({ length: 202 }, (_, i) => factId(stableId('edge', String(i)))).sort();
  const oldest = attemptData(0, [conceptId(0)]);
  Object.assign(oldest.paper.questions[0]!, { sourceQuestionRef: { id: question, rev: 1 } });
  await lockedWrite(db, (tx, tick) => seedStudioFact(tx, tick, attemptId(0), workbookAttemptType, oldest, ['storage']));
  await lockedWrite(db, async (tx, tick) => {
    const seed = (id: string, type: string, data: unknown) =>
      seedStudioFact(tx, tick, id, type, data, ['storage', 'teaching']);
    await seed(question, assetType, simpleQuestionAsset('tail'));
    await seed(other, assetType, simpleQuestionAsset('other'));
    await seed(target, assetType, {
      kind: 'concept', title: 'tail', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: 't' } }],
    });
    for (const [i, edge] of edges.entries()) {
      await seed(edge, knowledgeEdgeType, targetsEdge(i === 201 ? question : other, target, String(i)));
      if (i) await seed(attemptId(i), workbookAttemptType, attemptData(i, [conceptId(0)]));
    }
  });
  expect(await scheduler.runNow({ conceptIds: [target] })).toEqual([target]);
  scheduler.stop();
});

studioPgTest('MAN-659 模型竞争只重算受影响概念，无变化短路并保持授权失效安全', async db => {
  const host = studioHost(db);
  const concepts = Array.from({ length: 320 }, (_, index) => conceptId(index));
  const group = (index: number) => concepts.slice(index * 4, index * 4 + 4);
  const historical = Array.from({ length: 80 }, (_, i) => ({ id: attemptId(i), data: attemptData(i, group(i)) }));
  await lockedWrite(db, async (tx, tick) => {
    const assets = concepts.map(id => ({ id, data: conceptAsset(id, { basis: [] }) }));
    await seedStudioBatch(tx, tick, assetType, assets, ['storage', 'teaching']);
    await seedStudioBatch(tx, tick, workbookAttemptType, historical, ['storage']);
  });
  const scheduler = createModelCompetitionScheduler(db, { debounceMs: 20 });
  const counts = async () => (await db.query<{ derived: number; superseded: number; events: number }>(
    `SELECT count(*)::int AS derived, count(*) FILTER (WHERE lifecycle='superseded')::int AS superseded,
       (SELECT count(*)::int FROM change_set WHERE learner_id=$1 AND source_kind='slot'
        AND source_key::jsonb->>0=$2) AS events
       FROM derivations WHERE learner_id=$1 AND slot_type=$2`, [studioLearner, modelCompetitionType],
  )).rows[0]!;
  const derivedCount = async () => (await counts()).derived;
  const clock = async () => (await db.query<{ clock: string }>(
    'SELECT clock::text AS clock FROM learners WHERE id=$1', [studioLearner])).rows[0]!.clock;
  const slots = async (id: string) => host.snapshot(tx => readSlotDerivations(tx, {
    slotTypes: [modelCompetitionType], slotKeys: [id], order: 'effective_desc',
  }));
  const current = async (id: string) =>
    (await slots(id)).find(row => row.lifecycle === 'effective' && row.slotCurrentId === row.id);
  const seed = (id: string, type: string, data: unknown) =>
    lockedWrite(db, (tx, tick) => seedStudioFact(tx, tick, id, type, data, ['storage']));
  const notify = (factType: string, kind: string, id: string, force = false) => {
    const change: ModelCompetitionChange = { factType, kind, ref: { id, rev: 1 as Revision }, ...(force && { force }) };
    expect(scheduler.notifyFactsChanged([change]), `${kind} ${factType}`).toBe(true);
  };
  const correct = async (index: number, tick: number) => {
    const { id, data } = historical[index]!;
    await factWriter(db, { learner: studioLearner, purpose: 'storage' })([{
      kind: 'correct', id, expectedRev: 1 as Revision, data,
    }], tick);
    notify(workbookAttemptType, 'correct', id);
  };
  const priorSlots = async (targets: readonly string[]) => Promise.all(targets.map(async target => {
    const row = await current(target);
    expect(row, target).toBeDefined();
    return { target, id: row!.id };
  }));
  const verifyRecomputed = async (targets: readonly string[]) => {
    const old = await priorSlots(targets);
    const before = await counts();
    return async () => {
      expect(await counts()).toEqual({
        derived: before.derived + old.length, superseded: before.superseded + old.length,
        events: before.events + old.length * 2,
      });
      for (const { target, id } of old) {
        const rows = await slots(target);
        const active = rows.filter(row => row.lifecycle === 'effective');
        expect(active, target).toHaveLength(1);
        expect(active[0]!.slotCurrentId).toBe(active[0]!.id);
        expect(active[0]!.id).not.toBe(id);
        expect(rows.find(r => r.id === id)?.lifecycle, target).toBe('superseded');
      }
    };
  };
  const assertRecomputed = async (targets: readonly string[], action: () => Promise<void>) => {
    const check = await verifyRecomputed(targets);
    await action();
    const before = await clock();
    using transactions = vi.spyOn(db, 'tx');
    const derived = await scheduler.runNow();
    expect(transactions).toHaveBeenCalledTimes(targets.length);
    expect([...derived].sort()).toEqual([...targets].sort());
    expect(BigInt(await clock()) - BigInt(before)).toBe(BigInt(targets.length));
    await check();
  };

  expect([...(await scheduler.runNow())].sort()).toEqual([...concepts].sort());
  const initial = await counts(), noChangeClock = await clock();
  expect(initial).toMatchObject({ derived: 320, events: 320 });
  using noChangeTx = vi.spyOn(db, 'tx');
  expect(await scheduler.runNow()).toEqual([]);
  expect(noChangeTx).not.toHaveBeenCalled();
  noChangeTx.mockRestore();
  expect(await counts()).toEqual(initial);
  expect(await clock()).toBe(noChangeClock);

  const questionAsset = factId(stableId('man659-question-asset', '0'));
  const conceptEdge = factId(stableId('man659-concept-edge', '0'));
  const questionHold = factId(stableId('man659-question-hold', '0'));
  const holdPaper = factId(stableId('man659-hold-paper', '0'));
  const questionTarget = concepts[250]!, paperConcept = concepts[251]!;
  const grant = ['storage', 'teaching'];
  await lockedWrite(db, (tx, tick) => seedFactRows(tx, tick, [
    [questionAsset, assetType, {
      kind: 'question', title: '模型竞争题', promptBlockId: 'p',
      blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: '题面' } }],
    }, grant],
    [conceptEdge, knowledgeEdgeType, targetsEdge(questionAsset, questionTarget, 'man659'), grant],
    [holdPaper, workbookPaperType, attemptData(84, [paperConcept]).paper, ['storage']],
    holdSeed(questionHold, questionAsset),
  ]));
  notify(memoryHoldType, 'create', questionHold);
  const holdDerived = await scheduler.runNow();
  expect([...holdDerived].sort()).toEqual([...concepts].sort());
  expect(holdDerived).toEqual(expect.arrayContaining([questionTarget, paperConcept, concepts[10]!]));

  const create = (targets: readonly string[], type: string, id: string, data: unknown, force = false) =>
    assertRecomputed(targets, async () => {
      await seed(id, type, data);
      notify(type, 'create', id, force);
    });
  for (const [index, positions] of [[80, [316, 317]], [81, [312]], [82, [308, 309]]] as const) {
    const targets = positions.map(i => concepts[i]!);
    const untouched = concepts.find(c => !targets.includes(c))!;
    const [before] = await priorSlots([untouched]);
    const id = factId(stableId('man659-new-attempt', String(index)));
    await create(targets, workbookAttemptType, id, attemptData(index, targets));
    expect(await current(untouched)).toMatchObject({ id: before!.id, lifecycle: 'effective' });
  }
  await assertRecomputed(group(75), async () => {
    await mutateFactAccess(db, attemptId(75), { bumpEpoch: true });
    notify(workbookAttemptType, 'set_purpose', attemptId(75));
  });
  await assertRecomputed(group(70), () => correct(70, 659));
  const holdId = factId(stableId('man659-hold', attemptId(71)));
  await create(group(71), memoryHoldType, holdId, { target: attemptId(71), held: true });

  const helpPaper = paperId(75), helpId = factId(stableId('man659-help', '0'));
  const help = (activityId: string) => ({ mount: { activityId, item: { itemId: 'q1' } } });
  await seed(helpPaper, workbookPaperType, historical[75]!.data.paper);
  await create([group(75)[0]!], helpExposureType, helpId, help(helpPaper));

  const presentationId = factId(stableId('man659-presentation', '0'));
  await seed(presentationId, workbookPresentationType,
    { paper: { id: helpPaper, rev: 1 }, items: ['q1'], kind: 'question', phase: 'permit' });
  await mutateFactAccess(db, presentationId, { retract: true });
  const presentationSnapshots = vi.spyOn(db, 'snapshot');
  notify(workbookPresentationType, 'retract', presentationId);
  expect(await scheduler.runNow()).toEqual([]); expect(presentationSnapshots.mock.calls.length).toBeLessThan(50);
  presentationSnapshots.mockRestore();

  const helpShiftId = factId(stableId('man659-help-shift', '0'));
  const shiftConcepts = [concepts[316]!, concepts[308]!];
  await assertRecomputed(shiftConcepts, async () => {
    await lockedWrite(db, async (tx, tick) => {
      for (const [position, concept] of shiftConcepts.entries()) {
        const index = 84 + position;
        const { paper } = attemptData(index, [concept]);
        await seedStudioFact(tx, tick, paperId(index), workbookPaperType, paper, ['storage']);
      }
      const mounts = [help(paperId(84)), help(paperId(85))] as const;
      await seedStudioRevisions(tx, tick, helpShiftId, helpExposureType, mounts, ['storage']);
    });
    notify(helpExposureType, 'correct', helpShiftId, true);
  });

  const paperFactId = factId(stableId('man659-new-paper', '0'));
  const paperTargets = [concepts[264]!, concepts[265]!];
  await create(paperTargets, workbookPaperType, paperFactId, attemptData(83, paperTargets).paper, true);
  await create(group(67), workbookAppealGradeType, stableId('man659-appeal', '0'), {
    paperId: paperId(67), attemptId: attemptId(67), attemptRev: 1, itemId: 'q1',
  }, true);

  const misId = factId(stableId('man659-misconception', '0')); const misTargets = [concepts[252]!, concepts[256]!];
  const contributionData = (concept: string) => ({
    source: { id: attemptId(0), rev: 1, accessEpoch: '0' },
    origin: workbookAttemptType, itemId: 'q1', conceptId: concept,
  });
  await assertRecomputed(misTargets, async () => {
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioRevisions(tx, tick, misId, misconceptionType, [
        contributionData(misTargets[0]!), contributionData(misTargets[1]!),
      ], ['storage'])));
    notify(misconceptionType, 'correct', misId, true);
  });

  await assertRecomputed(group(72), async () => {
    await db.query(
      `UPDATE derivations SET freshness='behind' WHERE learner_id=$1 AND slot_type=$2
        AND slot_key=ANY($3::text[]) AND lifecycle='effective'`,
      [studioLearner, modelCompetitionType, group(72)],
    );
    await correct(72, 660);
  });

  const retry = await verifyRecomputed(group(76));
  await correct(76, 661);
  const failOnce = vi.spyOn(db, 'snapshot').mockRejectedValueOnce(new Error('model-competition-failure'));
  await expect(scheduler.runNow()).rejects.toThrow('model-competition-failure');
  failOnce.mockRestore();
  await vi.waitFor(retry, { interval: 10, timeout: 1000 });

  for (const index of [74, 73]) {
    const targets = group(index), id = attemptId(index);
    const previous = await priorSlots(targets);
    const count = await derivedCount();
    if (index === 74) await mutateFactAccess(db, id, { retract: true });
    else await eraseStudioFact(db, id, stableId('man659-erase'));
    notify(workbookAttemptType, 'retract', id);
    const affected = await scheduler.runNow();
    if (index === 74) expect([...affected].sort()).toEqual([...targets].sort());
    expect(await derivedCount()).toBe(count);
    for (const { target, id } of previous) {
      expect(await current(target), target).toBeUndefined();
      expect((await slots(target)).find(row => row.id === id)?.lifecycle, target).toBe('stale');
    }
  }

  const delayedId = (index: number) => factId(stableId('man659-concurrent', String(index)));
  const concurrentConcepts = [concepts[304]!, concepts[305]!], interaction = [delayedId(0), delayedId(1)];
  for (const [position, id] of interaction.entries())
    await seed(id, workbookAttemptType, attemptData(90 + position, [concurrentConcepts[position]!]));
  const overlap = async (during: () => Promise<void>) => {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const snapshot = db.snapshot.bind(db);
    const spy = vi.spyOn(db, 'snapshot').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await resume.promise;
      return snapshot(...args);
    });
    const running = scheduler.runNow({ conceptIds: [concepts[316]!] });
    await entered.promise;
    try {
      await during();
    } finally {
      resume.resolve();
      await running;
    }
    return spy;
  };
  const beforeConcurrent = await derivedCount();
  const concurrent = await overlap(async () => {
    expect(await scheduler.runNow({ conceptIds: [concurrentConcepts[0]!] })).toEqual([]);
    notify(workbookAttemptType, 'create', interaction[1]!);
  });
  await vi.waitFor(async () => expect(await derivedCount()).toBe(beforeConcurrent + 2), { interval: 10 });
  concurrent.mockRestore();
  for (const id of concurrentConcepts) expect(await current(id), id).toBeDefined();
  const forceBefore = await derivedCount();
  expect((await scheduler.runNow({ force: true })).length).toBeGreaterThan(100);
  expect(await derivedCount()).toBeGreaterThan(forceBefore + 100);
  const full = await overlap(async () => { expect(await scheduler.runNow()).toEqual([]); });
  await vi.waitFor(() => expect(full.mock.calls.length).toBeGreaterThanOrEqual(20), { interval: 10, timeout: 3000 });
  full.mockRestore();
  scheduler.stop();
}, { timeout: 60_000 });
