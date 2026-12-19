import { expect } from 'vitest';
import {
  commandId,
  derivationId,
  eraseOriginal,
  factId,
  learnerId,
  listLiveFactRows,
  readFactOrigin,
  readSlotDerivations,
  storeSettledValue,
  undoCommand,
  type Db,
  type FactId,
  type Json,
  type Revision,
} from '@mangekyo/kernel/host-api';
import { buildSubQuestionAsset, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeEvidenceType, knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { modelCompetitionDeriver, modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { misconceptionPatternId, misconceptionPatternType } from '@mangekyo/module-learner/views/misconception-pattern';
import { misconceptionStateDeriver, misconceptionStateType } from '@mangekyo/module-learner/views/misconception-state';
import { workbookAppealGradeId } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import {
  mutateFactAccess, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { syncMisconceptionStates } from '../../core/misconception-state.ts';
import { readMisconceptionCheckpoint } from '../../core/misconception-checkpoint.ts';
import { readCurrentLearningObject, verifyTurnUses } from '../current-learning-object.ts';
import { readMisconceptionPitfallContext, readMisconceptions } from '../misconceptions.ts';
import { decideMisconceptionPatternProposal, submitMisconceptionPatternCommand } from '../misconception-patterns.ts';
import { openRelationReview } from '../organizer-relations.ts';

const id = (key: string) => factId(stableId('MAN-644', key));
type PointerData = { origin: string; source: { id: FactId } };

const propose = (db: Db, type: string, requestId: string, payload: object, purpose = 'storage') =>
  submitMisconceptionPatternCommand(db, {
    type: type as never,
    requestId,
    payload: payload as never,
    purpose: purpose as never,
  });

async function fixture(db: Db) {
  const [activity, companion, learner, content] = await loadStudioTestModules(
    'activity', 'companion', 'learner', 'content',
  );
  const { sendAs } = studioTestCommands(db, [content], key => stableId('MAN-644-edge', key), 'teaching');
  const workbook = openWorkbook(db, activity);
  const host = studioHost(db);
  const concept = id('concept');
  const run = host.boundHandler([activity, companion, learner], createStudioCommandHooks(), undefined, {
    verifyTurnUses,
  });
  const conceptAsset = parseAsset({
    kind: 'concept', title: '一元一次方程', aliases: [], blocks: [], basis: [],
  });
  if (conceptAsset.kind !== 'concept') throw new Error('concept asset expected');
  expect(conceptAsset.merged_into).toBeNull();
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(
    tx, tick, concept, 'content.asset', conceptAsset, ['storage', 'teaching'],
  )));
  const factSticky = async (factIdValue: FactId) => (await db.query<{ sticky: boolean }>(
    'SELECT sticky FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, factIdValue],
  )).rows[0]?.sticky;
  const revisionAuthor = (factIdValue: FactId, rev: number) => host.snapshot(async tx =>
    (await readFactOrigin(tx, factIdValue, rev as never))?.author);
  const seed = (factIdValue: FactId, factType: string, data: Json, purpose: string[] = ['storage', 'teaching']) =>
    host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, factIdValue, factType, data, purpose)));
  const paper = await workbook.save({
    requestId: 'paper-644',
    title: '练习',
    questions: [{
      kind: 'exact', prompt: '2+2=', answers: ['4'], selfCheck: false, conceptIds: [concept],
    }],
  });
  const item = paper.questions[0]!.id;
  const submit = async (key: string) => factId(
    (await workbook.submit(paper.id, { requestId: key, answers: { [item]: '3' } })).attempts[0]!.id,
  );
  const pointers = () => host.snapshot(tx => listLiveFactRows(tx, { types: [misconceptionType] }));
  const patterns = () => host.snapshot(tx => listLiveFactRows(tx, { types: [misconceptionPatternType] }));
  const patternRow = async (patternId: FactId) => (await patterns()).find(row => row.id === patternId);
  const findPattern = async (key: string) => (await patterns()).find(row =>
    (row.data as { patternKey?: string }).patternKey === key);
  const states = (keys: string[]) => host.snapshot(tx => readSlotDerivations(tx, {
    slotTypes: [misconceptionStateType],
    slotKeys: keys,
    derivers: [misconceptionStateDeriver],
    lifecycles: ['effective'],
    currentOnly: true,
    onlyLive: true,
  }));
  const read = (includeResolved = false) => host.snapshot(async tx =>
    (await readMisconceptions(tx, () => true, undefined, { purpose: 'teaching', includeResolved })).items);
  const pitfallContext = () => host.snapshot(tx =>
    readMisconceptionPitfallContext(tx, () => true, { purpose: 'teaching' }));
  const teach = (attemptId: string, paperRev: number, attemptRev: number, enabled: boolean) =>
    workbook.setTeaching(paper.id, attemptId, { paperRev, attemptRev, enabled });
  const teachCurrent = async (attemptId: string, enabled: boolean) => {
    const [paperFact, attemptFact] = await host.snapshot(tx => Promise.all([
      host.read(tx, 'storage').fact(factId(paper.id), { mode: 'following' }),
      host.read(tx, 'storage').fact(factId(attemptId), { mode: 'following' }),
    ]));
    await workbook.setTeaching(paper.id, attemptId, {
      paperRev: paperFact.ref.rev, attemptRev: attemptFact.ref.rev, enabled,
    });
  };
  const hold = (target: string, held: boolean) => run({
    requestId: `hold-644-${target}-${held}`,
    type: 'companion.setMemoryHold',
    purpose: 'storage',
    input: { target, held },
  });
  const append = (sourceId: string, rev: number, accessEpoch: string, requestId: string, turnUses?: string[]) => run({
    requestId,
    type: 'learner.appendMisconception',
    purpose: 'storage',
    input: { id: sourceId, rev, accessEpoch, ...(turnUses === undefined ? {} : { turnUses }) },
  });
  const correct = (attemptId: string, attemptRev: number, answer: string) => workbook.correct(paper.id, attemptId, {
    attemptRev, itemId: item, answer, purpose: 'teaching',
  }, '0');
  const rebut = (attemptId: string, requestId = 'rebut') => run({
    requestId,
    type: 'learner.declareCognitiveRebuttal',
    purpose: 'storage',
    input: {
      id: id(requestId === 'rebut' ? 'rebuttal' : requestId),
      teach: true,
      data: {
        kind: 'execution_slip', conceptId: concept, targetSubmissionId: attemptId,
        declaredAt: new Date().toISOString(),
      },
    },
  });
  const customPattern = (
    attemptId: string, rev: number, accessEpoch: string,
    purpose: 'storage' | 'teaching' = 'storage', key = 'tag:careless',
  ) => ({
    id: misconceptionPatternId(concept, key),
    conceptId: concept,
    patternKey: key,
    sourceRefs: [{
      id: attemptId, rev, accessEpoch, origin: 'activity.workbookAttempt', itemId: item,
    }],
    purpose,
  });
  const define = (suffix: string, payload: object, purpose?: 'storage' | 'teaching') =>
    propose(db, 'learner.defineMisconceptionPattern', 'define-644-' + suffix, payload, purpose);
  const merge = (requestId: string, patternId: FactId, expectedRev: number, into: FactId, targetRev: number) =>
    propose(db, 'learner.mergeMisconceptionPattern', requestId, {
      id: patternId, expectedRev, into, targetRev,
    });
  const withdraw = (requestId: string, patternId: FactId, expectedRev: number) =>
    propose(db, 'learner.withdrawMisconceptionPattern', requestId, { id: patternId, expectedRev });
  const decide = (proposalId: string, selection: 'accept' | 'reject' = 'accept') =>
    decideMisconceptionPatternProposal(db, proposalId, selection);
  const mergeDirect = (patternId: FactId, into: FactId, expectedRev: number, targetRev = 1) =>
    submitMisconceptionPatternCommand(db, {
      type: 'learner.mergeMisconceptionPattern',
      requestId: `direct-${patternId}-${into}-${expectedRev}-${targetRev}`,
      actor: 'learner',
      payload: { id: patternId, expectedRev, into, targetRev } as never,
    });
  const directDefine = (key: string, payload: object) => run({
    requestId: key, type: 'learner.defineMisconceptionPattern', purpose: 'teaching', input: payload as Json,
  });
  const seedCrossPattern = (patternId: FactId, sourceRefs: readonly object[]) =>
    seed(patternId, misconceptionPatternType, {
      conceptId: id('other-concept'), patternKey: 'tag:other', sourceRefs: sourceRefs as Json,
      mergedIntoId: null, withdrawn: false,
    });
  const seedOtherLearner = async () => {
    const other = learnerId(stableId('MAN-644-other-learner'));
    await db.query('INSERT INTO learners(id) VALUES ($1)', [other]);
    const otherConcept = id('other-learner-concept');
    const otherPattern = factId(stableId('misconception', otherConcept, 'tag:other'));
    await db.tx({ learner: other }, async tx => {
      await tx.withLearnerWrite(tick => seedStudioFact(
        tx, tick, otherConcept, 'content.asset',
        parseAsset({ kind: 'concept', title: '其他学习者概念', aliases: [], blocks: [], basis: [] }),
        ['storage', 'teaching'],
      ));
      await tx.withLearnerWrite(tick => seedStudioFact(tx, tick, otherPattern, misconceptionPatternType, {
        conceptId: otherConcept,
        patternKey: 'tag:other',
        sourceRefs: [{
          id: id('foreign-source'), rev: 1, accessEpoch: '0',
          origin: 'activity.workbookAttempt', itemId: item,
        }],
        mergedIntoId: null, withdrawn: false,
      }, ['storage', 'teaching']));
    });
    return { otherConcept, otherPattern };
  };
  const publish = async (attempt: string, state: 'resolved' | 'relapsed') => {
    const fact = await host.snapshot(tx => host.read(tx, 'storage').fact(factId(attempt), { mode: 'following' }));
    const inputs = [{
      kind: 'fact' as const,
      id: fact.ref.id,
      rev: fact.ref.rev,
      accessEpoch: fact.accessEpoch,
      mode: 'following' as const,
    }];
    const output = {
      state: 'observed',
      camouflage_zone: false,
      low_load_passes: 1,
      high_load_passes: state === 'resolved' ? 1 : 0,
      relapse_state: state === 'resolved' ? 'inhibited_under_load' : 'suppressed_low_load',
      ...(state === 'relapsed' ? { reason: 'relapsed_under_load' } : {}),
      evidence_refs: [{ id: factId(attempt), rev: fact.ref.rev }],
      competing_models: [{
        model_id: 'unclassified',
        label: '未归类错因',
        sprt_state: state === 'resolved' ? 'unsupported' : 'dominant',
        log_likelihood_ratio: state === 'resolved' ? -2.2 : 2.2,
        evidence_count: 1,
      }],
    };
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const prev = (await readSlotDerivations(tx, {
        slotTypes: [modelCompetitionType],
        slotKeys: [concept],
        derivers: [modelCompetitionDeriver],
        lifecycles: ['effective'],
        currentOnly: true,
        onlyLive: true,
        limit: 1,
      }))[0];
      await storeSettledValue(tx, tick, {
        kind: 'publish',
        previous: prev ? derivationId(prev.id) : null,
        slotType: modelCompetitionType,
        key: concept,
        id: derivationId(stableId('competition', concept, state)),
        deriver: modelCompetitionDeriver,
        scope: { conceptId: concept },
        value: { kind: 'value', value: output } as never,
        manifest: { version: 1, learner: studioLearner, purpose: 'storage', gatherTick: tick, inputs },
      }, { onSlotChanged: async () => {} });
      await syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [concept] });
    }));
  };
  const seedChecks = async (stages: readonly ('modeling' | 'execution')[]) => {
    const checkIds = stages.map((_, index) => id(`check-${index}-${stages.join('-')}`));
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const [index, checkId] of checkIds.entries()) {
        await seedStudioFact(tx, tick, checkId, 'activity.interactiveCheck', {
          checkId, conceptIds: [concept], intent: 'diagnose', promptSummary: `prompt-${index}`,
          response: { answers: [] }, outcome: 'incorrect', errorStage: stages[index],
          occurredAt: new Date().toISOString(),
        }, ['storage', 'teaching']);
      }
    }));
    return checkIds;
  };
  const seedPitfallBasis = async (patternId: FactId) => {
    const pageId = id('page');
    const questionId = id('question');
    const proofId = id('proof');
    const pageUse = { id: pageId, rev: 1 as const, accessEpoch: '0' as const };
    const patternUse = { id: patternId, rev: 1 as const, accessEpoch: '0' as const };
    const questionUse = { id: questionId, rev: 1 as const, accessEpoch: '0' as const };
    const claim = {
      kind: 'addresses_pitfall' as const,
      from: { kind: 'chapter' as const, sourceUse: pageUse, blockId: 'b1' },
      to: { kind: 'misconception' as const, sourceUse: patternUse },
      sourceUses: [pageUse, patternUse],
      scope: 'block',
    };
    await sendAs('content.saveQuestion', 'save-question', {
      id: questionId, purpose: 'teaching', asset: simpleQuestionAsset('变式题', '2+2=?'),
    }, 'learner', 'teaching');
    await seed(pageId, 'content.textbookPage', {
      title: '教材',
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '原文' } }],
    });
    await seed(proofId, knowledgeEdgeEvidenceType, { method: 'trusted_source', edge: claim });
    return { claim, questionUse, patternUse, proofId };
  };
  const createEdge = (key: string, edge: object, actor: 'learner' | 'companion' = 'learner') =>
    sendAs('content.createKnowledgeEdge', key, {
      id: id(key), purpose: 'teaching', edge,
    }, actor, 'teaching');
  const verifyPitfallEdge = (key: string, edgeId: FactId, claim: object, proofId: FactId) =>
    sendAs('content.createVerifiedKnowledgeEdge', key, {
      id: edgeId, purpose: 'teaching', edge: claim,
      verification: { id: proofId, rev: 1, accessEpoch: '0' },
    }, 'companion', 'teaching');
  const submitSame = async (requestId: string) => {
    const [first, concurrent] = await Promise.all([
      workbook.submit(paper.id, { requestId, answers: { [item]: '3' } }),
      workbook.submit(paper.id, { requestId, answers: { [item]: '3' } }),
    ]);
    const replayed = await workbook.submit(paper.id, { requestId, answers: { [item]: '3' } });
    return [first, concurrent, replayed] as const;
  };
  const wholePaperTurn = async (attemptId: string, attemptRev: number, requestId: string) => {
    const selection = { kind: 'attempt' as const, id: attemptId, rev: attemptRev };
    const current = await host.snapshot(tx => readCurrentLearningObject(tx, selection, () => true));
    return run({
      requestId,
      type: 'activity.submitTurn',
      purpose: 'teaching',
      input: {
        id: id(requestId),
        data: {
          caseId: 'companion', sessionId: id(requestId), parentId: null, answer: '第 1 题',
          currentObject: { ...selection, basisDigest: current!.basisDigest },
          model: 'test', baseUrl: 'http://127.0.0.1:9/v1',
        },
      },
    });
  };
  const markHelpLevel = (attemptId: FactId, level = 'hinted', rev = 1) => db.query(
    'UPDATE fact_revs SET data=jsonb_set(data,\'{feedback,0,helpLevel}\',$3::jsonb) '
      + 'WHERE learner_id=$1 AND fact_id=$2 AND rev=$4',
    [studioLearner, attemptId, JSON.stringify(level), rev],
  );
  const seedAppeal = async (
    attemptId: FactId, attemptRev: number, accessEpoch: string,
    verdict: 'correct' | 'partial' | 'incorrect', sync = true,
  ) => {
    const gradeId = workbookAppealGradeId(
      { paperId: paper.id as FactId, attemptId, itemId: item }, attemptRev as never,
    );
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, gradeId, 'learner.workbookAppealGrade', {
        paperId: paper.id, attemptId, itemId: item, attemptRev, verdict,
        resolvedAt: new Date().toISOString(),
        basis: {
          version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
          inputs: [{ kind: 'fact', id: attemptId, rev: attemptRev, accessEpoch, mode: 'pinned' }],
        },
      }, ['storage', 'teaching']);
      if (sync) await syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [concept] });
    }));
  };
  const eraseAttempt = (actor: 'learner' | 'companion', confirmed: boolean, root: FactId,
    expectedRev: number, requestId: string) => eraseOriginal(
    db, host.scope,
    { actor, confirmed, requestId: commandId(id(requestId)), root, expectedRev },
    async () => ({ ids: [root], commandTypes: [], hasObject: false }), async () => {},
  );
  const undo = (command: string, requestId: string) => undoCommand(db, {
    learner: host.learner, hooks: { async onFactsChanged() {} }, actor: 'learner',
    commandId: command as never, requestId,
  });
  return {
    host, run, workbook, paper, item, concept, seed,
    factSticky, revisionAuthor, submit, pointers, patterns, patternRow, findPattern,
    states, read, pitfallContext, teach, teachCurrent, hold, append, correct, rebut, customPattern, define, merge,
    withdraw, decide, mergeDirect, directDefine, seedCrossPattern, seedOtherLearner, seedChecks, publish,
    seedPitfallBasis, createEdge, verifyPitfallEdge, submitSame, wholePaperTurn, markHelpLevel,
    seedAppeal, eraseAttempt, undo, sendAs, content,
  };
}

