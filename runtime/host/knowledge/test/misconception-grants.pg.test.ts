import { expect } from 'vitest';
import {
  acknowledgeStartedWork, commandId, eraseOriginal, factId, listLiveFactRows, parseManifest,
  readLearnerClock, readSlotDerivations,
  relayPending, type Db, type JsonObject, type Revision, type WorkRef,
} from '@mangekyo/kernel/host-api';
import { workbookTextEvaluator } from '@mangekyo/module-activity/views/workbook-assessment-values';
import {
  workbookAssessmentPurpose, workbookDraft, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { busWitnessOf } from '@mangekyo/module-activity/views/pre-submit-revision';
import { contribution, contributionId, misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { openWorkbookAssessment, prepareWorkbookRelease } from '../../classroom-workbook/workbook-assessment.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import {
  displayPaperItems, mutateFactAccess, seedRubricAssessment, seedStudioFact, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { readMisconceptionCheckpoint } from '../../core/misconception-checkpoint.ts';
import { readWorkbookAssessment } from '../../core/workbook-assessment-read.ts';
import { competitionInputsAvailable, syncMisconceptionStates } from '../../core/misconception-state.ts';
import { readCurrentLearningObject, verifyTurnUses } from '../current-learning-object.ts';
import { openStudioRetrieval } from '../studio-retrieval.ts';
import { diagnosisCrystals, readMisconceptions, reviewMisconceptions } from '../misconceptions.ts';
import { readElasticSediments } from '../textbook-sediments.ts';
import { buildPreSubmitPitfallRule } from '../workbook-pre-submit.ts';
import { createModelCompetitionScheduler, createStudioPreSubmitAuthority } from '../../research/faculty-signals.ts';

const id = (key: string) => factId(stableId('MAN-627', key));
const research = 'background-research';

async function fixture(db: Db) {
  const modules = await loadStudioTestModules('activity', 'companion', 'learner');
  const workbook = openWorkbook(db, modules[0]);
  const host = studioHost(db);
  const run = host.boundHandler(modules, createStudioCommandHooks(), undefined, { verifyTurnUses });
  const concepts = Array.from({ length: 9 }, (_, i) => id(String(i)));
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const concept of concepts) {
      await seedStudioFact(tx, tick, concept, 'content.asset', {
        kind: 'concept', title: concept, blocks: [], basis: [],
      }, ['storage', 'teaching', research]);
    }
  }));
  const questions = concepts.slice(1).map(concept => ({
    kind: 'exact', prompt: '计算', answers: ['2'], selfCheck: false, conceptIds: [concepts[0], concept],
  }));
  const paper = await workbook.save({ requestId: 'paper-627', title: '练习', questions });
  const answers = Object.fromEntries(paper.questions.map(q => [q.id, '1']));
  const submit = (requestId: string) => workbook.submit(paper.id, { requestId, answers });
  const attempt = factId((await submit('first-627')).attempts[0]!.id);
  const pointers = () => host.snapshot(tx => listLiveFactRows(tx, { types: [misconceptionType] }));
  const read = (purpose: 'teaching' | typeof research = 'teaching', denied?: string) =>
    host.snapshot(async tx => (await readMisconceptions(tx, f => f.ref.id !== denied, undefined, { purpose })).items);
  const teaching = (paperRev: number, attemptRev: number, enabled: boolean) =>
    workbook.setTeaching(paper.id, attempt, { paperRev, attemptRev, enabled });
  const background = (revision: number, allowed: boolean) => run({
    requestId: 'background-' + revision, type: 'activity.setWorkbookResearchUse', purpose: 'storage',
    input: { paperId: paper.id, attemptId: attempt, revision, allowed },
  });
  const submitTurn = (key: string, extra: JsonObject = {}) => run({
    type: 'activity.submitTurn', purpose: 'teaching', requestId: key, input: { id: id(key), data: {
      caseId: 'companion', sessionId: id(key), parentId: null, answer: '第 3 题', allowBackgroundUnderstanding: true,
      model: 'test', baseUrl: 'http://127.0.0.1:9/v1', ...extra,
    } },
  });
  const rebut = (conceptId: string) => run({
    type: 'learner.declareCognitiveRebuttal', purpose: 'storage', requestId: 'rebuttal', input: {
      id: id('rebuttal'), teach: true, data: {
        kind: 'execution_slip', conceptId, targetSubmissionId: attempt, declaredAt: new Date().toISOString(),
      },
    },
  });
  return { host, workbook, run, concepts, paper, submit, attempt, pointers, read, teaching, background, submitTurn, rebut };
}

