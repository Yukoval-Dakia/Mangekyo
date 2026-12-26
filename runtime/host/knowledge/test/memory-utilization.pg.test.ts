import { expect } from 'vitest';
import {
  ensureLearningRetrieval, factId, learnerId, readUtilizationSummary, type Db,
} from '@mangekyo/kernel/host-api';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import {
  conceptAsset, displayPaperItems, eraseStudioFact, holdSeed, lockedWrite, mutateFactAccess, seedFactRows, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createLearnerContextAssembler, studioJitCounter } from '../learner-context.ts';
import { listMemoryHolds } from '../memory-holds.ts';
import { publishRecallUsage } from '../memory-utilization.ts';

const id = (key: string) => factId(stableId('MAN-674', key));
const concept = id('concept'), turn = id('turn'), method = id('method');
const empty = { exposed: 0, cited: 0, correct: 0, incorrect: 0 };

const feedbackModes = ['correct', 'incorrect', 'hold', 'erase', 'hint', 'late exposure', 'uncited'] as const;

async function fixture(db: Db, assertion = false, governance = {}) {
  const modules = await loadStudioTestModules('activity', 'companion');
  const workbook = openWorkbook(db, modules[0]);
  const { send } = studioTestCommands(db, modules, 'MAN-674', 'storage', { hooks: createStudioCommandHooks() });
  const host = studioHost(db);
  const grant = ['storage', 'teaching'], text = 'private-method-marker';
  const playbook = {
    status: 'verified', strategyId: text, strategy_steps: [text], scope: { triggerConcepts: [concept] }, governance,
  };
  const observation = {
    kind: 'observation', text, scope: { kind: 'object', object: concept }, evidence_refs: [{ id: turn, rev: 1 }],
  };
  await lockedWrite(db, (tx, tick) => seedFactRows(tx, tick, [
    [concept, 'content.asset', conceptAsset('Add', { basis: [] }), grant],
    [turn, 'activity.studyTurn', { answer: 'private-turn-marker' }, grant],
    assertion ? [method, 'companion.memoryAssertion', observation, grant]
      : [method, 'learner.playbook', playbook, grant],
    [id('private'), 'learner.playbook', playbook, ['storage']],
    [id('curiosity'), 'learner.playbook', playbook, [...grant, 'curiosity']],
  ]));
  const expose = () => host.lockedTx(tx => publishRecallUsage(tx, 'classroom_prep', turn,
    [method, id('private'), id('curiosity')].map(key => ({
      id: key, rev: 1, epoch: '0', quotation: { start: 0, end: text.length, text },
    })), text));
  const stats = () => host.snapshot(async tx => readUtilizationSummary(tx, [...await listMemoryHolds(tx)]));
  const rows = async () => (await db.query('SELECT * FROM memory_utilization WHERE learner_id=$1', [studioLearner])).rows;
  const expectEmpty = async () => expect([await stats(), await rows()]).toEqual([empty, []]);
  return { workbook, host, send, expose, stats, rows, expectEmpty };
}

async function practice(db: Db, key: string, mode: typeof feedbackModes[number]) {
  const context = await fixture(db, mode === 'correct');
  const { host, expose, stats, workbook, send } = context;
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
    requestId: 'paper-' + key, title: 'test',
    questions: [{ kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [concept] }],
  });
  const itemId = paper.questions[0]!.id;
  const issuance = { id: factId(paper.id), rev: 1 };
  await displayPaperItems(workbook, issuance.id, 1, [itemId]);
  if (mode === 'hint') await send('activity.recordHelpExposure', 'hint', { id: id('help'), data: {
    kind: 'displayed', mount: { activityId: paper.id, issuance, item: { itemId } },
    alsoAppliesTo: [], content: issuance, step: { kind: 'hint_l1', order: 1 },
  } });
  const result = await workbook.submit(paper.id, {
    requestId: 'submit-' + key, ...(mode !== 'incorrect' && { paperRev: 1 }),
    answers: { [itemId]: mode === 'incorrect' ? '3' : '2' },
  });
  const attempt = result.attempts[0]!.id;
  if (mode === 'late exposure') await expose();
  expect(await stats()).toEqual(before);
  await workbook.setTeaching(paper.id, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  return { ...context, before, paper, attempt };
}

for (const mode of feedbackModes) {
  studioPgTest(`MAN-674 real workbook feedback — ${mode}`, async db => {
    const { send, stats, rows, expectEmpty, before, paper, attempt } = await practice(db, '674', mode);
    const outcome = mode === 'hold' || mode === 'erase' ? 'correct' : mode;
    const independent = outcome === 'correct' || outcome === 'incorrect';
    const currentRows = await rows();
    const ranking = await db.query(
      'SELECT utilization_hits,utilization_misses,cognitive_state FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2',
      [studioLearner, method],
    );
    expect([await stats(), currentRows, JSON.stringify(currentRows).includes('private-'), ranking.rows]).toMatchObject([
      independent ? { ...before, [outcome]: 1 } : before,
      [{ fact_id: method, event_source: turn, scene: 'classroom_prep' }], false,
      [{ utilization_hits: before.cited, utilization_misses: 1 - before.cited, cognitive_state: 'active' }],
    ]);
    if (independent) {
      await send('activity.setWorkbookResearchUse', 'allow',
        { paperId: paper.id, attemptId: attempt, revision: 2, allowed: true });
      expect([await stats(), await rows()]).toEqual([{ ...before, [outcome]: 1 }, currentRows]);
      // Leave the paper open so a simultaneous withdrawal cannot mask stale credit.
      if (mode === 'erase') await eraseStudioFact(db, factId(attempt), id('erase'), { expectedRev: 3 });
      else if (mode === 'hold') await send('companion.setMemoryHold', 'hold', { target: attempt, held: true });
      else await send('activity.setWorkspaceTeaching', 'revoke', { id: attempt, expectedRev: 3, enabled: false });
      await expectEmpty();
    }
  });
}