studioPgTest('MAN-641 concept checkpoint matches the ledger across grant and evidence changes', async db => {
  const f = await fixture(db);
  const attempt = await f.submit('attempt-641');
  const scope = [f.concept];
  const compare = (allowed = true) => f.host.snapshot(async tx => {
    const recipient = (fact: { ref: { id: string } }) => allowed || fact.ref.id !== attempt;
    for (const purpose of ['teaching', 'background-research'] as const) {
      const ledger = await readMisconceptions(tx, recipient, undefined, { purpose });
      const scoped = await readMisconceptions(tx, recipient, scope, { purpose });
      expect(scoped).toEqual(ledger);
      if (!allowed || purpose === 'background-research') expect(scoped.items).toEqual([]);
    }
    return readMisconceptionCheckpoint(tx, scope);
  });
  await f.teachCurrent(attempt, true);
  const initial = await compare();
  expect(initial?.states).toHaveLength(1);
  expect(initial?.live.map(r => r.id).sort()).toEqual([
    (await f.patterns())[0]!.id, (await f.pointers())[0]!.id,
  ].sort());
  await compare(false);
  await f.correct(attempt, 2, '4');
  const updated = await compare();
  expect(updated?.states).toHaveLength(1);
  expect(updated!.states[0]!.id).not.toBe(initial!.states[0]!.id);
  await f.hold(attempt, true);
  await compare();
  expect(await f.read()).toEqual([]);
  await f.hold(attempt, false);
  await f.teachCurrent(attempt, false);
  await compare();
  expect(await f.read()).toEqual([]);
  await f.teachCurrent(attempt, true);
  await compare();
  await f.eraseAttempt('learner', true, attempt, 4, 'erase-641');
  expect(await compare()).toBeUndefined();
  expect(await f.read()).toEqual([]);
}, { timeout: 60_000 });