studioPgTest('MAN-641 two of nine concepts match the same-tick ledger for each recipient', async db => {
  const { host, run, paper, concepts, attempt, teaching, background } = await fixture(db);
  await teaching(1, 1, true);
  await background(2, true);
  await run({
    type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'paper-641',
    input: { id: paper.id, expectedRev: 2, enabled: true, use: research },
  });
  const scope = [concepts[0]!, concepts[3]!];
  await host.snapshot(async tx => {
    expect(await readMisconceptionCheckpoint(tx, scope)).toBeUndefined();
    const fallback = await readMisconceptions(tx, () => true, scope, { purpose: research });
    expect(fallback.items.flatMap(item => item.value.sourceRefs)).toHaveLength(9);
  });
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: scope })));
  await host.snapshot(async tx => {
    const checkpoint = await readMisconceptionCheckpoint(tx, scope);
    expect(await readMisconceptionCheckpoint(tx, concepts)).toBeUndefined();
    const pointers = checkpoint?.live.filter(row => row.type === misconceptionType);
    expect(pointers).toHaveLength(9);
    expect(pointers!.every(row => scope.includes(contribution(row.data).conceptId))).toBe(true);
    const before = BigInt((await readLearnerClock(tx))!) + 1n;
    for (const purpose of ['teaching', research] as const) {
      for (const blocked of [undefined, attempt]) {
        const check = async (fact: { ref: { id: string } }) => fact.ref.id !== blocked;
        const ledger = await readMisconceptions(tx, () => true, scope, { purpose, check, before });
        const fast = await readMisconceptions(tx, () => true, scope, { purpose, check });
        expect(fast).toEqual(ledger);
        expect(fast.items.flatMap(item => item.value.sourceRefs)).toHaveLength(blocked ? 0 : 9);
      }
    }
  });
}, { timeout: 60_000 });

