import { factId, learnerId, stableId, type FactId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { expect, it, vi } from 'vitest';
import { createKnowledgeEdgeCommand, knowledgeEdgeType, walkKnowledgeEdges, workspaceEntryType } from './knowledge-edge.ts';
import { readAuthorizedKnowledgeGraph } from './knowledge-graph-overview.ts';

const learner = learnerId(stableId('graph', 'learner'));
const tx = { learner, query: async () => { throw new Error('意外查询'); } };
const use = (name: string) => ({ id: factId(stableId('graph', name)), rev: 1 as Revision, accessEpoch: '3' as Tick });
const concept = (name: string) => ({ kind: 'concept', sourceUse: use(name) } as const);
const question = (name: string) => ({ kind: 'question', sourceUse: use(name) } as const);
const facts = new Map<FactId, FactSnapshot>();
function add(name: string, value: FactSnapshot['value'], type = workspaceEntryType) {
  const { id, rev, accessEpoch } = use(name);
  facts.set(id, { ref: { id, rev, learner }, type, value, accessEpoch, purpose: ['storage'] });
  return id;
}
const relation = (a: string, b: string) => ({
  kind: 'related_to', from: concept(a), to: concept(b), sourceUses: [use(a), use(b)], scope: '力学',
});
for (const title of ['A', 'B', 'C', 'D']) add(title, { kind: 'concept', title });
const edges = ['AB', 'CA', 'CD', 'BD'].map(name => add(name, relation(name[0]!, name[1]!), knowledgeEdgeType));
const access = {
  learner, purpose: 'storage', recipient: 'learner', isUnavailable: () => false,
  read: { fact: async (id: FactId) => facts.get(id)! },
  reopenLegacyQuestion: async () => true,
};
vi.mock('@mangekyo/kernel', async original => ({
  ...await original<object>(),
  listLiveFactRows: async () => Array.from(facts.values(), ({ ref, type, value }) => ({ id: ref.id, type, data: value })),
  listPendingProposals: async () => ({ rows: [{
    type: createKnowledgeEdgeCommand, id: 'proposal', created_tick: '1', input: { id: use('AD').id, edge: relation('A', 'D') },
  }] }),
}));

it('按候选边顺序保留首条最短路径，唯一模式剔除同层歧义，方向限制贯穿两跳', async () => {
  const input = { root: concept('A'), edgeIds: [...edges, edges[0]!], mode: 'pinned', hops: 2 } as const;
  const walk = async (direction: 'inbound' | 'outbound' | 'both', uniquePaths = false) => {
    const { paths } = await walkKnowledgeEdges(access, { ...input, direction, uniquePaths });
    return paths.map(step => step.trail.map(({ edge }) => edge.id));
  };
  const [ab, ca, cd, bd] = edges;
  expect(await walk('both')).toEqual([[ab], [ca], [ca, cd]]);
  expect(await walk('both', true)).toEqual([[ab], [ca]]);
  expect(await walk('inbound')).toEqual([[ca]]);
  expect(await walk('outbound')).toEqual([[ab], [ab, bd]]);
});

it('变式只继承母题的直接概念，去重并保留依据，复验失败的外源不计数', async () => {
  add('base', { kind: 'question', links: [use('A').id] });
  for (const [from, to] of [['v1', 'base'], ['v2', 'v1']] as const) {
    add(from, { kind: 'question' });
    add(from + to, {
      kind: 'variant_of', from: question(from), to: question(to), sourceUses: [use(from), use(to)], scope: '力学',
      variant: { familyId: 'variants', preserved: ['目标'], changed: ['数据'], spoilsNext: 'none' },
    }, knowledgeEdgeType);
  }
  add('v1A', { ...relation('v1', 'A'), from: question('v1'), kind: 'supports' }, knowledgeEdgeType);
  const external = add('source', { kind: 'external' }, 'capture.source');
  add('sourceA', { ...relation('source', 'A'), from: { kind: 'note', sourceUse: use('source') } }, knowledgeEdgeType);
  add('intake', { materialId: use('intake').id }, 'activity.intakeDocument');
  add('intakeA', { ...relation('intake', 'A'), from: { kind: 'source', sourceUse: use('intake') } }, knowledgeEdgeType);
  let checks = 0;
  const graph = await readAuthorizedKnowledgeGraph(tx, { ...access, verifyFact: async f => f.ref.id !== external || ++checks === 1 });
  expect(checks).toBe(2);
  expect(graph.nodes[0]).toMatchObject({ title: 'A', counts: { questions: 2, notes: 1, externalBlocks: 0 } });
  expect(graph.nodes[0]?.questions.map(q => q.id)).toEqual(expect.arrayContaining([use('base').id, use('v1').id]));
  expect(graph.nodes[0]?.sources).toMatchObject([{ id: use('intake').id }]);
  expect(graph.questionConceptLinks.map(link => [link.questionId, link.edgeRef.id])).toEqual([
    [use('base').id, use('base').id], [use('v1').id, use('v1base').id],
  ]);
  expect(graph.pendingProposals.map(p => p.summary)).toEqual(['A 与 D（相关）']);
});
it('MAN-307 直接依据中的原件与笔记进入侧栏，与知识边去重并排除未获授权的外源', async () => {
  const material = add('direct-original', { title: '原卷' }, 'activity.textMaterial');
  const note = add('direct-note', { title: '课堂笔记' }, 'activity.organizerNote');
  const denied = add('direct-external', { kind: 'external' }, 'capture.source');
  const id = add('direct', {
    kind: 'concept', title: '动量', blocks: [],
    basis: [material, note, denied].map(key => ({ id: key, rev: 1, epoch: '3', type: facts.get(key)!.type })),
  }, 'content.asset');
  add('direct-note-edge', {
    ...relation('direct-note', 'direct'), from: { kind: 'note', sourceUse: use('direct-note') },
  }, knowledgeEdgeType);
  const graph = await readAuthorizedKnowledgeGraph(tx, {
    ...access, purpose: 'teaching', evolutionEvidence: true, verifyFact: async fact => fact.ref.id !== denied,
  });
  const node = graph.nodes.find(item => item.id === id);
  expect(node?.counts).toMatchObject({ notes: 2, externalBlocks: 0, textbooks: 0 });
  expect(node?.sources.map(item => item.id)).toEqual([note, material]);
  expect(graph.evolutionLinks?.get(id)?.map(link => link.resource.id)).toEqual([note, material]);
});