studioPgTest('MAN-641 missing or shadow coverage cannot authorize a scoped result', async db => {
  const f = await fixture(db);
  await f.teachCurrent(await f.submit('coverage-641'), true);
  const compare = () => f.host.snapshot(async tx => {
    const scoped = await readMisconceptions(tx, () => true, [f.concept]);
    expect(scoped).toEqual(await readMisconceptions(tx, () => true));
    expect(scoped.items).toHaveLength(1);
    return readMisconceptionCheckpoint(tx, [f.concept]);
  });
  const head = (await compare())!.states[0]!;
  const target = [studioLearner, head.id];
  for (const change of ["coverage='shadow'", 'validated_auth_tick=0', 'generation=generation+1']) {
    await db.query(`UPDATE projection_head SET ${change} WHERE learner_id=$1 AND derivation_id=$2`, target);
    expect(await compare()).toBeUndefined();
    await db.query(`UPDATE projection_head h SET coverage='complete',validated_auth_tick=l.auth_changed_tick,
      generation=0 FROM learners l WHERE h.learner_id=l.id AND l.id=$1 AND h.derivation_id=$2`, target);
    expect(await compare()).toBeDefined();
  }
  await db.query(`DELETE FROM dependency WHERE learner_id=$1 AND output_key=$2 AND role='access'`, target);
  expect(await compare()).toBeUndefined();
}, { timeout: 60_000 });

studioPgTest('MAN-641 isolate a lost range, republish and discard overturned evidence', async db => {
  const f = await fixture(db);
  const attempt = await f.submit('range-641');
  await f.teachCurrent(attempt, true);
  const scoped = () => f.host.snapshot(async tx => {
    const scope = [f.concept];
    const actual = await readMisconceptions(tx, () => true, scope);
    expect(actual).toEqual(await readMisconceptions(tx, () => true));
    return readMisconceptionCheckpoint(tx, scope);
  });
  const original = (await scoped())!;
  const state = original.states[0]!;
  expect((await f.read())[0]?.value.support).toEqual([expect.objectContaining({ id: attempt })]);
  await f.seed(id('other-concept'), misconceptionPatternType, {
    conceptId: id('unrelated'), patternKey: 'other', sourceRefs: [], mergedIntoId: null, withdrawn: false,
  });
  expect((await scoped())?.live).toEqual(original.live);
  await db.query('DELETE FROM scope_member WHERE learner_id=$1 AND current_id=$2', [studioLearner, state.id]);
  expect(await scoped()).toBeUndefined();
  await f.host.lockedTx(tx => tx.withLearnerWrite(tick =>
    syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [f.concept] })));
  expect((await scoped())?.states).toHaveLength(1);
  await f.seedAppeal(attempt, 2, '1', 'correct', false);
  expect(await scoped()).toBeUndefined();
  expect((await f.read()).flatMap(item => item.value.support ?? []).some(ref => ref.id === attempt)).toBe(false);
  await f.host.lockedTx(tx => tx.withLearnerWrite(tick =>
    syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [f.concept] })));
  expect((await scoped())?.states[0]?.id).not.toBe(state.id);
  await f.seed(id('hold-641'), 'companion.memoryHold', { held: true, target: attempt }, ['storage']);
  expect(await scoped()).toBeUndefined();
  expect(await f.read()).toEqual([]);
}, { timeout: 60_000 });