studioPgTest('MAN-627 授权只改变可读用途，八题十六个原指针不增写，旧副本不能绕过暂缓', async db => {
  const { host, run, paper, attempt, pointers, read, teaching, background, submit } = await fixture(db);
  const original = await pointers();
  expect(original).toHaveLength(16);
  const check = async (rev: number, teach: boolean, researchAllowed: boolean) => {
    expect(await pointers()).toEqual(original);
    for (const use of ['teaching', research] as const) {
      const refs = (await read(use)).flatMap(item => item.value.sourceRefs);
      expect(refs).toHaveLength((use === 'teaching' ? teach : researchAllowed) ? 16 : 0);
      expect(refs.every(r => r.id === attempt && r.rev === rev && r.accessEpoch === String(rev - 1))).toBe(true);
    }
  };
  await check(1, false, false);
  await teaching(1, 1, true);
  await check(2, true, false);
  await host.snapshot(async tx => {
    const gateway = await openStudioRetrieval(tx, [], 'learner');
    const candidates = await gateway.loadExtraCandidates();
    expect(candidates[0]).toMatchObject({ id: attempt, rev: 2, epoch: '1', type: 'activity.workbookAttempt' });
    const hit = await gateway.openCandidate(candidates[0]!);
    expect(hit?.point.topic).toBe('misconception');
    expect(hit?.witnesses.some(w => w.id === attempt)).toBe(true);
    expect(hit?.witnesses.some(w => w.type === misconceptionType)).toBe(false);
  });
  await Promise.all([background(2, true), background(2, true)]);
  await background(2, true);
  await check(3, true, false);
  await run({ type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'paper-research',
    input: { id: paper.id, expectedRev: 2, enabled: true, use: research } });
  await check(3, true, true);
  await teaching(3, 3, false);
  await check(4, false, true);
  await background(4, false);
  await check(5, false, false);
  await teaching(4, 5, true);
  await check(6, true, false);
  expect(await read('teaching', paper.id)).toEqual([]);
  const checked = await host.snapshot(tx => readMisconceptions(tx, () => true, undefined, {
    check: async f => f.ref.id !== original[0]!.id,
  }));
  expect(checked.items.flatMap(m => m.value.sourceRefs)).toHaveLength(15);
  const restricted = await read('teaching', contribution(original[0]!.data).conceptId);
  expect(restricted.flatMap(m => m.value.sourceRefs).length).toBeLessThan(16);
  const old = original[0]!;
  const entry = contribution(old.data);
  const copy = contribution({ ...entry, source: { id: attempt, rev: 2, accessEpoch: '1' } });
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, contributionId(copy), misconceptionType, copy, ['storage', 'teaching'])));
  const evidence = async () => (await read()).flatMap(m => m.value.sourceRefs);
  expect(await evidence()).toHaveLength(16);
  for (const target of [old.id, contributionId(copy), attempt]) {
    const hold = (held: boolean) => run({ type: 'companion.setMemoryHold', requestId: target + held,
      purpose: 'storage', input: { target, held } });
    await hold(true);
    expect(await evidence()).toHaveLength(target === attempt ? 0 : 15);
    await hold(false);
    expect(await evidence()).toHaveLength(16);
  }
  await submit('second-627');
  expect(await pointers()).toHaveLength(33);
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase')), root: attempt, expectedRev: 6,
  }, async () => ({ ids: [attempt], commandTypes: ['activity.submitWorkbookAttempt'], hasObject: false }), async () => {});
  expect(await evidence()).toEqual([]);
});

studioPgTest('MAN-627 整卷追问不写指针，明确题位只补对话上下文，订正与反驳保留', async db => {
  const { host, submitTurn, rebut, workbook, paper, concepts, attempt, pointers, read, teaching } = await fixture(db);
  await teaching(1, 1, true);
  const selection = { kind: 'attempt' as const, id: attempt, rev: 2 };
  const current = await host.snapshot(tx => readCurrentLearningObject(tx, selection, () => true));
  const turn = (key: string, itemId?: string, rev = 2, extra: JsonObject = {}) => submitTurn(key, {
    currentObject: { ...selection, rev, basisDigest: current!.basisDigest, ...(itemId && { itemId }) },
    ...extra,
  });
  await turn('whole');
  await expect(turn('turn-only', 'q3', 2, { turnOnly: true })).rejects.toThrow();
  await expect(turn('empty', 'q3', 2, { answer: '' })).rejects.toThrow();
  await turn('mismatch', 'q3', 1);
  await turn('unknown', 'q0');
  await turn('forged', 'q3', 2, { currentObject: { ...selection, itemId: 'q3', basisDigest: '0'.repeat(64) } });
  expect(await pointers()).toHaveLength(16);
  await turn('anchored', 'q3');
  await turn('anchored', 'q3');
  const dialogue = (await pointers()).map(r => contribution(r.data)).filter(c => c.origin === 'activity.studyTurn');
  expect(dialogue.map(c => c.conceptId).sort()).toEqual([concepts[0], concepts[3]].sort());
  expect(dialogue.every(c => c.itemId === 'q3')).toBe(true);
  const items = await read();
  expect(items.flatMap(item => item.value.sourceRefs)).toHaveLength(16);
  expect(items.flatMap(item => item.value.evidenceRefs).filter(e => e.kind === 'dialogue'))
    .toMatchObject([{ direction: 'context' }, { direction: 'context' }]);
  await workbook.correct(paper.id, attempt, { attemptRev: 2, itemId: 'q3', answer: '2', purpose: 'teaching' }, '0');
  await rebut(concepts[3]!);
  await teaching(2, 2, false);
  expect(await read()).toEqual([]);
  await teaching(3, 3, true);
  const refs = (await read()).flatMap(m => m.value.evidenceRefs);
  expect(refs.filter(e => e.kind === 'correction' && e.direction === 'contradict')).toHaveLength(2);
  expect(refs.filter(e => e.kind === 'rebuttal')).toHaveLength(1);
});

