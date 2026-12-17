import { expect } from 'vitest';
import {
  commandId, eraseOriginal, factId, listLiveFactRows, readLearnerClock, type Db, type JsonObject, type Revision,
} from '@mangekyo/kernel/host-api';
import { projectPreSubmitPitfalls } from '@mangekyo/module-learner/views/pre-submit-pitfalls';
import { busWitnessOf } from '@mangekyo/module-activity/views/pre-submit-revision';
import { contribution, contributionId, misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { mutateFactAccess, seedRubricAssessment, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { readCurrentLearningObject, verifyTurnUses } from '../current-learning-object.ts';
import { openStudioRetrieval } from '../studio-retrieval.ts';
import { diagnosisCrystals, misconceptionWitnesses, readMisconceptions, reviewMisconceptions } from '../misconceptions.ts';
import { readElasticSediments } from '../textbook-sediments.ts';
import { buildPreSubmitPitfallRule } from '../workbook-pre-submit.ts';
import { createStudioPreSubmitAuthority } from '../../research/faculty-signals.ts';

const id = (key: string) => factId(stableId('MAN-627', key));
const research = 'background-research';

async function seedPhotos(db: Db, paperId: string, items: string[]) {
  const questionAttachments: Record<string, { originalId: string; rev: number }[]> = {};
  await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const itemId of items) {
      const scope = itemId === 'q1' ? 'once' : 'inherit';
      const originalId = id(itemId);
      await seedStudioFact(tx, tick, originalId, 'capture.source', {
        kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: new Date().toISOString(),
        unit: { kind: 'capture', title: '作答照片', blocks: [] },
        originals: [{ blobRef: originalId, name: 'a.png', mediaType: 'image/png', size: 12, sha256: 'c'.repeat(64) }],
        workbookAttachment: { paperId, itemId, scope },
      }, ['storage', 'workbook-assessment', ...(scope === 'once' ? [] : [research])]);
      questionAttachments[itemId] = [{ originalId, rev: 1 }];
    }
  }));
  return questionAttachments;
}