studioPgTest('MAN-641 scoped legacy evidence respects cross-scope corrections and event gaps', async db => {
  const f = await fixture(db);
  const attempt = await f.submit('legacy-641');
  await f.teachCurrent(attempt, true);
  const legacy = id('legacy-641');
  const compare = () => f.host.snapshot(async tx => {
    const scope = [f.concept];
    const ledger = await readMisconceptions(tx, () => true);
    expect(await readMisconceptions(tx, () => true, scope)).toEqual(ledger);
    return { ledger, checkpoint: await readMisconceptionCheckpoint(tx, scope) };
  });
  await f.seed(legacy, 'companion.memoryAssertion', {
    kind: 'misconception', scope: { kind: 'object', object: f.concept }, text: 'legacy-641',
    evidence_refs: [{ id: attempt, rev: 2, accessEpoch: '1', direction: 'support', anchor: f.item }],
  });
  const initial = await compare();
  expect(initial.checkpoint).toBeDefined();
  expect(initial.ledger.items.some(item => item.fact.ref.id === legacy)).toBe(true);
  await f.seed(id('new-641'), 'companion.memoryAssertion', {
    version: 1, scope: { kind: 'object', object: id('other') }, supersedes: { id: legacy },
  }, ['storage']);
  const current = await compare();
  expect(current.checkpoint).toBeDefined();
  expect(current.ledger.items.some(item => item.fact.ref.id === legacy)).toBe(false);
  await db.query('DELETE FROM evidence_event WHERE learner_id=$1 AND source_id=$2', [studioLearner, attempt]);
  expect((await compare()).checkpoint).toBeUndefined();
}, { timeout: 60_000 });