async function seedPhoto(host: ReturnType<typeof studioHost>, paperId: string, originalId: string) {
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, originalId, 'capture.source', {
    kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: new Date().toISOString(),
    unit: { kind: 'capture', title: '作答照片', blocks: [] },
    originals: [{ blobRef: originalId, name: 'a.png', mediaType: 'image/png', size: 12, sha256: 'c'.repeat(64) }],
    workbookAttachment: { paperId, itemId: 'q1', scope: 'once' },
  }, ['storage', 'workbook-assessment'])));
}

studioPgTest('MAN-627 MAN-673 待批题不写错因，终评后凭原题位和评分依据读取', async db => {
  const { host, run, workbook, pointers, read, concepts } = await fixture(db);
  const rubric = '列出推导过程';
  const paper = await workbook.save({
    requestId: 'essay-627', title: '推导', questions: [{ kind: 'rubric', prompt: '说明理由', rubric, conceptIds: [concepts[1]] }],
  });
  const originalId = id('q1');
  await seedPhoto(host, paper.id, originalId);
  const questionAttachments = { q1: [{ originalId, rev: 1 }] };
  const result = await workbook.submit(paper.id, {
    requestId: 'essay-answer', answers: { q1: 'x=1' }, assessmentConsent: [], questionAttachments,
  });
  const attemptId = factId(result.attempts[0]!.id);
  const original = await pointers();
  expect(original).toHaveLength(16);
  expect(original.some(row => contribution(row.data).source.id === attemptId)).toBe(false);
  await workbook.setTeaching(paper.id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  expect(await read()).toEqual([]);
  const scope = [concepts[1]!];
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    syncMisconceptionStates(tx, tick, [], { force: true, conceptIds: scope })));
  const checkpoint = () => host.snapshot(tx => readMisconceptionCheckpoint(tx, scope));
  expect(await checkpoint()).toBeDefined();
  const derivationId = await seedRubricAssessment(db, {
    extraInputs: [{ id: id('q1'), rev: 1, accessEpoch: '0' }],
    paperId: factId(paper.id), attemptId, questionId: 'q1', rubric, verdict: 'partial', evidence: ['x=1'],
    paperRev: 2, attemptRev: 2, accessEpoch: '1', mode: 'following', errorStage: 'execution',
  });
  expect(await checkpoint()).toBeUndefined();
  const scoped = await host.snapshot(tx => readMisconceptions(tx, () => true, scope));
  expect(scoped.items.flatMap(m => m.value.sourceRefs)).toMatchObject([{ id: attemptId, derivationId }]);
  expect((await read()).flatMap(m => m.value.sourceRefs)).toMatchObject([{ id: attemptId, itemId: 'q1', derivationId }]);
  await host.snapshot(async tx => {
    const scope = { learner: studioLearner, purpose: 'teaching', recipient: 'learner' };
    const authority = createStudioPreSubmitAuthority();
    const [candidate] = await authority.loadRules!(tx, scope, factId(paper.id), () => true);
    const rule = await buildPreSubmitPitfallRule(tx, scope, () => true, candidate!);
    expect(rule?.ref.id).toBe(attemptId);
    expect(rule?.basis.some(w => w.id === id('q1'))).toBe(false);
    expect(rule?.basis.some(w => w.type === misconceptionType)).toBe(false);
    expect(rule?.supportingItems).toMatchObject([{ id: attemptId, itemId: 'q1' }]);
    expect(await buildPreSubmitPitfallRule(tx, scope, f => f.ref.id !== attemptId, candidate!)).toBeUndefined();
  });
  await run({ type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'grant-essay',
    input: { id: paper.id, expectedRev: 2, enabled: true, use: research } });
  await run({ type: 'activity.setWorkbookResearchUse', purpose: 'storage', requestId: 'grant-answer',
    input: { paperId: paper.id, attemptId, revision: 2, allowed: true } });
  await workbook.setTeaching(paper.id, attemptId, { paperRev: 3, attemptRev: 3, enabled: false });
  expect(await read()).toEqual([]);
  expect((await read(research)).flatMap(m => m.value.sourceRefs)).toMatchObject([{ id: attemptId, itemId: 'q1', rev: 4 }]);
  expect(await pointers()).toEqual(original);
});

