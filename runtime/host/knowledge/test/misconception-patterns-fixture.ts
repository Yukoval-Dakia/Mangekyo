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
import { seedStudioFact, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { syncMisconceptionStates } from '../../core/misconception-state.ts';
import { readCurrentLearningObject, verifyTurnUses } from '../current-learning-object.ts';
import { readMisconceptionPitfallContext, readMisconceptions } from '../misconceptions.ts';
import { decideMisconceptionPatternProposal, submitMisconceptionPatternCommand } from '../misconception-patterns.ts';

export const id = (key: string) => factId(stableId('MAN-644', key));
type PointerData = { origin: string; source: { id: FactId } };

export const propose = (db: Db, type: string, requestId: string, payload: object, purpose = 'storage') =>
  submitMisconceptionPatternCommand(db, {
    type: type as never,
    requestId,
    payload: payload as never,
    purpose: purpose as never,
  });

export async function fixture(db: Db) {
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
  const attemptRef = (id: string, rev: number, accessEpoch: string) =>
    ({ id, rev, accessEpoch, origin: 'activity.workbookAttempt', itemId: item });
  type SourceRef = ReturnType<typeof attemptRef>;
  const firstRef = (id: string, origin: string, itemId: string = id) =>
    ({ id, rev: 1, accessEpoch: '0', origin, itemId });
  const pattern = (patternKey: string, purpose: 'storage' | 'teaching', sourceRefs: SourceRef[]) => ({
    id: misconceptionPatternId(concept, patternKey), conceptId: concept, patternKey, sourceRefs, purpose,
  });
  const customPattern = (
    attemptId: string, rev: number, accessEpoch: string,
    purpose: 'storage' | 'teaching' = 'storage', key = 'tag:careless',
  ) => pattern(key, purpose, [attemptRef(attemptId, rev, accessEpoch)]);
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
  const approvePattern = async (
    suffix: string, payload: ReturnType<typeof pattern>, commandPurpose?: 'teaching',
  ) => {
    const proposal = await define(suffix, payload, commandPurpose);
    expect((await decide(proposal.proposals[0]!)).wrote).toHaveLength(1);
    return payload.id;
  };
  const approveCorrection = async (key: string, purpose: 'storage' | 'teaching') => {
    const correction = (await pointers()).map(row => row.data as PointerData)
      .find(row => row.origin === 'activity.workbookCorrection')!;
    const ref = firstRef(correction.source.id, correction.origin, item);
    return approvePattern('correction-parent', pattern(key, purpose, [ref]));
  };
  const approveTurnSource = (suffix: string, sourceId: string, origin: string) =>
    approvePattern(suffix, pattern('tag:' + suffix, 'teaching', [firstRef(sourceId, origin)]), 'teaching');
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
    const send = () => workbook.submit(paper.id, { requestId, answers: { [item]: '3' } });
    const [first, concurrent] = await Promise.all([send(), send()]);
    return [first, concurrent, await send()] as const;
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
  const eraseFact = (actor: 'learner' | 'companion', confirmed: boolean, root: FactId,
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
    approveCorrection, approveTurnSource, approvePattern, pattern, attemptRef,
    host, run, workbook, paper, item, concept, seed,
    factSticky, revisionAuthor, submit, pointers, patterns, patternRow, findPattern,
    states, read, pitfallContext, teach, teachCurrent, hold, append, correct, rebut, customPattern, define, merge,
    withdraw, decide, mergeDirect, directDefine, seedCrossPattern, seedOtherLearner, seedChecks, publish,
    seedPitfallBasis, createEdge, verifyPitfallEdge, submitSame, wholePaperTurn, markHelpLevel,
    seedAppeal, eraseFact, undo, sendAs, content,
  };
}

export type PatternsFixture = Awaited<ReturnType<typeof fixture>>;

export async function taughtFixture(db: Db, key: string) {
  const f = await fixture(db);
  const a1 = await f.submit(key);
  await f.teach(a1, 1, 1, true);
  return { f, a1 };
}

export async function approveSourcePattern(f: PatternsFixture, suffix: string, sources: FactId[]) {
  const refs = await f.host.snapshot(tx => Promise.all(sources.map(async sourceId => {
    const { ref, accessEpoch } = await f.host.read(tx, 'storage').fact(sourceId, { mode: 'following' });
    return f.attemptRef(sourceId, ref.rev, accessEpoch);
  })));
  return f.approvePattern(suffix, f.pattern('tag:' + suffix, 'storage', refs));
}

export async function seedCompanionCheck(f: PatternsFixture, checkId: FactId) {
  await f.seed(checkId, 'activity.interactiveCheck', {
    checkId, conceptIds: [f.concept], intent: 'diagnose', promptSummary: 'x',
    response: { answers: [] }, outcome: 'incorrect', errorStage: 'execution',
    occurredAt: new Date().toISOString(),
  }, ['storage', 'teaching']);
}

export async function seedParentTurnPatterns(f: PatternsFixture) {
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
  const patterns = [
    await f.approveTurnSource('turn-check', turnCheckId, 'activity.interactiveCheck'),
    await f.approveTurnSource('turn-memory', turnMemId, 'companion.memoryAssertion'),
  ];
  return { turnId, patterns };
}

export async function seedIntakePitfallGraph(f: PatternsFixture, patternId: FactId) {
  const patternRev = (await f.patternRow(patternId))!;
  const patternUse = { id: patternId, rev: patternRev.currentRev, accessEpoch: patternRev.accessEpoch };
  const materialId = id('intake-material');
  const parentId = id('intake-parent');
  const childId = id('intake-child');
  await f.seed(materialId, materialType, { title: '材料', text: '共用材料内容' });
  const materialRef = { learner: studioLearner, id: materialId, rev: 1 };
  const parentAsset = parseAsset({
    kind: 'question', title: '母题', promptBlockId: 'prompt',
    basis: [{ id: materialId, rev: 1, epoch: '0', type: materialType }],
    blocks: [
      { id: 'prompt', parentId: null, body: { kind: 'text', text: '共用材料内容' } },
      {
        id: 'ref', parentId: null, body: {
          kind: 'reference', role: 'citation',
          target: { type: materialType, fact: materialRef, anchor: { kind: 'whole' } },
        },
      },
    ],
  });
  const sub = buildSubQuestionAsset({
    learner: studioLearner, parent: { id: parentId, rev: 1 as Revision, accessEpoch: '0' },
    title: '子题', prompt: '请解答',
  });
  const childAsset = parseAsset({
    ...sub, basis: [...(sub.basis ?? []), { id: materialId, rev: 1, epoch: '0', type: materialType }],
  });
  await f.seed(parentId, 'content.asset', parentAsset);
  await f.seed(childId, 'content.asset', childAsset);
  const edgeId = id('intake-pitfall-edge');
  const claim = {
    kind: 'addresses_pitfall',
    from: { kind: 'question', sourceUse: { id: childId, rev: 1, accessEpoch: '0' } },
    to: { kind: 'misconception', sourceUse: patternUse },
    sourceUses: [{ id: childId, rev: 1, accessEpoch: '0' }, patternUse],
    scope: 'variant',
  };
  await f.seed(edgeId, knowledgeEdgeType, claim, ['storage']);
  const sync = (key: string) => f.sendAs('content.syncIntakeQuestionGraph', key, {
    id: childId, expectedRev: 1, edgeIds: [edgeId], step: 'teach_edges',
  }, 'learner', 'storage');
  const edgePurpose = async () => (await f.host.snapshot(tx =>
    listLiveFactRows(tx, { types: [knowledgeEdgeType], ids: [edgeId] })))[0]?.purpose;
  return { sync, edgePurpose };
}

export async function seedPointerIsolation(f: PatternsFixture, checkId: FactId) {
  const c2 = id('r4-concept-2');
  const c2Asset = parseAsset({ kind: 'concept', title: '无关概念', aliases: [], blocks: [], basis: [] });
  await f.seed(c2, 'content.asset', c2Asset);
  const m2 = id('r4-pointer-m2');
  const pointer = {
    source: { id: checkId, rev: 1, accessEpoch: '0' },
    origin: 'activity.interactiveCheck', itemId: checkId,
  };
  await f.seed(m2, misconceptionType, {
    ...pointer, conceptId: c2, patternId: misconceptionPatternId(c2, 'unclassified'),
  }, ['storage']);
  const legacy = id('r4-legacy-pointer');
  await f.seed(legacy, misconceptionType, { ...pointer, conceptId: f.concept }, ['storage']);
  return { m2, legacy };
}

export const recordCompanionCheck = (f: PatternsFixture, checkId: FactId) => f.run({
  requestId: 'companion-check-644',
  type: 'activity.recordInteractiveCheck',
  purpose: 'storage',
  actor: 'companion',
  input: {
    checkId, conceptIds: [f.concept], intent: 'diagnose', promptSummary: 'x',
    response: { answers: [] }, outcome: 'incorrect', occurredAt: new Date().toISOString(),
  },
});