studioPgTest('MAN-644 模式身份、授权收窄、生命周期、竞争状态与永久删除', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-a1');
  const [patternRow] = await f.patterns();
  const patternId = patternRow!.id as FactId;
  expect(await f.pointers()).toHaveLength(1);
  expect(patternRow).toMatchObject({
    currentRev: 1,
    data: { conceptId: f.concept, patternKey: 'unclassified', sourceRefs: [{ id: a1, rev: 1 }] },
  });
  expect((await f.states([patternId]))[0]?.value).toMatchObject({
    kind: 'value',
    value: {
      patternId, status: 'active', confirmed: true,
      support: [{ id: a1, rev: 1, accessEpoch: '0', itemId: f.item, direction: 'support' }],
    },
  });
  await f.append(a1, 1, '0', 'duplicate-644');
  expect(await f.pointers()).toHaveLength(1);
  expect(await f.patterns()).toHaveLength(1);
  await f.teach(a1, 1, 1, true);
  expect((await f.patterns())[0]).toMatchObject({ currentRev: 2, purpose: ['storage', 'teaching'] });
  const [granted] = await f.read();
  expect(granted?.value).toMatchObject({
    patternId, status: 'active', support: [{ id: a1, rev: 2, accessEpoch: '1' }],
  });
  expect(granted?.value.stateRef).toBeDefined();
  await f.teach(a1, 2, 2, false);
  expect(await f.read()).toEqual([]);
  expect(await f.pointers()).toHaveLength(1);
  expect((await f.patterns())[0]?.purpose).toEqual(['storage']);
  await f.teach(a1, 3, 3, true);
  const [regranted] = await f.read();
  expect(regranted?.value.support).toEqual([expect.objectContaining({ id: a1, rev: 4, accessEpoch: '3' })]);
  expect(regranted?.value.stateRef).toBeDefined();
  expect((await f.states([patternId]))[0]?.value).toMatchObject({
    value: { support: [{ id: a1, rev: 4, accessEpoch: '3' }] },
  });
  expect(await f.pointers()).toHaveLength(1);
  await f.correct(a1, 4, '4');
  const correctionSource = (await f.pointers())
    .map(row => row.data as PointerData)
    .find(row => row.origin === 'activity.workbookCorrection')!.source.id;
  const heldCustomId = misconceptionPatternId(f.concept, 'tag:correction');
  const heldCustom = await f.define('correction-parent', {
    id: heldCustomId, conceptId: f.concept, patternKey: 'tag:correction',
    sourceRefs: [{
      id: correctionSource, rev: 1, accessEpoch: '0',
      origin: 'activity.workbookCorrection', itemId: f.item,
    }],
    purpose: 'storage',
  });
  expect((await f.decide(heldCustom.proposals[0]!)).wrote).toHaveLength(1);
  expect(await f.states([heldCustomId])).not.toEqual([]);
  await f.hold(a1, true);
  expect(await f.states([heldCustomId])).toEqual([]);
  await f.hold(a1, false);
  expect(await f.states([heldCustomId])).not.toEqual([]);
  await f.rebut(a1);
  const contradicted = (await f.read())[0]!;
  expect(contradicted.value.support).toHaveLength(1);
  expect(contradicted.value.contradiction).toEqual(expect.arrayContaining([
    expect.objectContaining({ origin: 'activity.workbookCorrection', direction: 'contradict' }),
    expect.objectContaining({ id: id('rebuttal'), origin: 'learner.cognitiveRebuttal' }),
  ]));
  await f.publish(a1, 'resolved');
  expect((await f.states([patternId]))[0]?.value).toMatchObject({
    value: { status: 'resolved', competition: { loadStatus: 'inhibited_under_load' } },
  });
  expect(await f.read()).toEqual([]);
  expect((await f.read(true))[0]?.value.state).toMatchObject({ status: 'resolved' });
  expect((await f.read(true))[0]?.value.stateRef).toBeDefined();
  await f.publish(a1, 'relapsed');
  expect((await f.read())[0]?.value.state).toMatchObject({
    status: 'relapsed', competition: { loadStatus: 'relapsed_under_load' },
  });
  expect((await f.read())[0]?.value.stateRef).toBeDefined();
  const erase = (actor: 'learner' | 'companion', confirmed: boolean) =>
    f.eraseAttempt(actor, confirmed, a1, 4, 'erase-644');
  await expect(erase('companion', true)).rejects.toMatchObject({ status: 403 });
  await expect(erase('learner', false)).rejects.toMatchObject({ status: 403 });
  expect((await erase('learner', true)).stages.accessBlocked).toBe(true);
  expect(await f.read()).toEqual([]);
  expect(await f.states([patternId])).toEqual([]);
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 语义合并、撤回、暂缓、提议分支与拒绝路径', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-b1');
  await f.teach(a1, 1, 1, true);
  const baseId = (await f.patterns())[0]!.id as FactId;
  const customId = misconceptionPatternId(f.concept, 'tag:careless');
  const payload = f.customPattern(a1, 2, '1');
  const rejected = await f.define('reject', payload);
  expect(rejected.state).toBe('proposed');
  expect((await f.decide(rejected.proposals[0]!, 'reject')).state).toBe('rejected');
  expect(await f.patterns()).toHaveLength(1);
  const { id: _omittedId, ...payloadWithoutId } = payload;
  const defined = await f.define('accept', payloadWithoutId);
  expect(await f.define('accept', payloadWithoutId)).toEqual(defined);
  expect((await f.decide(defined.proposals[0]!)).wrote).toHaveLength(1);
  expect(await f.patterns()).toHaveLength(2);
  const withdrawableId = misconceptionPatternId(f.concept, 'tag:withdrawable');
  const withdrawable = await f.define('withdrawable', f.customPattern(a1, 2, '1', 'teaching', 'tag:withdrawable'));
  expect((await f.decide(withdrawable.proposals[0]!)).wrote).toHaveLength(1);
  await f.hold(a1, true);
  const withdrawRev = (await f.patternRow(withdrawableId))!.currentRev;
  const withdrawProposal = await propose(db, 'learner.withdrawMisconceptionPattern', 'withdraw-held-644', {
    id: withdrawableId, expectedRev: withdrawRev,
  });
  expect((await f.decide(withdrawProposal.proposals[0]!)).state).toBe('done');
  expect((await f.patternRow(withdrawableId))?.data).toMatchObject({ withdrawn: true });
  await expect(f.directDefine('direct-held-644', f.customPattern(a1, 2, '1', 'teaching', 'tag:held')))
    .rejects.toThrow();
  const crossId = id('cross-pattern');
  await f.seedCrossPattern(crossId, payload.sourceRefs);
  await expect(f.mergeDirect(customId, crossId, 1)).rejects.toThrow();
  await expect(f.mergeDirect(customId, customId, 1)).rejects.toThrow();
  const foreign = await f.seedOtherLearner();
  await expect(f.mergeDirect(customId, foreign.otherPattern, 1)).rejects.toThrow();
  await expect(f.directDefine('define-foreign-644', {
    ...f.customPattern(a1, 2, '1', 'teaching'),
    id: misconceptionPatternId(foreign.otherConcept, 'tag:foreign'),
    conceptId: foreign.otherConcept, patternKey: 'tag:foreign', purpose: 'teaching',
  })).rejects.toThrow();
  await f.hold(a1, false);
  const customRev = (await f.patternRow(customId))!.currentRev;
  const baseRev = (await f.patternRow(baseId))!.currentRev;
  const merge = await f.merge('merge-644', customId, customRev, baseId, baseRev);
  expect(merge.state).toBe('proposed');
  expect((await f.patternRow(customId))?.data).toMatchObject({ mergedIntoId: null });
  await f.decide(merge.proposals[0]!);
  expect((await f.patternRow(customId))?.data).toMatchObject({ mergedIntoId: baseId });
  expect(await f.states([customId])).toEqual([]);
  expect((await f.states([baseId]))[0]?.value).toMatchObject({
    value: { patternId: baseId, confirmed: true },
  });
  await expect(f.mergeDirect(
    baseId, customId, (await f.patternRow(baseId))!.currentRev, (await f.patternRow(customId))!.currentRev,
  )).rejects.toThrow();
  const openHold = id('open-hold-644');
  await f.seed(openHold, 'companion.memoryHold', { target: a1, held: true }, ['storage']);
  expect(await f.read()).toEqual([]);
  await expect(f.directDefine('direct-open-hold-644', f.customPattern(a1, 2, '1', 'teaching', 'tag:open')))
    .rejects.toThrow();
  await mutateFactAccess(db, openHold, { retract: true });
  expect(await f.read()).toHaveLength(1);
  await f.hold(baseId, true);
  expect(await f.read()).toEqual([]);
  expect(await f.states([baseId])).toEqual([]);
  await f.hold(baseId, false);
  const withdraw = await f.withdraw('withdraw-644', baseId, (await f.patternRow(baseId))!.currentRev);
  expect(withdraw.state).toBe('proposed');
  expect(await f.read()).toHaveLength(1);
  await f.decide(withdraw.proposals[0]!);
  expect((await f.patternRow(baseId))?.data).toMatchObject({ withdrawn: true });
  expect(await f.read()).toEqual([]);
  expect(await f.states([baseId])).toEqual([]);
  await f.teach(a1, 2, 2, false);
  expect((await f.patternRow(baseId))?.data).toMatchObject({ withdrawn: true });
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 学习者合并/追加不崩溃且撤权收窄不回滚', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-c1');
  await f.teach(a1, 1, 1, true);
  const baseId = (await f.patterns())[0]!.id as FactId;
  const customId = misconceptionPatternId(f.concept, 'tag:custom');
  const custom = await f.define('custom', f.customPattern(a1, 2, '1', 'teaching', 'tag:custom'));
  expect((await f.decide(custom.proposals[0]!)).wrote).toHaveLength(1);
  expect((await f.patternRow(customId))?.purpose).toEqual(['storage', 'teaching']);
  const merge = await f.merge('merge-to-custom', baseId, 2, customId, 1);
  expect((await f.decide(merge.proposals[0]!)).state).toBe('done');
  expect((await f.patternRow(baseId))?.data).toMatchObject({ mergedIntoId: customId });
  const a2 = await f.submit('attempt-644-c2');
  expect(await f.pointers()).toHaveLength(2);
  expect((await f.patternRow(customId))?.data).toMatchObject({
    sourceRefs: [expect.objectContaining({ id: a1, rev: 2 })],
  });
  const [beforeTeach] = await f.states([customId]);
  expect(beforeTeach?.value).toMatchObject({
    value: { support: expect.arrayContaining([
      expect.objectContaining({ id: a1 }),
      expect.objectContaining({ id: a2 }),
    ]) },
  });
  await f.teach(a2, 2, 1, true);
  expect((await f.patternRow(customId))?.purpose).toEqual(['storage', 'teaching']);
  await f.correct(a2, 2, '4');
  await f.rebut(a2, 'rebut-2');
  const [aggregated] = await f.states([customId]);
  expect(aggregated?.value).toMatchObject({
    value: {
      support: expect.arrayContaining([
        expect.objectContaining({ id: a1 }),
        expect.objectContaining({ id: a2 }),
      ]),
      contradict: expect.arrayContaining([
        expect.objectContaining({ origin: 'activity.workbookCorrection' }),
        expect.objectContaining({ origin: 'learner.cognitiveRebuttal' }),
      ]),
    },
  });
  const manifest = aggregated?.manifest as { inputs?: { kind: string; id?: string }[] };
  const pointerInputs = manifest.inputs
    ?.filter(input => input.kind === 'fact').map(input => input.id) ?? [];
  const pointerIds = (await f.pointers()).map(row => row.id);
  expect(pointerInputs).toEqual(expect.arrayContaining(pointerIds));
  expect(await f.pointers()).toHaveLength(4);
  const aggregatedItem = (await f.read()).find(item => item.value.patternId === customId);
  expect(aggregatedItem?.value.evidenceRefs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: a1 }),
    expect.objectContaining({ id: a2 }),
  ]));
  expect(aggregatedItem?.value.contradiction).toEqual(expect.arrayContaining([
    expect.objectContaining({ origin: 'activity.workbookCorrection' }),
    expect.objectContaining({ origin: 'learner.cognitiveRebuttal' }),
  ]));
  await f.teachCurrent(a1, false);
  expect((await f.patternRow(customId))?.purpose).toEqual(['storage']);
  expect((await f.patternRow(baseId))?.data).toMatchObject({ mergedIntoId: customId });
  expect(await f.states([baseId])).toEqual([]);
});