studioPgTest('MAN-673 两次终评部分得分形成竞争，独立新题消解，暂缓或撤权即时失效', async db => {
  const { host, run, workbook, concepts } = await fixture(db);
  const conceptIds = [concepts[1]!];
  const scheduler = createModelCompetitionScheduler(db);
  const current = () => host.snapshot(async tx => {
    const result = await readMisconceptions(tx, () => true, conceptIds, { includeResolved: true });
    return result.items[0]?.value;
  });
  const lossPhoto = id('loss-photo');
  const passPhoto = id('pass-photo');
  const material = id('shared');
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, material, 'capture.source', { kind: 'text' }, ['storage', 'teaching'])));
  const submit = async (
    prompt: string, partial: boolean,
    { photo, shared, mixed }: { photo?: typeof lossPhoto; shared?: boolean; mixed?: boolean } = {},
  ) => {
    const rubric = '列出推导过程';
    const question = partial ? { kind: 'rubric', rubric } : { kind: 'exact', answers: ['x=1'], selfCheck: false };
    const paper = await workbook.save({
      requestId: 'paper-' + prompt, title: prompt, questions: [{
        ...question, prompt, conceptIds: mixed ? [...conceptIds, concepts[2]!] : conceptIds,
        ...(shared && { sharedMaterials: [{
          source: { id: material, type: 'capture.source', rev: 1, epoch: '0' }, pieces: [{ text: '材料' }],
        }] }),
      }],
    });
    const paperId = factId(paper.id);
    if (photo) await seedPhoto(host, paperId, photo);
    await displayPaperItems(workbook, paperId, 1, ['q1']);
    const submission = await workbook.submit(paperId, {
      requestId: 'submit-' + prompt, paperRev: 1, answers: { q1: 'x=1' }, assessmentConsent: [],
      ...(photo && { questionAttachments: { q1: [{ originalId: photo, rev: 1 }] } }),
    });
    const attemptId = factId(submission.attempts[0]!.id);
    await workbook.setTeaching(paperId, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
    if (partial) await seedRubricAssessment(db, {
      extraInputs: photo ? [{ id: photo, rev: 1, accessEpoch: '0' }] : [],
      paperId, attemptId, questionId: 'q1', verdict: 'partial', rubric, evidence: ['x=1'], errorStage: 'execution',
      paperRev: 2, attemptRev: 2, accessEpoch: '1', mode: 'following',
    });
    return { paperId, attemptId };
  };
  await submit('loss-1', true, { photo: lossPhoto });
  await submit('loss-2', true);
  await scheduler.runNow({ conceptIds });
  expect((await current())?.competition?.competing_models).toMatchObject([{ evidence_count: 2 }]);
  // The interactive command only accepts a subset of targets. Exercise imported holds on original photos.
  const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
  const hold = (target: string, held: boolean) => {
    const key = id('hold-' + target);
    const data = { target, held };
    return write([held
      ? { kind: 'create', id: key, factType: 'companion.memoryHold', purpose: ['storage'], data }
      : { kind: 'correct', id: key, expectedRev: 1 as Revision, data },
    ], (target === lossPhoto ? 10 : 20) + Number(held));
  };
  await hold(lossPhoto, true);
  expect((await current())?.competition).toBeUndefined();
  await scheduler.runNow({ conceptIds });
  await hold(lossPhoto, false);
  expect((await current())?.competition).toBeUndefined();
  await submit('pass-1', false, { photo: passPhoto });
  await submit('pass-2', false, { shared: true });
  await write([{
    kind: 'correct', id: material, expectedRev: 1 as Revision, data: { kind: 'text', version: 2 },
  }], 30);
  await submit('pass-3', false);
  await scheduler.runNow({ conceptIds });
  expect((await current())?.status).toBe('suppressed_low_load');
  const { paperId, attemptId } = await submit('pass-4', false, { mixed: true });
  await scheduler.runNow({ conceptIds });
  expect((await current())?.status).toBe('resolved');
  await host.snapshot(async tx => {
    const [row] = await readSlotDerivations(tx, {
      slotTypes: ['learner.modelCompetition'], slotKeys: conceptIds, currentOnly: true,
    });
    const { inputs } = parseManifest(row!.manifest);
    expect(inputs).toContainEqual(expect.objectContaining({ id: material, rev: 1, mode: 'pinned' }));
    expect(await competitionInputsAvailable(tx, inputs, new Set())).toBe(true);
    expect(await competitionInputsAvailable(tx, inputs, new Set([passPhoto]))).toBe(false);
  });
  await hold(passPhoto, true);
  expect((await current())?.status).toBe('active');
  await hold(passPhoto, false);
  expect((await current())?.status).toBe('resolved');
  for (const held of [true, false]) {
    await run({ type: 'companion.setMemoryHold', requestId: attemptId + held,
      purpose: 'storage', input: { target: attemptId, held } });
    expect((await current())?.status).toBe(held ? 'active' : 'resolved');
  }
  await mutateFactAccess(db, passPhoto, { purpose: ['storage'] });
  expect((await current())?.status).toBe('active');
  await mutateFactAccess(db, passPhoto, { purpose: ['storage', workbookAssessmentPurpose] });
  expect((await current())?.status).toBe('resolved');
  await workbook.setTeaching(paperId, attemptId, { paperRev: 2, attemptRev: 2, enabled: false });
  expect((await current())?.status).toBe('active');
  await workbook.setTeaching(paperId, attemptId, { paperRev: 3, attemptRev: 3, enabled: true });
  await scheduler.runNow({ conceptIds });
  expect((await current())?.status).toBe('resolved');
  await eraseOriginal(db, host.scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase-photo')), root: passPhoto, expectedRev: 1,
  }, async () => ({ ids: [passPhoto], commandTypes: [], hasObject: false }), async () => {});
  expect((await current())?.status).toBe('active');
  scheduler.stop();
});

