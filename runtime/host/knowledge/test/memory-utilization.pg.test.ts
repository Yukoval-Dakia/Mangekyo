import { expect } from 'vitest';
import {
  commandId, eraseOriginal, factId, learnerId, readUtilizationSummary, type Db,
} from '@mangekyo/kernel/host-api';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import {
  displayPaperItems, mutateFactAccess, seedStudioFact, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { listMemoryHolds } from '../memory-holds.ts';
import { publishRecallUsage } from '../memory-utilization.ts';

const id = (key: string) => factId(stableId('MAN-674', key));
const concept = id('concept');
const turn = id('turn');
const method = id('method');
const empty = { exposed: 0, cited: 0, correct: 0, incorrect: 0 };

async function fixture(db: Db, assertion = false) {
  const modules = await loadStudioTestModules('activity', 'companion');
  const workbook = openWorkbook(db, modules[0]);
  const { send } = studioTestCommands(db, modules, 'MAN-674', 'storage', { hooks: createStudioCommandHooks() });
  const host = studioHost(db);
  const grant = ['storage', 'teaching'];
  const text = 'private-method-marker';
  const playbook = {
    status: 'verified', strategyId: text, strategy_steps: [text], scope: { triggerConcepts: [concept] },
  };
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, concept, 'content.asset', {
      kind: 'concept', title: 'Add', blocks: [], basis: [],
    }, grant);
    await seedStudioFact(tx, tick, turn, 'activity.studyTurn', { answer: 'private-turn-marker' }, grant);
    if (assertion) {
      await seedStudioFact(tx, tick, method, 'companion.memoryAssertion', {
        kind: 'observation', text, scope: { kind: 'object', object: concept }, evidence_refs: [{ id: turn, rev: 1 }],
      }, grant);
    } else await seedStudioFact(tx, tick, method, 'learner.playbook', playbook, grant);
    await seedStudioFact(tx, tick, id('private'), 'learner.playbook', playbook, ['storage']);
    await seedStudioFact(tx, tick, id('curiosity'), 'learner.playbook', playbook, [...grant, 'curiosity']);
  }));
  const expose = () => host.lockedTx(tx => publishRecallUsage(tx, 'classroom_prep', turn,
    [method, id('private'), id('curiosity')].map(key => ({
      id: key, rev: 1, epoch: '0', quotation: { start: 0, end: text.length, text },
    })), text));
  const stats = () => host.snapshot(async tx => readUtilizationSummary(tx, [...await listMemoryHolds(tx)]));
  const rows = async () => (await db.query(
    'SELECT * FROM memory_utilization WHERE learner_id=$1', [studioLearner],
  )).rows;
  return { workbook, host, send, expose, stats, rows };
}

for (const mode of ['correct', 'incorrect', 'hint', 'late exposure', 'uncited'] as const) {
  studioPgTest(`MAN-674 real workbook feedback — ${mode}`, async db => {
    const { workbook, send, expose, stats, rows, host } = await fixture(db, mode === 'correct');
    if (mode === 'uncited') {
      await host.lockedTx(tx => publishRecallUsage(tx, 'classroom_prep', turn,
        [{ id: method, rev: 1, epoch: '0' }], 'no citation'));
    } else if (mode !== 'late exposure') {
      await expose();
      await expose();
    }
    const before = { ...empty, exposed: 1, cited: mode === 'uncited' ? 0 : 1 };
    expect(await stats()).toEqual(mode === 'late exposure' ? empty : before);
    const paper = await workbook.save({
      requestId: 'paper-674', title: 'test',
      questions: [{ kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [concept] }],
    });
    const issuance = { id: factId(paper.id), rev: 1 };
    const itemId = paper.questions[0]!.id;
    await displayPaperItems(workbook, issuance.id, 1, [itemId]);
    if (mode === 'hint') await send('activity.recordHelpExposure', 'hint', {
      id: id('help'), data: {
        kind: 'displayed', mount: { activityId: paper.id, issuance, item: { itemId } },
        alsoAppliesTo: [], content: issuance, step: { kind: 'hint_l1', order: 1 },
      },
    });
    const result = await workbook.submit(paper.id, {
      requestId: 'submit-674', ...(mode !== 'incorrect' && { paperRev: 1 }),
      answers: { [itemId]: mode === 'incorrect' ? '3' : '2' },
    });
    if (mode === 'late exposure') await expose();
    expect(await stats()).toEqual(before);
    const attempt = result.attempts[0]!.id;
    await workbook.setTeaching(paper.id, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
    const independent = mode === 'correct' || mode === 'incorrect';
    expect(await stats()).toEqual(independent ? { ...before, [mode]: 1 } : before);
    expect(await rows()).toMatchObject([{ fact_id: method, event_source: turn, scene: 'classroom_prep' }]);
    expect(JSON.stringify(await rows())).not.toContain('private-');
    const ranking = await db.query(
      `SELECT utilization_hits,utilization_misses,cognitive_state
       FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2`,
      [studioLearner, method],
    );
    expect(ranking.rows).toEqual([{
      utilization_hits: before.cited, utilization_misses: 1 - before.cited, cognitive_state: 'active',
    }]);
    if (independent) {
      await workbook.setTeaching(paper.id, attempt, { paperRev: 2, attemptRev: 2, enabled: false });
      expect(await stats()).toEqual(empty);
    }
  });
}

studioPgTest('MAN-674 hold purges the signal and blocks replay', async db => {
  const { expose, send, stats, rows } = await fixture(db);
  await expose();
  await send('companion.setMemoryHold', 'hold', { target: method, held: true });
  await expose();
  expect(await stats()).toEqual(empty);
  expect(await rows()).toEqual([]);
});

studioPgTest('MAN-674 learner isolation, revocation and erasure', async db => {
  const { host, expose, stats, rows } = await fixture(db);
  await expose();
  const learner = learnerId(stableId('other-674'));
  await db.query('INSERT INTO learners(id) VALUES ($1)', [learner]);
  expect(await db.snapshot({ learner }, tx => readUtilizationSummary(tx, []))).toEqual(empty);
  expect((await stats())?.cited).toBe(1);
  await mutateFactAccess(db, concept, { purpose: ['storage'] });
  expect(await rows()).toEqual([]);
  await mutateFactAccess(db, concept, { purpose: ['storage', 'teaching'] });
  await expose();
  expect((await stats())?.cited).toBe(1);
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase')), root: method, expectedRev: 1,
  }, async () => ({ ids: [method], commandTypes: [], hasObject: false }), async () => {});
  expect(await stats()).toEqual(empty);
  expect(await rows()).toEqual([]);
});