studioPgTest('MAN-644 知识边端点、合并重定向、反查、暂缓与跨学习者零泄漏', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-d1');
  await f.teach(a1, 1, 1, true);
  const baseId = (await f.patterns())[0]!.id as FactId;
  const payload = f.customPattern(a1, 2, '1', 'teaching');
  const customId = payload.id;
  const define = await f.define('edge', payload, 'teaching');
  await f.decide(define.proposals[0]!);
  const basis = await f.seedPitfallBasis(customId);
  const foreign = await f.seedOtherLearner();
  const foreignUse = { id: foreign.otherPattern, rev: 1 as const, accessEpoch: '0' as const };
  await expect(f.createEdge('foreign-edge', {
    ...basis.claim,
    to: { kind: 'misconception', sourceUse: foreignUse },
    sourceUses: [basis.claim.from.sourceUse, foreignUse],
  })).rejects.toThrow();
  const [edgeId, edge2Id] = [id('edge-1'), id('edge-2')];
  const verified = await f.verifyPitfallEdge('verified-1', edgeId, basis.claim, basis.proofId);
  expect(verified.state).toBe('done');
  expect((await f.undo(verified.commandId, 'undo-644-edge')).wrote).toMatchObject([{ id: edgeId }]);
  expect((await f.verifyPitfallEdge('verified-2', edge2Id, basis.claim, basis.proofId)).state).toBe('done');
  await expect(f.createEdge('forged-edge', {
    ...basis.claim, to: { kind: 'misconception', sourceUse: basis.questionUse },
  })).rejects.toThrow();
  const merge = await f.merge('merge-edge', customId, 1, baseId, 2);
  await f.decide(merge.proposals[0]!);
  const context = await f.pitfallContext();
  expect(context.links).toMatchObject([{
    edgeId: edge2Id, patternId: baseId, from: { kind: 'chapter', blockId: 'b1' },
  }]);
  expect(context.items.find(item => item.patternId === baseId)).toMatchObject({
    conceptTitle: '一元一次方程', links: [{ edgeId: edge2Id }],
    sources: expect.arrayContaining([expect.objectContaining({
      attemptId: a1, answer: '3', result: 'incorrect', prompt: '2+2=',
    })]),
  });
  const baseUse = { id: baseId, rev: 2 as const, accessEpoch: '1' as const };
  const qClaim = {
    kind: 'addresses_pitfall' as const, from: { kind: 'question' as const, sourceUse: basis.questionUse },
    to: { kind: 'misconception' as const, sourceUse: baseUse },
    sourceUses: [basis.questionUse, baseUse], scope: 'variant',
  };
  await f.hold(baseId, true);
  await expect(f.createEdge('edge-learner-held', qClaim)).rejects.toThrow();
  const held = await f.createEdge('edge-q-held', qClaim, 'companion');
  expect(await openRelationReview(db, f.content).accept(held.proposals[0]!))
    .toMatchObject({ status: 'expired' });
  await f.hold(baseId, false);
  const pending = await f.createEdge('edge-q', qClaim, 'companion');
  expect(pending.state).toBe('proposed');
  expect(await openRelationReview(db, f.content).accept(pending.proposals[0]!))
    .toMatchObject({ status: 'saved', undo_token: expect.any(String) });
  await f.hold(a1, true);
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
  await f.hold(a1, false);
  const edgeRev = (await f.patternRow(baseId))!.currentRev;
  const withdraw = await f.withdraw('withdraw-edge', baseId, edgeRev);
  await f.decide(withdraw.proposals[0]!);
  expect(await f.read()).toEqual([]);
  expect(await f.pitfallContext()).toEqual({ items: [], links: [] });
});

studioPgTest('MAN-644 异源合并、幂等并发、整卷追问、受助作答与申诉改判', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-e1');
  await f.teach(a1, 1, 1, true);
  const baseId = (await f.patterns())[0]!.id as FactId;
  const [c1, c2] = (await f.seedChecks(['modeling', 'execution'])) as [FactId, FactId];
  await f.append(c1, 1, '0', 'append-check-1');
  await f.append(c2, 1, '0', 'append-check-2');
  const source = (await f.findPattern('stage:modeling'))!;
  const target = (await f.findPattern('stage:execution'))!;
  const merge = await f.merge('merge-dual', source.id as FactId, 1, target.id as FactId, 1);
  await f.decide(merge.proposals[0]!);
  const [merged] = await f.states([target.id]);
  expect(merged?.value).toMatchObject({
    value: {
      support: expect.arrayContaining([
        expect.objectContaining({ id: c1, origin: 'activity.interactiveCheck' }),
        expect.objectContaining({ id: c2, origin: 'activity.interactiveCheck' }),
      ]),
    },
  });
  expect((merged?.manifest as { inputs?: { id: string }[] }).inputs?.map(input => input.id))
    .toEqual(expect.arrayContaining([source.id, target.id]));
  await f.wholePaperTurn(a1, 2, 'turn-644');
  expect(await f.pointers()).toHaveLength(3);
  await f.seedAppeal(a1, 2, '1', 'correct');
  expect((await f.read()).flatMap(item => item.value.support ?? []).some(ref => ref.id === a1)).toBe(false);
  const appealed = (await f.states([baseId]))[0]?.value as { value?: { support?: { id: string }[] } } | undefined;
  expect((appealed?.value?.support ?? []).some(ref => ref.id === a1)).toBe(false);
  const context = await f.pitfallContext();
  expect(context.links).toEqual([]);
  expect(context.items.some(item => item.sources.some(source => source.id === a1))).toBe(false);
  const [same1, same2, replayed] = await f.submitSame('attempt-644-same');
  expect(same1.attempts[0]!.id).toBe(same2.attempts[0]!.id);
  expect(replayed.attempts[0]!.id).toBe(same1.attempts[0]!.id);
  expect(await f.pointers()).toHaveLength(4);
  const sameAttemptId = factId(same1.attempts[0]!.id);
  await f.markHelpLevel(sameAttemptId);
  await f.teach(sameAttemptId, 2, 1, true);
  const helpedEvidence = (await f.read()).flatMap(item => item.value.evidenceRefs)
    .find(ref => ref.id === sameAttemptId);
  expect(helpedEvidence).toMatchObject({ id: sameAttemptId, helpLevel: 'hinted', result: 'incorrect' });
});