studioPgTest('MAN-673 正式评定在先，教学授权在后，竞争按当前授权取回原终评', async db => {
  const { host, concepts } = await fixture(db);
  const conceptIds = [concepts[1]!];
  const [activity] = await loadStudioTestModules('activity');
  const assessment = openWorkbookAssessment(db, {
    resolveAssessmentRoute: async route => ({
      id: route, reserve: async () => true, score: async () => ({
        state: 'scored', earned: 0, feedback: '核对步骤', quote: '1', reportedModel: 'test',
      }),
    }),
  });
  const workbook = openWorkbook(db, activity, { assessment });
  const original = 1 as Revision;
  for (const prompt of ['first', 'second']) {
    const paperId = id(prompt);
    const releaseRef = { id: paperId, rev: original };
    const draft = workbookDraft({ title: prompt, questions: [{
      kind: 'rubric', prompt, rubric: '计算', conceptIds,
    }] });
    const release = prepareWorkbookRelease({ items: [{
      itemId: 'q1', promptRef: releaseRef,
      slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
      criteria: [{
        criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], maximum: 1,
        evaluator: workbookTextEvaluator, parameters: { routeId: 'test-route' },
        missingEvidence: 'insufficient-evidence',
        source: { kind: 'product-rubric', ref: releaseRef, path: '/questions/0/rubric' },
      }],
    }] }, paperId, draft);
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, paperId, workbookPaperType, {
      ...draft, savedAt: new Date().toISOString(), assessmentRelease: release,
    }, ['storage', workbookAssessmentPurpose])));
    await displayPaperItems(workbook, paperId, 1, ['q1']);
    const answers = { q1: '1' };
    const submitted = await workbook.submit(paperId, {
      requestId: 'answer-' + prompt, paperRev: 1, answers, assessmentConsent: 'send-question-answer-rubric',
    });
    const attemptId = factId(submitted.attempts[0]!.id);
    const ready: WorkRef[] = [];
    await relayPending(db, async (_, intent) => {
      const ref = await acknowledgeStartedWork(db, intent);
      if (ref) ready.push(ref);
    });
    for (const ref of ready) await assessment.execute(ref);
    const grade = await host.snapshot(tx => readWorkbookAssessment(tx, release, { id: attemptId, rev: original }));
    expect(grade.state).toBe('complete');
    await workbook.setTeaching(paperId, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  }
  const scheduler = createModelCompetitionScheduler(db);
  await scheduler.runNow({ conceptIds });
  scheduler.stop();
  const current = () => host.snapshot(async tx => (await readMisconceptions(tx, () => true, conceptIds)).items);
  const [observed] = await current();
  expect(observed?.value.sourceRefs).toHaveLength(2);
  expect(observed?.value.competition?.competing_models).toMatchObject([{ evidence_count: 2 }]);
  expect(observed?.value.sourceRefs.map(ref => ref.rev)).toEqual([2, 2]);
});

