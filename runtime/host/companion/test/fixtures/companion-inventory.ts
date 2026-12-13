import { expect } from 'vitest';
import { factId, type Db, type Revision } from '@mangekyo/kernel/host-api';
import { workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';
import { estimateBlockTokens } from '@mangekyo/module-companion/views/learner-context-assembler';
import { workbookAppealGradeId, workbookAppealGradeType } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { stableId, studioHost, studioLearner } from '../../../core/identity.ts';
import { createLearnerContextAssembler } from '../../../knowledge/learner-context.ts';
import { openLearningTools } from '../../learning-tools.ts';
import { recallLearnerMemory } from '../../../knowledge/learner-context.ts';
import { openWorkspaceTools } from '../../workspace-agent.ts';
import { loadStudioTestModules, studioTestCommands } from '../modules.ts';
import { mutateFactAccess, seedRubricAssessment, seedStudioFact } from './studio-pg.ts';

const id = (key: string) => factId(stableId('MAN-271', key));
const teaching = ['storage', 'teaching'];

export async function verifyCompanionInventory(db: Db) {
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 32 * 86400000).toISOString();
  const sessionId = id('session'), turn = id('turn');
  const host = studioHost(db);
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const seed = (key: string, type: string, value: unknown, use = teaching) =>
      seedStudioFact(tx, tick, id(key), type, value, use);
    await seed('goal', 'activity.studyGoal', { text: '完成一轮复习', status: 'active' });
    await seed('exam', 'plan.rule', { kind: 'exam', date: now.slice(0, 10), title: '期末考' });
    await seed('chem', 'activity.textMaterial', { title: '化学笔记', text: '离子守恒' });
    await seed('math', 'activity.textMaterial', { title: '数学复习大纲', text: '函数' });
    await seed('note', 'activity.organizerNote', { title: '地理笔记', markdown: '季风气候', source: null });
    await seed('linked', 'activity.organizerNote', {
      title: '关联私密笔记', markdown: '不应召回', source: { id: id('private'), title: '语文私密' },
    });
    await seed('private', 'activity.textMaterial', { title: '语文私密', text: '阅读理解' }, ['storage']);
    await seed('blocked', 'activity.textMaterial', { title: '英语未授权', text: '单词' });
    await seed('held', 'activity.textMaterial', { title: '物理暂不带入', text: '动量' });
    await seed('hold', 'companion.memoryHold', { target: id('held'), held: true }, ['storage']);
    for (const [key, answer] of [['turn', '电荷守恒'], ['here', '物料守恒'], ['past', '质子守恒']] as const) {
      await seed(key, 'activity.studyTurn', {
        sessionId: key === 'past' ? id('other') : sessionId, caseId: 'companion', parentId: null, answer, memoryVersion: 1,
        workspaceRevision: 'w1', allowBackgroundUnderstanding: true, model: 'm', baseUrl: 'http://127.0.0.1:4000/v1',
      }, [...teaching, 'background-research']);
      await seed(key + '-assertion', 'companion.memoryAssertion', {
        version: 2, kind: 'observation', text: '正在练习' + answer, scope: { kind: 'general' }, ttl: null,
        sticky: false, undo_token: id(key + '-undo'),
        evidence_refs: [{ id: id(key), rev: 1, accessEpoch: '0', anchor: 'message', excerpt: answer, direction: 'support' }],
      });
    }
  }));
  const modules = await loadStudioTestModules('activity', 'content', 'companion');
  const { send } = studioTestCommands(db, modules, 'man271', 'storage');
  const paperId = id('paper');
  await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: {
    title: '配套练习', materialId: id('chem'), savedAt: old,
    questions: [{ id: 'q', kind: 'numeric', prompt: '计算浓度', answer: 91827, tolerance: 0, unit: null, explanation: '私有解析' }],
  } });
  const enable = (key: string) => send('activity.setWorkspaceTeaching', key + '-use', { id: id(key), expectedRev: 1, enabled: true });
  await enable('paper');
  for (const key of ['first', 'second', 'third', 'overturned', 'hidden']) {
    await send('activity.submitWorkbookAttempt', key, {
      id: id(key), data: { paperId, requestId: id(key + 'req'), submittedAt: old, answers: { q: '83961' } },
    });
    if (key !== 'hidden') await enable(key);
  }
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const appealId = workbookAppealGradeId({ paperId, attemptId: id('overturned'), itemId: 'q' }, 2 as Revision);
    await seedStudioFact(tx, tick, appealId, workbookAppealGradeType, {
      paperId, attemptId: id('overturned'), itemId: 'q', attemptRev: 2, verdict: 'correct', resolvedAt: now,
      basis: {
        version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: String(tick),
        inputs: [
          { kind: 'fact', id: id('overturned'), rev: 2, mode: 'pinned', accessEpoch: '1' },
          { kind: 'fact', id: paperId, rev: 2, mode: 'pinned', accessEpoch: '1' },
        ],
      },
    }, teaching);
  }));
  const rubric = '内部评分依据';
  const written = id('written'), essay = id('essay');
  await send('activity.saveWorkbookPaper', 'written', { id: written, data: {
    title: '生物小测', materialId: null, savedAt: old,
    questions: [{ id: 'q', kind: 'rubric', prompt: '说明实验设计', rubricVersion: workbookRubricVersion, rubric, explanation: null }],
  } });
  await enable('written');
  await send('activity.submitWorkbookAttempt', 'essay', {
    id: essay, data: { paperId: written, requestId: id('essayreq'), submittedAt: old, answers: { q: '作答原文' } },
  });
  await enable('essay');
  await seedRubricAssessment(db, {
    paperId: written, paperRev: 2, attemptId: essay, attemptRev: 2, questionId: 'q', requestId: id('essayreq'),
    rubric, verdict: 'partial', evidence: ['作答原文'], errorStage: 'modeling', accessEpoch: '1',
  });
  const gradeIds = new Set<string>();
  const trackGrade = (grade: { slot: { derivationId: string } }) => { gradeIds.add(grade.slot.derivationId); };
  const maySend = (fact: { ref: { id: string } }) => fact.ref.id !== id('blocked');
  const assemble = (workspace = true) => host.snapshot(tx => createLearnerContextAssembler(tx, {
    companionRecall: { carePaused: false, workspace, sessionId, turnId: turn, maySend, trackGrade },
  }).assemble({
    surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], now, timeZone: 'Asia/Shanghai',
    recipientCheck: async fact => maySend(fact),
  }));
  const context = await assemble();
  const block = context.blocks.find(b => b.id === 'B3')!.renderedText;
  const profile = block.split('\n').find(line => line.includes('复习索引'))!;
  for (const text of ['完成一轮复习', '期末考', '化学1/3', '数学1/0含大纲', '地理1/0', '生物0/1']) expect(profile).toContain(text);
  expect(gradeIds.size).toBe(1);
  expect(estimateBlockTokens(profile)).toBeLessThanOrEqual(150);
  expect(profile).not.toMatch(/语文|物理|英语|91827|83961/);
  expect(JSON.stringify(await assemble(false))).not.toContain('复习索引');
  const memory = context.blocks.map(b => b.renderedText).join('\n');
  expect(memory).toMatch(/本轮提及.*电荷守恒/);
  expect(memory).toMatch(/当前会话.*物料守恒/);
  expect(memory).toMatch(/历史会话.*质子守恒/);
  const authorize = async () => {}, track = () => {};
  const workspace = openWorkspaceTools({ db, turn, prior: [], authorize, track, maySend, trackAssessment: trackGrade });
  const tools = openLearningTools({
    db, turn, workspace, authorize, track, maySend, manageBeliefs: false, trackRetention: () => {},
    authorizeRemote: async () => true, saveBelief: async () => '', onDelivered: () => {},
    readContext: async (intent, step) => (await recallLearnerMemory({
      db, owner: { kind: 'session', id: turn, step: String(step) }, scope: { preference: {}, links: [] },
      intent, maxBytes: 8192, maySend, authorize, sessionId, ownTurn: turn, trackGrade,
    }))?.bundle,
  });
  let step = 0;
  const call = (name: 'read_context' | 'search_learning', args: Record<string, string>) => tools.execute(name, args, {
    step: ++step, handles: {}, receiveImage: () => {}, priorRead: Promise.resolve(),
  });
  for (const result of [await call('search_learning', { subject: '全部' }), await call('read_context', { intent: 'history' })]) {
    expect(result).toMatchObject({ ok: true });
    const text = JSON.stringify(result);
    expect(text).toContain('化学笔记');
    expect(text).toContain('数学复习大纲');
    expect(text).toContain('地理笔记');
    expect(text).not.toContain('关联私密笔记');
    expect(text.match(/第1题答错/g)).toHaveLength(3);
    expect(text).toContain('第1题部分正确·概念与建模');
    expect(text).not.toMatch(/作答原文|内部评分依据|语文私密|物理暂不带入|英语未授权|91827|83961|私有解析/);
    expect(text).not.toContain(id('hidden'));
    expect(text).not.toContain(id('overturned'));
  }
  expect(JSON.stringify(await call('search_learning', { subject: '化学' }))).not.toContain('数学复习大纲');
  await mutateFactAccess(db, [id('chem'), written], { purpose: ['storage'], bumpEpoch: true });
  expect(JSON.stringify(await assemble())).not.toMatch(/化学1\/3|生物0\/1/);
  expect(await call('search_learning', { subject: '化学' })).toMatchObject({ ok: true, data: { results: [] } });
  expect(JSON.stringify(await call('read_context', { intent: 'history' }))).not.toMatch(/化学笔记|配套练习|生物小测/);
}
