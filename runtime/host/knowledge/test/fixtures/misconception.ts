import {
  commandId,
  derivationId,
  eraseOriginal,
  factId,
  listLiveFactRows,
  learnerId,
  readSlotDerivations,
  storeSettledValue,
  undoCommand,
  type Db,
  type FactId,
  type Json,
} from '@mangekyo/kernel/host-api';
import { knowledgeEdgeEvidenceType } from '@mangekyo/module-content/views/knowledge-edge';
import {
  modelCompetitionDeriver,
  modelCompetitionType,
} from '@mangekyo/module-learner/views/model-competition';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import {
  misconceptionPatternId,
  misconceptionPatternType,
} from '@mangekyo/module-learner/views/misconception-pattern';
import {
  misconceptionStateDeriver,
  misconceptionStateType,
} from '@mangekyo/module-learner/views/misconception-state';
import { createStudioCommandHooks } from '../../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../../core/identity.ts';
import { syncMisconceptionStates } from '../../../core/misconception-state.ts';
import { openWorkbook } from '../../../classroom-workbook/workbook.ts';
import {
  seedStudioFact,
  simpleQuestionAsset,
} from '../../../companion/test/fixtures/studio-pg.ts';
export { studioPgTest } from '../../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../../companion/test/modules.ts';
import { workbookAppealGradeId } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { readCurrentLearningObject, verifyTurnUses } from '../../current-learning-object.ts';
import { readMisconceptionPitfallContext, readMisconceptions } from '../../misconceptions.ts';
import {
  decideMisconceptionPatternProposal,
  submitMisconceptionPatternCommand,
} from '../../misconception-patterns.ts';

export const misconceptionTestId = (key: string) => factId(stableId('MAN-644', key));

export const proposeMisconceptionPattern = (
  db: Db,
  type: string,
  requestId: string,
  payload: object,
  purpose = 'storage',
) => submitMisconceptionPatternCommand(db, {
  type: type as never,
  requestId,
  payload: payload as never,
  purpose: purpose as never,
});