studioPgTest('MAN-644 R3 伙伴草稿、originActor 与父作答/父回合联动', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-f1');
  const baseId = (await f.patterns())[0]!.id as FactId;
  const a2 = await f.submit('attempt-644-f2');
  const auto = (await f.patternRow(baseId))!;
  expect(auto.currentRev).toBe(2);
  expect(auto.data).toMatchObject({
    sourceRefs: expect.arrayContaining([
      expect.objectContaining({ id: a1 }),
      expect.objectContaining({ id: a2 }),
    ]),
  });
  expect(await f.factSticky(baseId)).toBe(false);
  expect(await f.revisionAuthor(baseId, 2)).toBe('companion');
  await f.teach(a1, 1, 1, true);
  await f.teach(a2, 2, 1, true);
  expect((await f.patternRow(baseId))?.purpose).toEqual(['storage', 'teaching']);
  await db.query('UPDATE facts SET sticky=true WHERE learner_id=$1 AND id=$2', [studioLearner, baseId]);
  const stickyRev = (await f.patternRow(baseId))!.currentRev;
  const checkId = id('companion-check');
  await f.run({
    requestId: 'companion-check-644',
    type: 'activity.recordInteractiveCheck',
    purpose: 'storage',
    actor: 'companion',
    input: {
      checkId,
      conceptIds: [f.concept],
      intent: 'diagnose',
      promptSummary: 'x',
      response: { answers: [] },
      outcome: 'incorrect',
      occurredAt: new Date().toISOString(),
    },
  });
  expect((await f.patternRow(baseId))?.currentRev).toBe(stickyRev);
  expect((await f.patternRow(baseId))?.purpose).toEqual(['storage', 'teaching']);
  expect(await f.factSticky(baseId)).toBe(true);
  const checkPointer = (await f.pointers()).find(row =>
    (row.data as { source?: { id?: string } }).source?.id === checkId);
  expect(checkPointer).toBeDefined();
  expect(await f.revisionAuthor(checkPointer!.id as FactId, 1)).toBe('companion');
  expect((await f.patternRow(baseId))?.data).toMatchObject({
    sourceRefs: expect.not.arrayContaining([expect.objectContaining({ id: checkId })]),
  });
  await f.correct(a2, 2, '4');
  const correctionId = (await f.pointers())
    .map(row => row.data as PointerData)
    .find(row => row.origin === 'activity.workbookCorrection')!.source.id;
  const correctionPatternId = misconceptionPatternId(f.concept, 'tag:correction-parent');
  const correctionDef = await f.define('correction-parent', {
    id: correctionPatternId,
    conceptId: f.concept,
    patternKey: 'tag:correction-parent',
    sourceRefs: [{
      id: correctionId, rev: 1, accessEpoch: '0',
      origin: 'activity.workbookCorrection', itemId: f.item,
    }],
    purpose: 'teaching',
  });
  expect((await f.decide(correctionDef.proposals[0]!)).wrote).toHaveLength(1);
  expect((await f.patternRow(correctionPatternId))?.purpose).toEqual(['storage', 'teaching']);
  await f.teachCurrent(a2, false);
  expect((await f.patternRow(correctionPatternId))?.purpose).toEqual(['storage']);
  expect((await f.patternRow(baseId))?.purpose).toEqual(['storage']);
  expect(await f.factSticky(baseId)).toBe(true);
  await expect(f.run({
    requestId: 'grant-copy-644',
    type: 'learner.appendMisconception',
    purpose: 'storage',
    actor: 'companion',
    input: { id: a1, rev: 2, accessEpoch: '1' },
  })).resolves.toMatchObject({ state: 'done' });
  expect((await f.patternRow(baseId))?.purpose).toEqual(['storage']);
  const turnId = id('parent-turn');
  const sessionId = id('parent-session');
  await f.seed(turnId, 'activity.studyTurn', {
    sessionId, caseId: 'companion', allowBackgroundUnderstanding: true, parentId: null,
    answer: '我在想', model: 'test', baseUrl: 'http://127.0.0.1:9/v1',
  }, ['storage', 'teaching']);
  const turnCheckId = id('turn-check');
  await f.seed(turnCheckId, 'activity.interactiveCheck', {
    checkId: turnCheckId, turnId, sessionId, conceptIds: [f.concept], intent: 'diagnose',
    promptSummary: 'x', response: { answers: [] }, outcome: 'incorrect', errorStage: 'execution',
    occurredAt: new Date().toISOString(),
  }, ['storage', 'teaching']);
  const turnMemId = id('turn-memory');
  await f.seed(turnMemId, 'companion.memoryAssertion', {
    kind: 'observation', scope: { kind: 'object', object: f.concept },
    belief: { turn: turnId, forgotten: false },
  }, ['storage', 'teaching']);
  const checkPatternId = misconceptionPatternId(f.concept, 'tag:turn-check');
  const memPatternId = misconceptionPatternId(f.concept, 'tag:turn-memory');
  const checkDef = await f.define('turn-check', {
    id: checkPatternId, conceptId: f.concept, patternKey: 'tag:turn-check',
    sourceRefs: [{
      id: turnCheckId, rev: 1, accessEpoch: '0',
      origin: 'activity.interactiveCheck', itemId: turnCheckId,
    }],
    purpose: 'teaching',
  }, 'teaching');
  expect((await f.decide(checkDef.proposals[0]!)).wrote).toHaveLength(1);
  const memDef = await f.define('turn-memory', {
    id: memPatternId, conceptId: f.concept, patternKey: 'tag:turn-memory',
    sourceRefs: [{
      id: turnMemId, rev: 1, accessEpoch: '0',
      origin: 'companion.memoryAssertion', itemId: turnMemId,
    }],
    purpose: 'teaching',
  }, 'teaching');
  expect((await f.decide(memDef.proposals[0]!)).wrote).toHaveLength(1);
  expect((await f.patternRow(checkPatternId))?.purpose).toEqual(['storage', 'teaching']);
  expect((await f.patternRow(memPatternId))?.purpose).toEqual(['storage', 'teaching']);
  await f.hold(turnId, true);
  expect((await f.patternRow(checkPatternId))?.purpose).toEqual(['storage']);
  expect((await f.patternRow(memPatternId))?.purpose).toEqual(['storage']);
  expect(await f.states([checkPatternId])).toEqual([]);
  expect(await f.states([memPatternId])).toEqual([]);
  await f.hold(turnId, false);
  expect((await f.patternRow(checkPatternId))?.purpose).toEqual(['storage', 'teaching']);
  expect((await f.patternRow(memPatternId))?.purpose).toEqual(['storage', 'teaching']);
  expect(await f.states([checkPatternId])).not.toEqual([]);
  expect(await f.states([memPatternId])).not.toEqual([]);
});