studioPgTest('MAN-627 教材沉淀和诊断只引用获准的作答', async db => {
  const { host, concepts, attempt, teaching, read } = await fixture(db);
  const conceptId = concepts[1]!;
  const sediments = () => host.snapshot(tx => readElasticSediments(tx, {
    id: id('page'), rev: 1, learner: studioLearner, kind: 'textbook', purpose: ['teaching'], accessEpoch: '0',
    title: '教材', references: [], blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '例题' } }],
  }, { b: [{ conceptId, state: 'fragile' }] }, new Date().toISOString()));
  await teaching(1, 1, true);
  const result = await sediments();
  expect(result.anchors.has('b')).toBe(true);
  expect(result.sedimentsByBlock.b).toMatchObject([{ kind: 'mistake', anchor: { id: attempt, rev: 2 } }]);
  const items = await read();
  expect(diagnosisCrystals({ concept_history: { conceptIds: [conceptId] } }, items)).toMatchObject([{ id: attempt, rev: 2 }]);
  const submission = await host.snapshot(tx => host.read(tx, 'teaching').fact(attempt, { mode: 'following' }));
  const refs = reviewMisconceptions(items, busWitnessOf(submission, 'pinned'), 'q1', 'teaching');
  expect(new Set(refs.map(r => r.groupId)).size).toBe(2);
  expect(refs.flatMap(r => [r.ref, ...r.basis]).some(w => w.type === misconceptionType)).toBe(false);
  await teaching(2, 2, false);
  expect((await sediments()).anchors.size).toBe(0);
});