export async function misconceptionFixture(db: Db) {
  const [activity, companion, learner, content] = await loadStudioTestModules(
    'activity',
    'companion',
    'learner',
    'content',
  );
  const { sendAs } = studioTestCommands(db, [content], key => stableId('MAN-644-edge', key), 'teaching');
  const workbook = openWorkbook(db, activity);
  const host = studioHost(db);
  const concept = misconceptionTestId('concept');
  const run = host.boundHandler([activity, companion, learner], createStudioCommandHooks(), undefined, {
    verifyTurnUses,
  });
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(
    tx,
    tick,
    concept,
    'content.asset',
    { kind: 'concept', title: '一元一次方程', blocks: [], basis: [] },
    ['storage', 'teaching'],
  )));
  const paper = await workbook.save({
    requestId: 'paper-644',
    title: '练习',
    questions: [{
      kind: 'exact',
      prompt: '2+2=',
      answers: ['4'],
      selfCheck: false,
      conceptIds: [concept],
    }],
  });
  const item = paper.questions[0]!.id;
  const submit = async (key: string) => factId(
    (await workbook.submit(paper.id, { requestId: key, answers: { [item]: '3' } })).attempts[0]!.id,
  );
  const pointers = () => host.snapshot(tx => listLiveFactRows(tx, { types: [misconceptionType] }));
  const patterns = () => host.snapshot(tx => listLiveFactRows(tx, { types: [misconceptionPatternType] }));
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
  const teach = (attemptId: string, paperRev: number, attemptRev: number, enabled: boolean) =>
    workbook.setTeaching(paper.id, attemptId, { paperRev, attemptRev, enabled });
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
  const hold = (target: string, held: boolean) => run({
    requestId: `hold-644-${target}-${held}`,
    type: 'companion.setMemoryHold',
    purpose: 'storage',
    input: { target, held },
  });
  const append = (
    sourceId: string,
    rev: number,
    accessEpoch: string,
    requestId: string,
    actor: 'learner' | 'companion' = 'learner',
  ) => run({
    requestId,
    type: 'learner.appendMisconception',
    purpose: 'storage',
    actor,
    input: { id: sourceId, rev, accessEpoch },
  });
  const correct = (attemptId: string, attemptRev: number, answer: string) => workbook.correct(paper.id, attemptId, {
    attemptRev,
    itemId: item,
    answer,
    purpose: 'teaching',
  }, '0');
  const rebut = (attemptId: string, requestId = 'rebut') => run({
    requestId,
    type: 'learner.declareCognitiveRebuttal',
    purpose: 'storage',
    input: {
      id: misconceptionTestId('rebuttal'),
      teach: true,
      data: {
        kind: 'execution_slip',
        conceptId: concept,
        targetSubmissionId: attemptId,
        declaredAt: new Date().toISOString(),
      },
    },
  });
  const customPattern = (
    attemptId: string,
    rev: number,
    accessEpoch: string,
    purpose: 'storage' | 'teaching' = 'storage',
  ) => ({
    id: misconceptionPatternId(concept, 'tag:careless'),
    conceptId: concept,
    patternKey: 'tag:careless',
    sourceRefs: [{
      id: attemptId,
      rev,
      accessEpoch,
      origin: 'activity.workbookAttempt',
      itemId: item,
    }],
    purpose,
  });
  const define = (suffix: string, payload: object, purpose?: 'storage' | 'teaching') =>
    proposeMisconceptionPattern(db, 'learner.defineMisconceptionPattern', 'define-644-' + suffix, payload, purpose);
  const merge = (requestId: string, id: FactId, expectedRev: number, into: FactId, targetRev: number) =>
    proposeMisconceptionPattern(db, 'learner.mergeMisconceptionPattern', requestId, {
      id,
      expectedRev,
      into,
      targetRev,
    });
  const withdraw = (requestId: string, id: FactId, expectedRev: number) =>
    proposeMisconceptionPattern(db, 'learner.withdrawMisconceptionPattern', requestId, { id, expectedRev });
  const decide = (proposalId: string, selection: 'accept' | 'reject' = 'accept') =>
    decideMisconceptionPatternProposal(db, proposalId, selection);
  const seedCrossPattern = (factIdValue: FactId, sourceRefs: readonly object[]) => host.lockedTx(
    tx => tx.withLearnerWrite(tick => seedStudioFact(
      tx,
      tick,
      factIdValue,
      misconceptionPatternType,
      {
        conceptId: misconceptionTestId('other-concept'),
        patternKey: 'tag:other',
        sourceRefs,
        mergedIntoId: null,
        withdrawn: false,
      },
      ['storage'],
    )),
  );
  const mergeDirect = (
    id: FactId,
    into: FactId,
    expectedRev: number,
    targetRev = 1,
  ) => submitMisconceptionPatternCommand(db, {
    type: 'learner.mergeMisconceptionPattern',
    requestId: `direct-${id}-${into}-${expectedRev}-${targetRev}`,
    actor: 'learner',
    payload: { id, expectedRev, into, targetRev } as never,
  });
  const seedChecks = async (stages: readonly ['modeling', 'execution'] | readonly ('modeling' | 'execution')[]) => {
    const checkIds = stages.map((_, index) => misconceptionTestId(`check-${index}-${stages.join('-')}`));
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const [index, checkId] of checkIds.entries()) {
        await seedStudioFact(tx, tick, checkId, 'activity.interactiveCheck', {
          checkId,
          conceptIds: [concept],
          intent: 'diagnose',
          promptSummary: `prompt-${index}`,
          response: { answers: [] },
          outcome: 'incorrect',
          errorStage: stages[index],
          occurredAt: new Date().toISOString(),
        }, ['storage', 'teaching']);
      }
    }));
    return checkIds;
  };
  const verifyPitfallEdge = (
    key: string,
    edgeId: FactId,
    claim: object,
    proofId: FactId,
  ) => sendAs('content.createVerifiedKnowledgeEdge', key, {
    id: edgeId,
    purpose: 'teaching',
    edge: claim,
    verification: { id: proofId, rev: 1, accessEpoch: '0' },
  }, 'companion', 'teaching');
  const seedPitfallBasis = async (patternId: FactId) => {
    const pageId = misconceptionTestId('page');
    const questionId = misconceptionTestId('question');
    const proofId = misconceptionTestId('proof');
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
      id: questionId,
      purpose: 'teaching',
      asset: simpleQuestionAsset('变式题', '2+2=?'),
    }, 'learner', 'teaching');
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, pageId, 'content.textbookPage', {
        title: '教材',
        blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '原文' } }],
      }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, proofId, knowledgeEdgeEvidenceType, {
        method: 'trusted_source',
        edge: claim,
      }, ['storage', 'teaching']);
    }));
    return { claim, questionUse, patternUse, proofId };
  };
  const submitSame = async (requestId: string) => {
    const [first, concurrent] = await Promise.all([
      workbook.submit(paper.id, { requestId, answers: { [item]: '3' } }),
      workbook.submit(paper.id, { requestId, answers: { [item]: '3' } }),
    ]);
    const replay = await workbook.submit(paper.id, { requestId, answers: { [item]: '3' } });
    return [first, concurrent, replay] as const;
  };
  const wholePaperTurn = async (attemptId: string, attemptRev: number, requestId: string) => {
    const selection = { kind: 'attempt' as const, id: attemptId, rev: attemptRev };
    const current = await host.snapshot(tx => readCurrentLearningObject(tx, selection, () => true));
    return run({
      requestId,
      type: 'activity.submitTurn',
      purpose: 'teaching',
      input: {
        id: misconceptionTestId(requestId),
        data: {
          caseId: 'companion',
          sessionId: misconceptionTestId(requestId),
          parentId: null,
          answer: '第 1 题',
          currentObject: { ...selection, basisDigest: current!.basisDigest },
          model: 'test',
          baseUrl: 'http://127.0.0.1:9/v1',
        },
      },
    });
  };
  const markHelpLevel = (attemptId: FactId, level = 'hinted', rev = 1) => db.query(
    'UPDATE fact_revs SET data=jsonb_set(data,\'{feedback,0,helpLevel}\',$3::jsonb) '
      + 'WHERE learner_id=$1 AND fact_id=$2 AND rev=$4',
    [studioLearner, attemptId, JSON.stringify(level), rev],
  );
  const directDefine = (key: string, payload: Json) => run({
    requestId: key,
    type: 'learner.defineMisconceptionPattern',
    purpose: 'teaching',
    input: payload,
  });
  const createEdge = (
    key: string,
    edge: Json,
    actor: 'learner' | 'companion' = 'learner',
  ) => sendAs('content.createKnowledgeEdge', key, {
    id: misconceptionTestId(key),
    purpose: 'teaching',
    edge,
  }, actor, 'teaching');
  const seedOtherLearner = async () => {
    const other = learnerId(stableId('MAN-644-other-learner'));
    await db.query('INSERT INTO learners(id) VALUES ($1)', [other]);
    const otherConcept = misconceptionTestId('other-learner-concept');
    const otherPattern = factId(stableId('misconception', otherConcept, 'tag:other'));
    const sourceRefs = [{
      id: misconceptionTestId('other-source'),
      rev: 1,
      accessEpoch: '0',
      origin: 'activity.workbookAttempt',
      itemId: item,
    }];
    await db.tx({ learner: other }, async tx => {
      await tx.withLearnerWrite(tick => seedStudioFact(tx, tick, otherConcept, 'content.asset', {
        kind: 'concept',
        title: '其他学习者概念',
        blocks: [],
        basis: [],
      }, ['storage', 'teaching']));
      await tx.withLearnerWrite(tick => seedStudioFact(tx, tick, otherPattern, misconceptionPatternType, {
        conceptId: otherConcept,
        patternKey: 'tag:other',
        sourceRefs,
        mergedIntoId: null,
        withdrawn: false,
      }, ['storage', 'teaching']));
    });
    return { otherConcept, otherPattern };
  };
  const findPattern = async (patternKey: string) => (await patterns()).find(row =>
    (row.data as { patternKey?: string }).patternKey === patternKey);
  const patternRow = async (id: FactId) => (await patterns()).find(row => row.id === id);
  const pitfallContext = () => host.snapshot(tx =>
    readMisconceptionPitfallContext(tx, () => true, { purpose: 'teaching' }));
  const eraseAttempt = (
    actor: 'learner' | 'companion',
    confirmed: boolean,
    root: FactId,
    expectedRev: number,
    requestId: string,
  ) => eraseOriginal(
    db,
    host.scope,
    { actor, confirmed, requestId: commandId(misconceptionTestId(requestId)), root, expectedRev },
    async () => ({ ids: [root], commandTypes: [], hasObject: false }),
    async () => {},
  );
  const undo = (command: string, requestId: string) => undoCommand(db, {
    learner: host.learner,
    hooks: { async onFactsChanged() {} },
    actor: 'learner',
    commandId: command as never,
    requestId,
  });
  const seedAppeal = async (
    attemptId: FactId,
    attemptRev: number,
    accessEpoch: string,
    verdict: 'correct' | 'partial' | 'incorrect',
  ) => {
    const gradeId = workbookAppealGradeId(
      { paperId: paper.id as FactId, attemptId, itemId: item },
      attemptRev as never,
    );
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, gradeId, 'learner.workbookAppealGrade', {
        paperId: paper.id,
        attemptId,
        itemId: item,
        attemptRev,
        verdict,
        resolvedAt: new Date().toISOString(),
        basis: {
          version: 1,
          learner: studioLearner,
          purpose: 'teaching',
          gatherTick: tick,
          inputs: [{ kind: 'fact', id: attemptId, rev: attemptRev, accessEpoch, mode: 'pinned' }],
        },
      }, ['storage', 'teaching']);
      await syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: [concept] });
    }));
  };
  return {
    content,
    sendAs,
    seedCrossPattern,
    mergeDirect,
    seedChecks,
    verifyPitfallEdge,
    seedPitfallBasis,
    submitSame,
    wholePaperTurn,
    seedAppeal,
    markHelpLevel,
    directDefine,
    createEdge,
    seedOtherLearner,
    findPattern,
    patternRow,
    pitfallContext,
    eraseAttempt,
    undo,
    host,
    run,
    workbook,
    paper,
    item,
    concept,
    submit,
    pointers,
    patterns,
    states,
    read,
    publish,
    teach,
    hold,
    append,
    correct,
    rebut,
    customPattern,
    define,
    merge,
    withdraw,
    decide,
  };
}
