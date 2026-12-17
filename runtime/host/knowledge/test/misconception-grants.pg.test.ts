import { expect } from 'vitest';
import {
  commandId, eraseOriginal, factId, listLiveFactRows, type Db, type JsonObject, type Revision,
} from '@mangekyo/kernel/host-api';
import { contribution, contributionId, misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { mutateFactAccess, seedRubricAssessment, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { readCurrentLearningObject } from '../current-learning-object.ts';
import { openStudioRetrieval } from '../studio-retrieval.ts';
import { readMisconceptions } from '../misconceptions.ts';

const id = (key: string) => factId(stableId('MAN-627', key));
const research = 'background-research';

async function fixture(db: Db) {
  const modules = await loadStudioTestModules('activity', 'companion', 'learner');
  const workbook = openWorkbook(db, modules[0]);
  const host = studioHost(db);
  const run = host.boundHandler(modules, createStudioCommandHooks());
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
  return { host, workbook, run, concepts, paper, submit, attempt, pointers, read, teaching, background };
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
  expect(await read('teaching', original[0]!.id).then(items => items.flatMap(m => m.value.sourceRefs))).toHaveLength(15);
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
  const { host, run, workbook, paper, concepts, attempt, pointers, read, teaching } = await fixture(db);
  await teaching(1, 1, true);
  const selection = { kind: 'attempt' as const, id: attempt, rev: 2 };
  const current = await host.snapshot(tx => readCurrentLearningObject(tx, selection, () => true));
  const turn = (key: string, itemId?: string, rev = 2, extra: JsonObject = {}) => run({
    type: 'activity.submitTurn', purpose: 'teaching', requestId: key, input: { id: id(key), data: {
      caseId: 'companion', sessionId: id(key), parentId: null, answer: '第 3 题', allowBackgroundUnderstanding: true,
      currentObject: { ...selection, rev, basisDigest: current!.basisDigest, ...(itemId && { itemId }) },
      model: 'test', baseUrl: 'http://127.0.0.1:9/v1', ...extra,
    } },
  });
  await turn('whole');
  await expect(turn('turn-only', 'q3', 2, { turnOnly: true })).rejects.toThrow();
  await expect(turn('empty', 'q3', 2, { answer: '' })).rejects.toThrow();
  await turn('mismatch', 'q3', 1);
  await turn('unknown', 'q0');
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
  await run({ type: 'learner.declareCognitiveRebuttal', purpose: 'storage', requestId: 'rebuttal', input: {
    id: id('rebuttal'), teach: true, data: {
      kind: 'execution_slip', conceptId: concepts[3]!, targetSubmissionId: attempt, declaredAt: new Date().toISOString(),
    },
  } });
  await teaching(2, 2, false);
  expect(await read()).toEqual([]);
  await teaching(3, 3, true);
  const refs = (await read()).flatMap(m => m.value.evidenceRefs);
  expect(refs.filter(e => e.kind === 'correction' && e.direction === 'contradict')).toHaveLength(2);
  expect(refs.filter(e => e.kind === 'rebuttal')).toHaveLength(1);
});

studioPgTest('MAN-627 待批题收到新判分后沿用原题位指针', async db => {
  const { workbook, pointers, read, concepts } = await fixture(db);
  const rubric = '列出推导过程';
  const paper = await workbook.save({
    requestId: 'essay-627', title: '推导', questions: [{ kind: 'rubric', prompt: '说明理由', rubric, conceptIds: [concepts[1]] }],
  });
  const result = await workbook.submit(paper.id, { requestId: 'essay-answer', answers: { q1: 'x=1' }, assessmentConsent: [] });
  const attemptId = factId(result.attempts[0]!.id);
  const original = await pointers();
  expect(original).toHaveLength(17);
  await workbook.setTeaching(paper.id, attemptId, { paperRev: 1, attemptRev: 1, enabled: true });
  expect(await read()).toEqual([]);
  const derivationId = await seedRubricAssessment(db, {
    paperId: factId(paper.id), attemptId, questionId: 'q1', rubric, verdict: 'partial', evidence: ['x=1'],
    paperRev: 2, attemptRev: 2, accessEpoch: '1', mode: 'following',
  });
  expect((await read()).flatMap(m => m.value.sourceRefs)).toMatchObject([{ id: attemptId, itemId: 'q1', derivationId }]);
  expect(await pointers()).toEqual(original);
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
    } else if (damage === 'epoch') await mutateFactAccess(db, attempt, { bumpEpoch: true });
    else if (damage === 'retract') await mutateFactAccess(db, attempt, { retract: true });
    else await db.query('DELETE FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=2', [studioLearner, attempt]);
    expect(await read()).toEqual([]);
  });
}