studioPgTest('MAN-627 结构化追问按概念和作答用途交集写入，后台教研独立重开', async db => {
  const { host, run, read, concepts, attempt, paper, pointers, background, submitTurn } = await fixture(db);
  await background(1, true);
  await run({ type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'grant-research',
    input: { id: paper.id, expectedRev: 1, enabled: true, use: research } });
  await mutateFactAccess(db, concepts[3]!, { purpose: ['storage', 'teaching'] });
  const selection = { kind: 'attempt' as const, id: attempt, rev: 2, itemId: 'q3' };
  const current = await host.snapshot(tx => readCurrentLearningObject(tx, selection, () => true, undefined, research));
  await submitTurn('research-turn', { currentObject: { ...selection, basisDigest: current!.basisDigest } });
  const rows = (await pointers()).filter(r => contribution(r.data).origin === 'activity.studyTurn');
  expect(rows).toMatchObject([{ purpose: ['storage', research], data: { conceptId: concepts[0] } }]);
  expect((await read(research)).flatMap(m => m.value.evidenceRefs).filter(e => e.kind === 'dialogue')).toHaveLength(1);
  expect(await read()).toEqual([]);
});

studioPgTest('MAN-627 即时检查与反驳按概念和目标作答的当前用途隔离', async db => {
  const { run, read, concepts, pointers, teaching, background, submitTurn, rebut } = await fixture(db);
  const check = concepts[1]!, denial = concepts[2]!, turnId = id('check-turn');
  await mutateFactAccess(db, check, { purpose: ['storage', research] });
  await mutateFactAccess(db, denial, { purpose: ['storage', 'teaching'] });
  await submitTurn('check-turn');
  await run({ type: 'activity.recordInteractiveCheck', purpose: 'storage', requestId: 'check', input: {
    checkId: id('check'), turnId, sessionId: turnId, conceptIds: [check, denial], intent: 'diagnose',
    promptSummary: 'x', response: { answers: [] }, outcome: 'incorrect', occurredAt: new Date().toISOString(),
  } });
  await teaching(1, 1, true);
  await background(2, true);
  await rebut(denial);
  const rows = (await pointers()).filter(r => contribution(r.data).origin !== 'activity.workbookAttempt');
  expect(rows.find(r => contribution(r.data).conceptId === check)?.purpose).toEqual(['storage']);
  expect(rows.filter(r => contribution(r.data).conceptId === denial).map(r => r.purpose))
    .toEqual([['storage', 'teaching'], ['storage', 'teaching']]);
  const evidence = async () => (await read()).flatMap(m => m.value.evidenceRefs).map(e => e.kind);
  expect(await evidence()).toContain('rebuttal');
  await teaching(2, 3, false);
  expect(await evidence()).toEqual(['interactive']);
  await mutateFactAccess(db, denial, { purpose: ['storage'] });
  expect(await evidence()).toEqual([]);
});

for (const damage of ['content', 'epoch', 'gap', 'retract'] as const) {
  studioPgTest('MAN-627 不延续异常授权链 ' + damage, async db => {
    const { host, attempt, read, teaching, background } = await fixture(db);
    await teaching(1, 1, true);
    await background(2, true);
    expect(await read()).toHaveLength(9);
    if (damage === 'content') {
      const original = await host.snapshot(tx => host.read(tx, 'storage').fact<JsonObject>(attempt, { mode: 'following' }));
      const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
      await write([{ kind: 'correct', id: attempt, expectedRev: 3 as Revision, data: { ...original.value, answers: {} } }], 1);
      await write([{ kind: 'correct', id: attempt, expectedRev: 4 as Revision, data: original.value }], 2);
      await db.query('UPDATE facts SET access_epoch=current_rev-1 WHERE learner_id=$1 AND id=$2', [studioLearner, attempt]);
    } else if (damage === 'epoch') await mutateFactAccess(db, attempt, { bumpEpoch: true });
    else if (damage === 'retract') await mutateFactAccess(db, attempt, { retract: true });
    else await db.query('DELETE FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=2', [studioLearner, attempt]);
    expect(await read()).toEqual([]);
  });
}