studioPgTest('MAN-674 paper pure purpose widening keeps practice credit until teaching is withdrawn', async db => {
  const { send, stats, rows, expectEmpty, before, paper } = await practice(db, '674-grant', 'correct');
  expect(await stats()).toEqual({ ...before, correct: 1 });
  const credited = await rows();
  await send('activity.setWorkspaceTeaching', 'paper-research',
    { id: paper.id, expectedRev: 2, enabled: true, use: 'background-research' });
  expect([await stats(), await rows()]).toEqual([{ ...before, correct: 1 }, credited]);
  await send('activity.setWorkspaceTeaching', 'paper-revoke-teaching',
    { id: paper.id, expectedRev: 3, enabled: false, use: 'teaching' });
  await expectEmpty();
});

for (const action of ['hold', 'revoke', 'erase', 'already revoked', 'already held'] as const) {
  studioPgTest(`MAN-674 legacy playbook trigger — ${action}`, async db => {
    const { host, send, stats, rows } = await fixture(db);
    const prior = action === 'hold' ? [] : ['coexp:2'];
    await db.query(`INSERT INTO memory_utilization
      (learner_id,fact_id,rev,event_id,scene,feedback,event_source,basis_ids)
      VALUES ($1,$2,1,$3,'companion_turn','used',$3,$4)`, [studioLearner, method, turn, prior]);
    expect([await stats(), await host.snapshot(tx => readUtilizationSummary(tx, [concept]))])
      .toEqual([{ ...empty, exposed: 1, cited: 1 }, empty]);
    if (action === 'hold') {
      await send('companion.setMemoryHold', 'hold', { target: concept, held: true });
    } else if (action === 'already revoked' || action === 'already held') {
      if (action === 'already revoked') await mutateFactAccess(db, concept, { purpose: ['storage'] });
      else await lockedWrite(db, (tx, tick) => seedFactRows(tx, tick, [holdSeed(id('old-hold'), concept)]));
      expect(await stats()).toEqual(empty);
      await ensureLearningRetrieval(db);
    } else {
      await ensureLearningRetrieval(db);
      await ensureLearningRetrieval(db);
      expect(await rows()).toMatchObject([{ basis_ids: [...prior, concept] }]);
      if (action === 'revoke') await mutateFactAccess(db, concept, { purpose: ['storage'] });
      else await eraseStudioFact(db, concept, id('erase'));
    }
    const remaining = action === 'already held' ? [{ fact_id: concept, feedback: 'hold' }] : [];
    expect([await stats(), await rows()]).toMatchObject([empty, remaining]);
  });
}

for (const learnerPin of [true, false]) {
  studioPgTest(`MAN-674 expired playbook with learnerPin=${learnerPin}`, async db => {
    const { expose, stats } = await fixture(db, false, { ttlUntil: '2020-01-01T00:00:00Z', learnerPin });
    await expose();
    expect(await stats()).toEqual(learnerPin ? { ...empty, exposed: 1, cited: 1 } : empty);
  });
}

for (const length of [28, 29]) {
  studioPgTest(`MAN-674 JIT only credits a complete directive — length ${length}`, async db => {
    const { sendAs } = studioTestCommands(db, await loadStudioTestModules('activity', 'companion'), 'jit-674', 'teaching');
    const text = 'x'.repeat(length), target = id('claim');
    await saveTurnDirective(sendAs, target, text);
    const settings = { activeProviderId: 'p', model: 'm', protocol: 'openai' as const, baseUrl: 'https://example.test/v1' };
    const submission = studyTurn({ ...settings, sessionId: turn, caseId: 'companion', parentId: null, answer: '1+1' });
    await sendAs('activity.submitTurn', 'next', { id: turn, data: submission });
    const jit = await studioHost(db).snapshot(tx => createLearnerContextAssembler(tx).firstTurn({
      turn, submission, settings, counter: studioJitCounter([], settings)!, maySend: () => true,
    }));
    expect([jit?.context.slots.rules?.rule, jit?.basis.some(w => w.id === target), jit?.sentPreferences])
      .toMatchObject([
      { ref: target, rev: 1, text: text.slice(0, 28) }, true, length === 28 ? [{ id: target, text }] : [],
    ]);
  });
}

studioPgTest('MAN-674 hold purges the signal and blocks replay', async db => {
  const { expose, send, expectEmpty } = await fixture(db);
  await expose();
  await send('companion.setMemoryHold', 'hold', { target: method, held: true });
  await expose();
  await expectEmpty();
});

studioPgTest('MAN-674 learner isolation, revocation and erasure', async db => {
  const { expose, stats, rows, expectEmpty } = await fixture(db);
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
  await eraseStudioFact(db, method, id('erase'));
  await expectEmpty();
});