async function fixture(db: Db, photos = false) {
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
  const questionAttachments = photos ? await seedPhotos(db, paper.id, ['q1', 'q2']) : undefined;
  const submit = (requestId: string) => workbook.submit(paper.id, { requestId, answers, ...(photos && { questionAttachments }) });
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

studioPgTest('MAN-627 待批题收到新判分后沿用原题位指针', async db => {
  const { host, run, workbook, pointers, read, concepts } = await fixture(db);
  const rubric = '列出推导过程';
  const paper = await workbook.save({
    requestId: 'essay-627', title: '推导', questions: [{ kind: 'rubric', prompt: '说明理由', rubric, conceptIds: [concepts[1]] }],
  });
  const questionAttachments = await seedPhotos(db, paper.id, ['q1']);
  const result = await workbook.submit(paper.id, {
    requestId: 'essay-answer', answers: { q1: 'x=1' }, assessmentConsent: [], questionAttachments,
  });
  const attemptId = factId(result.attempts[0]!.id);
  const original = await pointers();
  expect(original).toHaveLength(17);
  await workbook.setTeaching(paper.id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  expect(await read()).toEqual([]);
  const derivationId = await seedRubricAssessment(db, {
    extraInputs: [{ id: id('q1'), rev: 1, accessEpoch: '0' }],
    paperId: factId(paper.id), attemptId, questionId: 'q1', rubric, verdict: 'partial', evidence: ['x=1'],
    paperRev: 2, attemptRev: 2, accessEpoch: '1', mode: 'following', errorStage: 'execution',
  });
  expect((await read()).flatMap(m => m.value.sourceRefs)).toMatchObject([{ id: attemptId, itemId: 'q1', derivationId }]);
  await host.snapshot(async tx => {
    const scope = { learner: studioLearner, purpose: 'teaching', recipient: 'learner' };
    const authority = createStudioPreSubmitAuthority(db);
    const [candidate] = await authority.loadRules!(tx, scope, factId(paper.id));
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

studioPgTest('MAN-627 两份已授权历史卷的同概念错步触发交卷前提醒', async db => {
  const { host, workbook, concepts, run, paper } = await fixture(db);
  const conceptId = concepts[1]!;
  const rubric = '列出步骤';
  await run({ type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'grant-current',
    input: { id: paper.id, expectedRev: 1, enabled: true, use: 'teaching' } });
  for (const key of ['history-a', 'history-b']) {
    const prior = await workbook.save({ requestId: key, title: key,
      questions: [{ kind: 'rubric', prompt: key, rubric, conceptIds: [conceptId] }] });
    const answer = await workbook.submit(prior.id, { requestId: key + '-answer', answers: { q1: 'x=1' }, assessmentConsent: [] });
    const attemptId = factId(answer.attempts[0]!.id);
    await workbook.setTeaching(prior.id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
    await seedRubricAssessment(db, {
      paperId: factId(prior.id), attemptId, questionId: 'q1', rubric, verdict: 'incorrect', evidence: ['x=1'],
      paperRev: 2, attemptRev: 2, accessEpoch: '1', mode: 'following', errorStage: 'execution',
    });
  }
  await host.snapshot(async tx => {
    const scope = { learner: studioLearner, purpose: 'teaching', recipient: 'learner' };
    const open = (key: string) => host.read(tx, scope.purpose).fact(factId(key), { mode: 'following' });
    const [candidate] = await createStudioPreSubmitAuthority(db).loadRules!(tx, scope, factId(paper.id));
    const rule = await buildPreSubmitPitfallRule(tx, scope, () => true, candidate!);
    const history = rule!.basis.filter(w => w.type === 'activity.workbookAttempt').map(submission => ({ submission, itemId: 'q1' }));
    const concept = busWitnessOf(await open(conceptId));
    const observedThrough = await readLearnerClock(tx);
    const asOfAt = new Date().toISOString();
    const reminders = await projectPreSubmitPitfalls({
      scope, reopen: (_, ref) => open(ref.id),
      openPaper: async (_, ref) => ({ ref, basis: [concept], items: [{ itemId: 'q1', number: 1, conceptIds: [conceptId] }] }),
      async openItem(_, { submission, itemId }) {
        const attempt = (await open(submission.id)).value as JsonObject;
        const activity = busWitnessOf(await open(String(attempt.paperId)));
        return {
          submission, itemId, activity, source: { ref: activity, itemId }, grade: submission, admittedAt: observedThrough,
          basis: [activity], evaluation: { ref: submission, concept, basis: [] },
          event: {
            ref: submission.id, rev: submission.rev, occurred_at: String(attempt.submittedAt), concept_ids: [conceptId],
            item_novelty: 'same', outcome: 'incorrect', help_level: 'independent', error_stage: 'execution', claim_ids: [],
          },
        };
      },
    }, { paper: busWitnessOf(await open(paper.id)), asOfAt, observedThrough, history, rules: [rule!] });
    expect(reminders).toMatchObject([{ anchors: [{ itemId: 'q1', number: 1 }] }]);
  });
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

studioPgTest('MAN-627 图片按评定授权核验，不向教学或教研传递单次或继承附件', async db => {
  const { host, teaching, background, run, paper, read } = await fixture(db, true);
  await teaching(1, 1, true);
  await background(2, true);
  await run({ type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'grant-photo-paper',
    input: { id: paper.id, expectedRev: 2, enabled: true, use: research } });
  const check = async (count: number) => {
    for (const use of ['teaching', research] as const) {
      const items = await read(use);
      expect(items.flatMap(m => m.value.sourceRefs)).toHaveLength(count);
      expect(items.flatMap(m => misconceptionWitnesses(m, use)).some(f => f.type === 'capture.source')).toBe(false);
    }
  };
  await check(16);
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, id('hold-photo'), 'companion.memoryHold', { target: id('q1'), held: true }, ['storage'])));
  await check(14);
  await mutateFactAccess(db, id('q2'), { retract: true });
  await check(12);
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
