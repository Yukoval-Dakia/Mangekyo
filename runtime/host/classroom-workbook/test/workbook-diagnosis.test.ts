import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel/host-api';
import type { KnowledgeGraphNodeDraft } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { displayPaperItems, mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openWorkspaceTools } from '../../companion/workspace-agent.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openWorkbook } from '../workbook.ts';
import { readWorkbookDiagnosis, resolveDiagnosisConcepts } from '../workbook-diagnosis.ts';

const id = (key: string) => factId(stableId('MAN-322', key));

it('合并直绑与题库概念，按授权节点取交集，历史边去重时保留各题版', async () => {
  const node = (title: string): KnowledgeGraphNodeDraft => ({
    id: id(title), title, rev: 1 as Revision, factType: 'content.asset', entityKind: 'concept', aliases: [], summary: null,
    counts: { questions: 0, textbooks: 0, notes: 0, externalBlocks: 0 }, questions: [], textbooks: [], sources: [],
  });
  const edge = (q: string, rev: number, concept: string) => ({
    questionId: id(q), questionRev: rev as Revision, conceptId: id(concept),
    edgeRef: { id: id(q + rev + concept), rev: 1 as Revision, type: 'content.knowledgeEdge' },
  });
  const current = edge('本题', 1, '速度');
  const history = [edge('旧题', 1, '速度'), edge('旧题', 2, '速度'), edge('另一题', 1, '加速度')];
  const graph = {
    nodes: ['速度', '加速度', '动能'].map(node),
    questionConceptLinks: [current, ...history, { ...current }, edge('本题', 2, '动能'), edge('其他题', 1, '不可见')],
  };
  const reader = { async fact(): Promise<never> { throw new Error('精确题版不应触发扩权匹配'); } };
  const scope = await resolveDiagnosisConcepts(reader, graph, [
    { sourceQuestionRef: { id: id('本题'), rev: 1 as Revision }, conceptIds: [id('加速度'), id('不可见')] },
    { conceptIds: [id('加速度')] },
  ]);
  expect(scope.conceptIds).toEqual([id('速度'), id('加速度')].sort());
  expect(scope.concepts).toEqual(new Map([[id('速度'), '速度'], [id('加速度'), '加速度']]));
  expect(scope.links).toEqual([current, ...history]);
});

it('综合卷只诊断可见的直绑概念，合并同概念题库历史并在撤权后停止投影', { timeout: 30_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const [activity] = await loadStudioTestModules('activity');
    const workbook = openWorkbook(db, activity);
    const { send, sendAs } = studioTestCommands(db, [activity], 'MAN-322', 'storage');
    const grant = (key: string) => send('activity.setWorkspaceTeaching', key, { id: key, expectedRev: 1, enabled: true });
    const physics = id('力学'), chemistry = id('离子'), hidden = id('仅存储'), missing = id('不存在');
    const bank = id('题库题');
    const prompt = '合力指向哪里？';
    await send('activity.saveWorkspaceEntry', 'physics', {
      id: physics, entry: { kind: 'concept', title: '力学', body: '力的合成' }, basis: [],
    }, 'teaching');
    const question = (body: string, expectedRev?: number) => sendAs('activity.saveWorkspaceEntry', body, {
      id: bank, ...(expectedRev && { expectedRev }), entry: { kind: 'question', title: '合力', body, answer: '左', links: [physics] },
      basis: [{ id: physics, rev: 1, epoch: '0' }],
    }, 'companion', 'teaching');
    await question(prompt);
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const [key, title] of [[chemistry, '离子'], [hidden, '保密概念']] as const) {
        await seedStudioFact(tx, tick, key, 'content.asset', {
          kind: 'concept', title, blocks: [{ id: 'summary', parentId: null, body: { kind: 'text', text: title } }],
        }, key === hidden ? ['storage'] : ['storage', 'teaching']);
      }
    }));
    const submit = async (title: string, questions: object[], answers: Record<string, string>) => {
      const paper = await workbook.save({ requestId: id(title), title, questions });
      await grant(paper.id);
      await displayPaperItems(workbook, factId(paper.id), 2, Object.keys(answers));
      const result = await workbook.submit(paper.id, { requestId: id(title + '交卷'), paperRev: 2, answers });
      const attempt = result.attempts[0]!;
      await grant(attempt.id);
      return attempt.id;
    };
    const prior = await submit('题库卷', [
      { kind: 'exact', prompt, answers: ['左'], sourceQuestionRef: { id: bank, rev: 1 } },
    ], { q1: '左' });
    const current = await submit('物化综合卷', [
      { kind: 'exact', prompt: '力的单位？', answers: ['牛顿'], conceptIds: [hidden, missing, physics] },
      { kind: 'exact', prompt: '钠离子带什么电荷？', answers: ['正'], conceptIds: [chemistry] },
    ], { q1: '焦耳', q2: '负' });
    const diagnose = (...denied: string[]) => host.snapshot(tx => readWorkbookDiagnosis(tx, current, {
      maySend: fact => !denied.includes(fact.ref.id), track() {},
    }));
    const both = await diagnose();
    expect(both?.concept_history).toMatchObject({
      state: 'observed', concepts: expect.arrayContaining([
        { conceptId: physics, title: '力学', recentAttempts: [
          expect.objectContaining({ submissionId: current, outcome: 'incorrect' }),
          expect.objectContaining({ submissionId: prior, outcome: 'correct' }),
        ] },
        { conceptId: chemistry, title: '离子', recentAttempts: [expect.objectContaining({ submissionId: current })] },
      ]),
    });
    expect(both?.mastery).toMatchObject({ state: 'observed', concepts: expect.arrayContaining([
      expect.objectContaining({ conceptId: physics, independentCount: 2 }),
      expect.objectContaining({ conceptId: chemistry, independentCount: 1 }),
    ]) });
    expect(both?.retention).toEqual({ state: 'unknown', reason: 'no-retention-forecast', conceptIds: [physics, chemistry].sort() });
    for (const secret of [hidden, missing, '保密概念']) expect(JSON.stringify(both)).not.toContain(secret);

    const tools = openWorkspaceTools({
      db, turn: id('诊断'), prior: [], authorize: async () => {}, track() {}, maySend: fact => fact.ref.id !== chemistry,
    });
    const opened = await tools.execute('open_learning', { refs: current, lens: 'diagnose' }, 1);
    expect(JSON.parse(opened)).toMatchObject({ ok: true, items: [{
      concept_history: { concepts: [{ conceptId: physics }] },
      mastery: { concepts: [{ conceptId: physics, independentCount: 2 }] },
      retention: { conceptIds: [physics] },
    }] });
    for (const secret of [hidden, missing, chemistry]) expect(opened).not.toContain(secret);
    const onlyCurrent = { concepts: expect.arrayContaining([
      expect.objectContaining({ conceptId: physics, recentAttempts: [expect.objectContaining({ submissionId: current })] }),
    ]) };
    expect((await diagnose(bank))?.concept_history).toMatchObject(onlyCurrent);
    await question('向左的力更大时合力指向哪里？', 1);
    expect((await diagnose())?.concept_history).toMatchObject(onlyCurrent);
    await mutateFactAccess(db, [physics, chemistry], { purpose: ['storage'], bumpEpoch: true });
    const none = await diagnose();
    const unknown = { state: 'unknown', reason: 'no-linked-concepts' };
    expect(none).toMatchObject({ concept_history: unknown, mastery: unknown, retention: unknown });
    for (const key of [physics, chemistry, hidden, missing]) expect(JSON.stringify(none)).not.toContain(key);
  }, { postgres: Boolean(testDatabaseUrl) });
});