studioPgTest('MAN-644 R3 拍卷图谱不为暂缓错因模式授予教学边', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-g1');
  await f.teach(a1, 1, 1, true);
  const patternId = (await f.patterns())[0]!.id as FactId;
  await f.hold(patternId, true);
  const patternRev = (await f.patternRow(patternId))!;
  const patternUse = { id: patternId, rev: patternRev.currentRev, accessEpoch: patternRev.accessEpoch };
  const materialId = id('intake-material');
  const parentId = id('intake-parent');
  const childId = id('intake-child');
  const material = { title: '材料', text: '共用材料内容' };
  await f.seed(materialId, materialType, material);
  const materialRef = {
    learner: studioLearner, id: materialId, rev: 1,
  };
  const parentAsset = parseAsset({
    kind: 'question', title: '母题', promptBlockId: 'prompt',
    basis: [{ id: materialId, rev: 1, epoch: '0', type: materialType }],
    blocks: [
      { id: 'prompt', parentId: null, body: { kind: 'text', text: '共用材料内容' } },
      {
        id: 'ref', parentId: null,
        body: {
          kind: 'reference', role: 'citation',
          target: { type: materialType, fact: materialRef, anchor: { kind: 'whole' } },
        },
      },
    ],
  });
  const sub = buildSubQuestionAsset({
    learner: studioLearner,
    parent: { id: parentId, rev: 1 as Revision, accessEpoch: '0' },
    title: '子题', prompt: '请解答',
  });
  const childAsset = parseAsset({
    ...sub,
    basis: [...(sub.basis ?? []), { id: materialId, rev: 1, epoch: '0', type: materialType }],
  });
  await f.seed(parentId, 'content.asset', parentAsset);
  await f.seed(childId, 'content.asset', childAsset);
  const edgeId = id('intake-pitfall-edge');
  const claim = {
    kind: 'addresses_pitfall',
    from: { kind: 'question', sourceUse: { id: childId, rev: 1, accessEpoch: '0' } },
    to: { kind: 'misconception', sourceUse: patternUse },
    sourceUses: [
      { id: childId, rev: 1, accessEpoch: '0' },
      patternUse,
    ],
    scope: 'variant',
  };
  await f.seed(edgeId, knowledgeEdgeType, claim, ['storage']);
  const sync = (key: string) => f.sendAs('content.syncIntakeQuestionGraph', key, {
    id: childId, expectedRev: 1, edgeIds: [edgeId], step: 'teach_edges',
  }, 'learner', 'storage');
  expect((await sync('held-644')).state).toBe('done');
  const edgePurpose = async () => (await f.host.snapshot(tx =>
    listLiveFactRows(tx, { types: [knowledgeEdgeType], ids: [edgeId] })))[0]?.purpose;
  expect(await edgePurpose()).toEqual(['storage']);
  await f.hold(patternId, false);
  expect((await sync('unheld-644')).state).toBe('done');
  expect(await edgePurpose()).toEqual(expect.arrayContaining(['storage', 'teaching']));
});

studioPgTest('MAN-644 R4 来源暂缓或撤回时模式用途 fail-closed', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-r4-f1');
  const a2 = await f.submit('attempt-644-r4-f2');
  await f.teachCurrent(a1, true);
  const [ref1, ref2] = await f.host.snapshot(tx => Promise.all([
    f.host.read(tx, 'storage').fact(a1, { mode: 'following' }),
    f.host.read(tx, 'storage').fact(a2, { mode: 'following' }),
  ]));
  const patternId = misconceptionPatternId(f.concept, 'tag:fail-closed');
  const def = await f.define('fail-closed', {
    id: patternId, conceptId: f.concept, patternKey: 'tag:fail-closed',
    sourceRefs: [
      {
        id: a1, rev: ref1.ref.rev, accessEpoch: ref1.accessEpoch,
        origin: 'activity.workbookAttempt', itemId: f.item,
      },
      {
        id: a2, rev: ref2.ref.rev, accessEpoch: ref2.accessEpoch,
        origin: 'activity.workbookAttempt', itemId: f.item,
      },
    ],
    purpose: 'storage',
  });
  expect((await f.decide(def.proposals[0]!)).wrote).toHaveLength(1);
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage']);
  await f.hold(a2, true);
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage']);
  await f.hold(a2, false);
  await db.query(
    'UPDATE facts SET retracted_rev=current_rev WHERE learner_id=$1 AND id=$2',
    [studioLearner, a2],
  );
  const align = await f.run({
    requestId: 'align-r4-retracted-644',
    type: 'learner.alignMisconceptionPatternPurpose',
    purpose: 'storage',
    actor: 'learner',
    input: { id: patternId },
  });
  expect(align.state).toBe('done');
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage']);
});

studioPgTest('MAN-644 R4 解除模式本体暂缓后校准用途', async db => {
  const f = await fixture(db);
  const a1 = await f.submit('attempt-644-r4-t1');
  await f.teachCurrent(a1, true);
  const patternId = (await f.patterns())[0]!.id as FactId;
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage', 'teaching']);
  await f.hold(patternId, true);
  await f.teachCurrent(a1, false);
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage', 'teaching']);
  await f.hold(patternId, false);
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage']);
});

studioPgTest('MAN-644 R4 指针检索按概念与模式族隔离', async db => {
  const f = await fixture(db);
  const checkId = id('r4-check');
  await f.seed(checkId, 'activity.interactiveCheck', {
    checkId,
    conceptIds: [f.concept],
    intent: 'diagnose',
    promptSummary: 'r4',
    response: { answers: [] },
    outcome: 'incorrect',
    errorStage: 'execution',
    occurredAt: new Date().toISOString(),
  });
  const patternId = misconceptionPatternId(f.concept, 'tag:r4-state');
  const def = await f.define('r4-state', {
    id: patternId,
    conceptId: f.concept,
    patternKey: 'tag:r4-state',
    sourceRefs: [{
      id: checkId, rev: 1, accessEpoch: '0',
      origin: 'activity.interactiveCheck', itemId: checkId,
    }],
    purpose: 'teaching',
  }, 'teaching');
  expect((await f.decide(def.proposals[0]!)).wrote).toHaveLength(1);
  expect((await f.patternRow(patternId))?.purpose).toEqual(['storage', 'teaching']);
  const c2 = id('r4-concept-2');
  const c2Asset = parseAsset({
    kind: 'concept', title: '无关概念', aliases: [], blocks: [], basis: [],
  });
  await f.seed(c2, 'content.asset', c2Asset);
  const m2 = id('r4-pointer-m2');
  await f.seed(m2, misconceptionType, {
    source: { id: checkId, rev: 1, accessEpoch: '0' },
    origin: 'activity.interactiveCheck',
    itemId: checkId,
    conceptId: c2,
    patternId: misconceptionPatternId(c2, 'unclassified'),
  }, ['storage']);
  const legacy = id('r4-legacy-pointer');
  await f.seed(legacy, misconceptionType, {
    source: { id: checkId, rev: 1, accessEpoch: '0' },
    origin: 'activity.interactiveCheck',
    itemId: checkId,
    conceptId: f.concept,
  }, ['storage']);
  await f.host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [f.concept] });
  }));
  const [state] = await f.states([patternId]);
  expect(state).toBeDefined();
  const manifest = state?.manifest as { inputs?: { kind: string; id?: string }[] };
  expect(manifest.inputs?.some(input => input.id === m2)).toBe(false);
  expect(manifest.inputs?.some(input => input.id === legacy)).toBe(false);
  const slotRef = {
    learner: studioLearner, type: misconceptionStateType, key: patternId,
  };
  const teachingSlot = await f.host.snapshot(tx =>
    f.host.read(tx, 'teaching').slot(slotRef, { mode: 'following' }));
  expect(teachingSlot.outcome.kind).toBe('value');
  await eraseOriginal(db, f.host.scope, {
    actor: 'learner',
    confirmed: true,
    requestId: commandId(id('erase-r4-m2')),
    root: m2,
    expectedRev: 1,
  }, async () => ({ ids: [m2], commandTypes: [], hasObject: false }), async () => {});
  expect(await f.states([patternId])).toHaveLength(1);
  const afterErase = await f.host.snapshot(tx =>
    f.host.read(tx, 'teaching').slot(slotRef, { mode: 'following' }));
  expect(afterErase.outcome.kind).toBe('value');
});
