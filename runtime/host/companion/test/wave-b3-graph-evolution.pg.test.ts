import { describe, expect } from 'vitest';
import { findToolsSpec, ToolRegistry } from '@mangekyo/executor-agent-platform';
import { commandStorageRead } from '@mangekyo/kernel';
import {
  commandId, createCommandReadContext, factId, readFactRevHistory, readFactsWithRevs, readProposalById,
  type Db, type FactId, type Revision,
} from '@mangekyo/kernel/host-api';
import { KnowledgeEdgeCycleError } from '@mangekyo/module-content/views/knowledge-edge';
import { openPendingGraphProposal } from '@mangekyo/module-content/views/knowledge-graph-overview';
import {
  questionMetaDraftId, questionMetaDraftType, questionStateId, questionStateType,
} from '@mangekyo/module-content/views/question-state';
import { openKnowledgeEntity } from '@mangekyo/module-content/views/knowledge-entity';
import {
  decideGraphEvolutionProposal, executeEvolveGraph, executeRefreshLivingSlots, executeSaveEdge,
  openGraphEvolutionTools, readGraphAdjacency, readLivingSlot, undoEdgeWrite, type GraphEvolutionScope,
} from '../graph-evolution.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import {
  checkHostPrerequisiteDag, classifyDecisionError, collectGraphProposalIds, loadGraphRefusalState,
  verifyGraphProposalAdmission,
} from '../../core/decisions.ts';
import { createExternalSourceReader } from '../../core/external-source-host.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openRelationReview } from '../../knowledge/organizer-relations.ts';
import { createKnowledgeGraphAccess } from '../../knowledge/source-read.ts';
import { readAiActivity } from '../../research/ai-activity.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import {
  conceptAsset, eraseStudioFact, expectNoLeaks, knowledgeEdge, lockedWrite as write, mapIds, mutateFactAccess,
  seedFactRows, seedStudioFact, simpleQuestionAsset, studioPgTest, type StudioFactSeed,
} from './fixtures/studio-pg.ts';

const teaching = ['storage', 'teaching'];
const storage = ['storage'];

const graphIds = <const K extends readonly string[]>(prefix: string, keys: K) =>
  mapIds(keys, key => factId(stableId(`${prefix}-${key}`)));

const seedGraph = (db: Db, rows: StudioFactSeed[]) =>
  write(db, (tx, tick) => seedFactRows(tx, tick, rows));

const concept = (id: FactId, title: string, purpose = teaching, author = 'learner'): StudioFactSeed =>
  [id, 'content.asset', conceptAsset(title, { aliases: [], merged_into: null }), purpose, { author }];

const conceptLink = (kind: string, from: FactId, to: FactId, scope: string) =>
  knowledgeEdge(kind, 'concept', from, 'concept', to, { scope });

async function questionFacts(questionId: FactId, title: string): Promise<StudioFactSeed[]> {
  const state = { questionId, restrictions: [], last: null, recheck: 0 };
  return [
    [questionId, 'content.asset', simpleQuestionAsset(title), teaching],
    [await questionStateId(questionId), questionStateType, state, teaching],
  ];
}

const sticky = { sticky: true, author: 'learner' };

function stickyDraft(draftId: FactId, id: FactId, term: string, scope: string, source = id): StudioFactSeed {
  const basis = [...new Set([id, source])].map(id => ({ id, rev: 1, epoch: '0', type: 'content.asset' }));
  const tags = [{ kind: 'target_skill', term, scope, source_ref: source }];
  return [draftId, questionMetaDraftType, {
    id, expectedRev: 1, sticky: true, basis, append_metadata: { tags, solutions: [] },
  }, teaching, sticky];
}

const makeScope = (turn: string, extra: Partial<GraphEvolutionScope> = {}): GraphEvolutionScope => ({
  turn,
  maySend: () => true,
  authorize: async () => {},
  ...extra,
});

type GraphResult = Awaited<ReturnType<typeof executeSaveEdge>>;

function proposalId(result: GraphResult): string {
  expect(result).toMatchObject({ ok: true, data: { status: 'proposed', proposalId: expect.any(String) } });
  return (result as { data: { proposalId: string } }).data.proposalId;
}

const acceptEdge = async (db: Db, result: GraphResult) =>
  savedEdgeId(await decideGraphEvolutionProposal(db, proposalId(result), 'accept'));

async function acceptMerge(db: Db, turn: string, step: number, id: FactId, into: FactId) {
  const proposal = await executeEvolveGraph(db, makeScope(turn), {
    action: 'merge', id, expectedRev: 1, into, targetRev: 1,
  }, step);
  await decideGraphEvolutionProposal(db, proposalId(proposal), 'accept', {
    targetIds: [id, into], targetRevisions: [1, 1],
  });
}

const readExplanations = (db: Db, conceptId: FactId, edgeId: FactId) =>
  readGraphAdjacency(db, {
    conceptId, hops: 1, direction: 'both', edgeKinds: ['explains'],
  }, { edgeHistoryIds: [edgeId] });

const savedEdgeId = (data: unknown): FactId => {
  const row = data as { ref?: { fact?: { id?: string } } };
  return factId(String(row?.ref?.fact?.id ?? ''));
};

const blockRef = (id: FactId, rev: number, type: string, blockId: string) =>
  JSON.stringify({ v: 1, fact: { id, rev, type }, anchor: { kind: 'block', blockId } });

const refusalData = (targetIds: readonly string[], intentKey = 'save_edge') => ({
  version: 1, action: 'remember', category: 'refusal', authority: 'directive', origin: 'learner',
  scope: { kind: 'general' }, evidence_refs: [], supersedes: null, sticky: true,
  text: '暂停此概念图谱变动', valid_until: null,
  refusal: {
    goal: 'knowledge_graph', intent_key: intentKey,
    reopen_condition: { kind: 'learner_request' }, target_ids: targetIds,
  },
});

const textbookPageData = (title: string, blocks: { id: string; text: string }[]) => ({
  title, basis: [],
  blocks: blocks.map(b => ({ id: b.id, parentId: null, body: { kind: 'text', text: b.text } })),
});

describe('MAN-633 Wave B-3 graph evolution & living-slot refresh', () => {
  studioPgTest('save_edge 支持块级 explains、合法 motifBridge、withdraw、三色自治与隔离边界', async db => {
    const [content, companion] = await loadStudioTestModules('content', 'companion');
    const cmds = studioTestCommands(db, [content, companion], 'b3-save-edge', 'storage');
    const [conceptA, conceptB, archetypeC, pageId, questionId] = graphIds('b3', ['cA', 'cB', 'archC', 'page', 'q1']);
    const [heldId, storageOnlyId, curiosityId, turnOnlyId] = graphIds('b3', ['held', 'priv', 'curious', 'turnonly']);
    await seedGraph(db, [
      concept(conceptA, '动量守恒'),
      concept(conceptB, '角动量守恒'),
      [archetypeC, 'content.asset', {
        kind: 'archetype', title: '对称与不变量', aliases: [], blocks: [], merged_into: null,
      }, teaching],
      [pageId, 'content.textbookPage', textbookPageData('力学第一章', [
        { id: 'b-intro', text: '外力合为零时总动量不变。' },
        { id: 'b-example', text: '碰撞例题与推导。' },
      ]), teaching],
      ...await questionFacts(questionId, '弹性碰撞题'),
      concept(heldId, '暂缓概念'),
      concept(storageOnlyId, '仅存储概念', storage),
      concept(curiosityId, '旷野概念', [...teaching, 'curiosity']),
      concept(turnOnlyId, '仅本轮概念', [...teaching, 'turn-only']),
    ]);
    await cmds.send('companion.setMemoryHold', 'hold-c', { target: heldId, held: true });

    // 1) Invalid block anchor rejected
    const badBlock = await executeSaveEdge(db, makeScope('b3-bad-block'), {
      kind: 'explains', from: blockRef(pageId, 1, 'content.textbookPage', 'missing-blk'),
      to: conceptA, scope: '不存在块',
    }, 1);
    expect(badBlock.ok).toBe(false);

    // 2) Explicitly authorized reversible block-level explains -> Green L1 with undo_token
    const l1 = await executeSaveEdge(db, makeScope('b3-l1', { allowDirectReversibleCreate: true }), {
      kind: 'explains', from: blockRef(pageId, 1, 'content.textbookPage', 'b-intro'),
      to: conceptA, scope: '引言块解释动量守恒',
    }, 1);
    expect(l1).toMatchObject({ ok: true });
    const l1Data = l1.ok ? (l1.data as Record<string, unknown>) : {};
    expect(l1Data.status).toBe('saved');
    expect(typeof l1Data.undo_token).toBe('string');
    const l1EdgeId = savedEdgeId(l1Data);

    const adj1 = await readExplanations(db, conceptA, l1EdgeId);
    expect(adj1.graph?.edges.some(e => e.id === l1EdgeId && e.fromBlockId === 'b-intro')).toBe(true);

    // 3) Overwriting an existing edge is forced to Yellow L2 even when allowDirectReversibleCreate=true
    const overwrite = await executeSaveEdge(db, makeScope('b3-dup', { allowDirectReversibleCreate: true }), {
      kind: 'explains', from: blockRef(pageId, 1, 'content.textbookPage', 'b-intro'),
      to: conceptA, scope: '覆写同一块边',
    }, 2);
    proposalId(overwrite);

    // 4) Undo L1 edge removes active edge while preserving revision history
    await undoEdgeWrite(db, l1EdgeId, String(l1Data.undo_token));
    const adjAfterUndo = await readExplanations(db, conceptA, l1EdgeId);
    expect(adjAfterUndo.graph?.edges.some(e => e.id === l1EdgeId)).toBe(false);
    expect(adjAfterUndo.history.length).toBeGreaterThanOrEqual(2);

    // 5) Block-level explains L2 proposal -> accept -> save_edge(action=withdraw) -> accept
    const propExplains = await executeSaveEdge(db, makeScope('b3-l2-explains'), {
      kind: 'explains', from: pageId, fromBlockId: 'b-example', to: conceptA, scope: '例题块解释动量守恒',
    }, 1);
    const explainsId = await acceptEdge(db, propExplains);

    const propWithdraw = await executeSaveEdge(db, makeScope('b3-withdraw', { allowDirectReversibleCreate: true }), {
      action: 'withdraw', edgeId: explainsId, expectedRev: 1, expectedAccessEpoch: '0', reason: '改由新章节解释',
    }, 1);
    expect(propWithdraw).toMatchObject({ data: { autonomy: 'yellow', action: 'withdraw', edgeId: explainsId } });
    await decideGraphEvolutionProposal(db, proposalId(propWithdraw), 'accept');
    const afterWithdraw = await readExplanations(db, conceptA, explainsId);
    expect(afterWithdraw.graph?.edges.some(e => e.id === explainsId)).toBe(false);
    expect(afterWithdraw.history.map(r => r.kind)).toEqual(['value', 'retraction']);

    // 6) motifBridge validation (anti-self-loop, anti-illegal-cross-type, >=2 distinct disciplines, always L2)
    const motif = {
      sharedSkeleton: '闭系统不变量守恒结构', analogyBreakdown: '对称群维度与守恒量不同',
      disciplines: ['物理', '数学'],
    };
    const selfMotif = await executeSaveEdge(db, makeScope('b3-motif-self'), {
      kind: 'shares_motif', from: conceptA, to: conceptA, scope: '自环非法', motifBridge: motif,
    }, 1);
    expect(selfMotif.ok).toBe(false);
    const crossMotif = await executeSaveEdge(db, makeScope('b3-motif-cross'), {
      kind: 'shares_motif', from: questionId, to: conceptA, scope: '跨类型非法', motifBridge: motif,
    }, 2);
    expect(crossMotif.ok).toBe(false);
    const dupDisc = await executeSaveEdge(db, makeScope('b3-motif-disc'), {
      kind: 'shares_motif', from: conceptA, to: archetypeC, scope: '重复学科',
      motifBridge: { ...motif, disciplines: ['Math', 'math'] },
    }, 3);
    expect(dupDisc.ok).toBe(false);
    const legalMotif = await executeSaveEdge(db, makeScope('b3-motif-ok', { allowDirectReversibleCreate: true }), {
      kind: 'shares_motif', from: conceptA, to: archetypeC, scope: '守恒不变量跨域桥', motifBridge: motif,
    }, 4);
    const motifEdgeId = await acceptEdge(db, legalMotif);
    const motifAdj = await readGraphAdjacency(db, {
      conceptId: conceptA, hops: 1, direction: 'both', edgeKinds: ['shares_motif'],
    });
    expect(motifAdj.graph?.edges.find(e => e.id === motifEdgeId)?.motifBridge).toEqual(motif);

    // 7) Isolation & refusal checks on endpoints
    for (const [label, badTarget] of [
      ['held', heldId], ['storage', storageOnlyId], ['curiosity', curiosityId], ['turnOnly', turnOnlyId],
    ] as const) {
      const res = await executeSaveEdge(db, makeScope(`b3-iso-${label}`), {
        kind: 'contrasts_with', from: conceptA, to: badTarget, scope: '不应允许',
      }, 1);
      expect(res.ok).toBe(false);
    }

    const refusalId = factId(stableId('b3-refusal-cA'));
    await write(db, (tx, tick) =>
      seedStudioFact(tx, tick, refusalId, 'companion.claim', refusalData([conceptA]), teaching));
    const refusedSave = await executeSaveEdge(db, makeScope('b3-refused'), {
      kind: 'contrasts_with', from: conceptA, to: conceptB, scope: '已被拒绝',
    }, 1);
    expect(refusedSave.ok).toBe(false);
  });

  studioPgTest('evolve_graph 经 find_tools 发现并走黄灯 L2（合拆/改边/撤边及过版/暂缓/撤权/拒绝防护）', async db => {
    const [content, companion] = await loadStudioTestModules('content', 'companion');
    const cmds = studioTestCommands(db, [content, companion], 'b3-evolve', 'storage');
    const [conceptA, conceptB, dupConcept, parentConcept] = graphIds('b3e', ['cA', 'cB', 'dup', 'parent']);
    const [pageId, questionId, evidenceNote] = graphIds('b3e', ['page', 'q', 'ev']);
    await seedGraph(db, [
      concept(conceptA, '牛顿第二定律'),
      concept(conceptB, '牛顿运动定律'),
      concept(dupConcept, '牛顿定律重复项', teaching, 'companion'),
      concept(parentConcept, '动力学综合', teaching, 'companion'),
      [pageId, 'content.textbookPage', textbookPageData('力学讲义', [
        { id: 'p-1', text: '基础定义' }, { id: 'p-2', text: '受力分析例题' },
      ]), teaching],
      ...await questionFacts(questionId, '斜面受力题'),
      [evidenceNote, 'content.textbookPage', textbookPageData('拆分依据讲义', [
        { id: 'n1', text: '区分静力与动力' },
      ]), teaching],
    ]);

    // 1) Discovery via ToolRegistry + find_tools
    const specs = openGraphEvolutionTools(db, makeScope('b3-discover'));
    const registry = new ToolRegistry({
      specs: [findToolsSpec, ...specs],
      toolSurface: { kind: 'resident', archive: true },
    });
    const beforeNames = registry.definitions().map(d => d.function.name);
    expect(beforeNames).not.toContain('evolve_graph');
    expect(beforeNames).not.toContain('refresh_living_slots');
    const found = await registry.findTools('合拆 改边 撤边 图谱演进 evolve_graph 刷新 活槽 refresh_living_slots');
    expect(found.matchedNames).toEqual(expect.arrayContaining(['evolve_graph', 'refresh_living_slots']));
    const afterNames = registry.definitions(new Set(found.matchedNames)).map(d => d.function.name);
    expect(afterNames).toEqual(expect.arrayContaining(['evolve_graph', 'refresh_living_slots']));

    // Seed an explains edge and a targets_concept edge through save_edge L2 accept
    const pEdge1 = await executeSaveEdge(db, makeScope('b3e-seed-1'), {
      kind: 'explains', from: pageId, fromBlockId: 'p-1', to: conceptA, scope: '初版解释',
    }, 1);
    const edge1Id = await acceptEdge(db, pEdge1);
    const pEdge2 = await executeSaveEdge(db, makeScope('b3e-seed-2'), {
      kind: 'targets_concept', from: questionId, to: parentConcept, scope: '原题归属',
    }, 2);
    const edge2Id = await acceptEdge(db, pEdge2);

    // 2) update_edge -> L2 proposed (zero silent write) -> reject leaves rev=1
    const propUpdReject = await executeEvolveGraph(db, makeScope('b3e-upd-rej'), {
      action: 'update_edge', edgeId: edge1Id, expectedRev: 1, expectedAccessEpoch: '0',
      kind: 'explains', from: pageId, fromBlockId: 'p-2', to: conceptA, scope: '改指向例题块', reason: '更贴合例题',
    }, 1);
    await decideGraphEvolutionProposal(db, proposalId(propUpdReject), 'reject');
    const afterRej = await studioHost(db).snapshot(tx => readFactRevHistory(tx, { factIds: [edge1Id] }));
    expect(afterRej).toHaveLength(1);

    // 3) Acceptance guard: held / revoked / refused blocks accept with ZERO writes
    const propUpdGuard = await executeEvolveGraph(db, makeScope('b3e-upd-guard'), {
      action: 'update_edge', edgeId: edge1Id, expectedRev: 1, expectedAccessEpoch: '0',
      kind: 'explains', from: pageId, fromBlockId: 'p-2', to: conceptA, scope: '暂缓防护测试', reason: '校准锚点',
    }, 2);
    const guardPid = proposalId(propUpdGuard);
    await cmds.send('companion.setMemoryHold', 'hold-cA', { target: conceptA, held: true });
    await expect(decideGraphEvolutionProposal(db, guardPid, 'accept')).rejects.toThrow();
    await cmds.send('companion.setMemoryHold', 'unhold-cA', { target: conceptA, held: false });
    await mutateFactAccess(db, pageId, { purpose: storage });
    await expect(decideGraphEvolutionProposal(db, guardPid, 'accept')).rejects.toThrow();
    await mutateFactAccess(db, pageId, { purpose: teaching });
    const refId = factId(stableId('b3e-refusal'));
    await write(db, (tx, tick) =>
      seedStudioFact(tx, tick, refId, 'companion.claim', refusalData([conceptA], 'evolve_graph'), teaching));
    await expect(decideGraphEvolutionProposal(db, guardPid, 'accept')).rejects.toThrow();
    await mutateFactAccess(db, refId, { retract: true });
    // After all blocked attempts, edge1 still at rev 1
    expect(await studioHost(db).snapshot(tx => readFactRevHistory(tx, { factIds: [edge1Id] }))).toHaveLength(1);

    // 4) Accept valid update_edge -> verify adjacency updated + history preserved; stale proposal then fails
    const staleProp = await executeEvolveGraph(db, makeScope('b3e-upd-stale'), {
      action: 'update_edge', edgeId: edge1Id, expectedRev: 1, expectedAccessEpoch: '0',
      kind: 'explains', from: pageId, fromBlockId: 'p-2', to: conceptA, scope: '将被过版', reason: '并发竞争',
    }, 3);
    const stalePid = proposalId(staleProp);
    await decideGraphEvolutionProposal(db, guardPid, 'accept');
    await expect(decideGraphEvolutionProposal(db, stalePid, 'accept')).rejects.toThrow();
    const adjUpd = await readExplanations(db, conceptA, edge1Id);
    expect(adjUpd.graph?.edges.find(e => e.id === edge1Id)?.fromBlockId).toBe('p-2');
    expect(adjUpd.history.map(h => h.rev)).toEqual([1, 2]);

    // 5) withdraw_edge -> L2 proposed -> accept -> removed from adjacency, history retains rev 1, 2, retract 3
    const propW = await executeEvolveGraph(db, makeScope('b3e-w'), {
      action: 'withdraw_edge', edgeId: edge1Id, expectedRev: 2, reason: '确认撤回过时解释边',
    }, 4);
    await decideGraphEvolutionProposal(db, proposalId(propW), 'accept');
    const adjW = await readExplanations(db, conceptA, edge1Id);
    expect(adjW.graph?.edges.some(e => e.id === edge1Id)).toBe(false);
    expect(adjW.history.map(h => h.kind)).toEqual(['value', 'value', 'retraction']);

    // 6) split with reattachment -> L2 proposed -> accept -> child concepts + reattached edge + history preserved
    const propSplit = await executeEvolveGraph(db, makeScope('b3e-split'), {
      action: 'split', id: parentConcept, expectedRev: 1, reason: '拆分为静力与动力两子概念',
      children: [
        { canonicalName: '静力学平衡', aliases: ['静力平衡'] },
        { canonicalName: '动力学加速度', aliases: ['动力分析'] },
      ],
      reattachments: [{ edgeId: edge2Id, edgeRev: 1, childName: '静力学平衡', evidence: [evidenceNote] }],
    }, 5);
    const splitReceipt = await decideGraphEvolutionProposal(db, proposalId(propSplit), 'accept') as {
      wrote: readonly { id: FactId }[];
    };
    expect(splitReceipt.wrote.length).toBeGreaterThanOrEqual(4);
    const edge2Hist = await studioHost(db).snapshot(tx => readFactRevHistory(tx, { factIds: [edge2Id] }));
    expect(edge2Hist.map(h => h.rev)).toEqual([1, 2]);

    // 7) merge -> L2 proposed -> accept -> dupConcept redirects to conceptB
    await acceptMerge(db, 'b3e-merge', 6, dupConcept, conceptB);
    const merged = await studioHost(db).snapshot(tx =>
      openKnowledgeEntity(studioHost(db).read(tx, 'teaching'), dupConcept));
    expect(merged.snapshot.ref.id).toBe(conceptB);
  });

  studioPgTest('refresh_living_slots 仅刷新可重算槽位，原答/本人编辑/sticky 100% 不可触碰且守住隔离与 carePause', async db => {
    const [content, companion] = await loadStudioTestModules('content', 'companion');
    const cmds = studioTestCommands(db, [content, companion], 'b3-living', 'storage');
    const [conceptA, heldConcept, curiousConcept, turnOnlyConcept] = graphIds('b3l', ['cA', 'heldC', 'curC', 'toC']);
    const [pageId, questionId, attemptId] = graphIds('b3l', ['page', 'q', 'attempt']);
    const draftId = await questionMetaDraftId({ learner: studioLearner, id: questionId, rev: 1 as Revision });
    const [heldEdgeId, curEdgeId, toEdgeId] = graphIds('b3l', ['e-held', 'e-cur', 'e-to']);
    const neighbor = (id: FactId, to: FactId, scope: string): StudioFactSeed =>
      [id, 'content.knowledgeEdge', conceptLink('contrasts_with', conceptA, to, scope), teaching];
    await seedGraph(db, [
      concept(conceptA, '电磁感应'),
      concept(heldConcept, '暂缓邻接'),
      concept(curiousConcept, '好奇心邻接', [...teaching, 'curiosity']),
      concept(turnOnlyConcept, '仅本轮邻接', [...teaching, 'turn-only']),
      [pageId, 'content.textbookPage', textbookPageData('电磁讲义', [
        { id: 'b-learner', text: '我本人手写的法拉第推导原稿。' },
      ]), teaching, sticky],
      ...await questionFacts(questionId, '感应电动势题'),
      stickyDraft(draftId, questionId, '磁通量变化率', '楞次定律'),
      [attemptId, 'activity.workbookAttempt', {
        paperId: questionId, answers: { q1: '学习者原答：42V' }, submittedAt: '2026-06-15T00:00:00Z',
      }, teaching, sticky],
      neighbor(heldEdgeId, heldConcept, '暂缓边'),
      neighbor(curEdgeId, curiousConcept, '旷野边'),
      neighbor(toEdgeId, turnOnlyConcept, '仅本轮边'),
    ]);
    await cmds.send('companion.setMemoryHold', 'hold-neighbor', { target: heldConcept, held: true });

    // Create two authorized edges: block explains + targets_concept
    const p1 = await executeSaveEdge(db, makeScope('b3l-e1', { allowDirectReversibleCreate: true }), {
      kind: 'explains', from: pageId, fromBlockId: 'b-learner', to: conceptA, scope: '本人块解释电磁感应',
    }, 1);
    expect(p1).toMatchObject({ ok: true });
    const p2 = await executeSaveEdge(db, makeScope('b3l-e2', { allowDirectReversibleCreate: true }), {
      kind: 'targets_concept', from: questionId, to: conceptA, scope: '考查电磁感应',
    }, 2);
    expect(p2.ok, JSON.stringify(p2)).toBe(true);

    const protectedIds = [conceptA, pageId, questionId, draftId, attemptId];
    const snapshotProtected = () => studioHost(db).snapshot(async tx => ({
      facts: await readFactsWithRevs(tx, { ids: protectedIds, includeAnyLearnerRev: true }),
      revs: await readFactRevHistory(tx, { factIds: protectedIds, order: 'rev_asc' }),
    }));
    const before = await snapshotProtected();

    // 1) Refresh all 3 living slots
    const refreshed = await executeRefreshLivingSlots(db, makeScope('b3l-refresh-1'), {
      targets: [
        { kind: 'concept', id: conceptA },
        { kind: 'textbook_page', id: pageId },
        { kind: 'question', id: questionId },
      ],
      reason: '图谱变化后同步活槽',
    }, 1);
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) throw Error('refresh failed');
    expect(refreshed.data).toMatchObject({
      status: 'refreshed', touchedFacts: 0, preservedOriginalsAndSticky: true, truncated: false,
    });
    expect(refreshed.data.refreshed).toHaveLength(3);
    expect(refreshed.data.skipped).toHaveLength(0);

    // Verify living slot readback & zero leak of held/curiosity/turn_only
    const cSlot = await readLivingSlot(db, { kind: 'concept', id: conceptA });
    const pSlot = await readLivingSlot(db, { kind: 'textbook_page', id: pageId });
    const qSlot = await readLivingSlot(db, { kind: 'question', id: questionId });
    expect(cSlot?.value).toMatchObject({ conceptId: conceptA, excludedCount: 3 });
    expectNoLeaks(cSlot?.value, [heldConcept, curiousConcept, turnOnlyConcept]);
    expect(pSlot?.value).toMatchObject({ pageId, sticky: true, learnerAuthored: true });
    expect(qSlot?.value).toMatchObject({ sticky: true, linkedConceptIds: [conceptA] });

    // Protected facts (original answer, learner textbook edit, sticky draft) 100% untouched
    expect(await snapshotProtected()).toEqual(before);

    // 2) carePause active -> skipped with zero writes
    const paused = await executeRefreshLivingSlots(db, makeScope('b3l-paused', {
      carePause: { paused: async () => true },
    }), { targets: [{ kind: 'concept', id: conceptA }] }, 2);
    expect(paused.ok).toBe(true);
    if (paused.ok) expect(paused.data).toMatchObject({ status: 'skipped', reason: 'care_paused', touchedFacts: 0 });

    // 3) Holding conceptA and revoking pageId invalidates previously settled living slots
    await cmds.send('companion.setMemoryHold', 'hold-cA-live', { target: conceptA, held: true });
    await mutateFactAccess(db, pageId, { purpose: storage });
    const afterRevoke = await executeRefreshLivingSlots(db, makeScope('b3l-revoke'), {
      targets: [{ kind: 'concept', id: conceptA }, { kind: 'textbook_page', id: pageId }],
    }, 3);
    expect(afterRevoke.ok).toBe(true);
    if (afterRevoke.ok) {
      expect(afterRevoke.data.status).toBe('skipped');
      expect(afterRevoke.data.skipped).toEqual([
        { targetId: conceptA, kind: 'concept', reason: 'held' },
        { targetId: pageId, kind: 'textbook_page', reason: 'access_revoked' },
      ]);
    }
    expect(await readLivingSlot(db, { kind: 'concept', id: conceptA })).toBeNull();
    expect(await readLivingSlot(db, { kind: 'textbook_page', id: pageId })).toBeNull();
  });

  studioPgTest('S1/C3 活槽纳入 draft.basis 且擦除/暂缓/撤权/拒绝后不调 refresh 即返回 null，意外错误不吞错', async db => {
    const [content, companion] = await loadStudioTestModules('content', 'companion');
    const cmds = studioTestCommands(db, [content, companion], 'b3-s1', 'storage');
    const [questionId, basisNoteId] = graphIds('s1', ['q', 'basis-concept']);
    const draftId = await questionMetaDraftId({ learner: studioLearner, id: questionId, rev: 1 as Revision });
    await seedGraph(db, [
      concept(basisNoteId, '依据概念'),
      ...await questionFacts(questionId, '含草稿依据题'),
      stickyDraft(draftId, questionId, '守恒律', '经典力学', basisNoteId),
    ]);

    const refreshed = await executeRefreshLivingSlots(db, makeScope('s1-r1'), {
      targets: [{ kind: 'question', id: questionId }],
    }, 1);
    expect(refreshed.ok).toBe(true);
    expect(await readLivingSlot(db, { kind: 'question', id: questionId })).not.toBeNull();

    // S1: Hold draft.basis -> readLivingSlot immediately returns null WITHOUT calling refresh
    await cmds.send('companion.setMemoryHold', 'hold-basis', { target: basisNoteId, held: true });
    expect(await readLivingSlot(db, { kind: 'question', id: questionId })).toBeNull();
    await cmds.send('companion.setMemoryHold', 'unhold-basis', { target: basisNoteId, held: false });
    expect(await readLivingSlot(db, { kind: 'question', id: questionId })).not.toBeNull();

    // S1: Revoke teaching purpose on draft.basis -> readLivingSlot returns null WITHOUT refresh
    await mutateFactAccess(db, basisNoteId, { purpose: storage });
    expect(await readLivingSlot(db, { kind: 'question', id: questionId })).toBeNull();
    await mutateFactAccess(db, basisNoteId, { purpose: teaching });
    expect(await readLivingSlot(db, { kind: 'question', id: questionId })).not.toBeNull();

    // S1: Refusal on draft.basis -> readLivingSlot returns null WITHOUT refresh
    const refId = factId(stableId('s1-ref'));
    await write(db, (tx, tick) =>
      seedStudioFact(tx, tick, refId, 'companion.claim', refusalData([basisNoteId]), teaching));
    expect(await readLivingSlot(db, { kind: 'question', id: questionId })).toBeNull();
    await mutateFactAccess(db, refId, { retract: true });
    expect(await readLivingSlot(db, { kind: 'question', id: questionId })).not.toBeNull();

    // S1: Erase draft.basis -> kernel erasure tree + readLivingSlot returns null WITHOUT refresh
    await eraseStudioFact(db, basisNoteId, stableId('s1-erase'));
    expect(await readLivingSlot(db, { kind: 'question', id: questionId })).toBeNull();

    // C3: Unexpected non-basis Error inside question refresh propagates instead of being swallowed
    await expect(executeRefreshLivingSlots(db, makeScope('c3-boom', {
      maySend: fact => {
        if (fact.type === questionMetaDraftType) throw new TypeError('unexpected_db_boom');
        return true;
      },
    }), { targets: [{ kind: 'question', id: questionId }] }, 2)).rejects.toThrow('unexpected_db_boom');
  });

  studioPgTest('S2/S3/S4/C1/C2/C4/C5 安全闭环、4 节点环、截断保守拒绝、AI 撤边预览与错误分类', async db => {
    const [content, companion] = await loadStudioTestModules('content', 'companion');
    const cmds = studioTestCommands(db, [content, companion], 'b3-sec', 'storage');
    const host = studioHost(db);
    const [cA, cB, cC, cD, cE, cDup] = graphIds('sec', ['A', 'B', 'C', 'D', 'E', 'dup']);
    const [pageId, storageEdgeId] = graphIds('sec', ['page', 'storage-edge']);
    const explains = knowledgeEdge('explains', 'chapter', pageId, 'concept', cB, { scope: '仅存储旧边' });
    await seedGraph(db, [
      concept(cA, '概念A'),
      concept(cB, '概念B'),
      concept(cC, '概念C'),
      concept(cD, '概念D'),
      concept(cE, '概念E'),
      concept(cDup, '概念重复'),
      [pageId, 'content.textbookPage', textbookPageData('安全测试讲义', [
        { id: 'blk-1', text: '内容块' },
      ]), teaching],
      [storageEdgeId, 'content.knowledgeEdge', {
        ...explains, from: { ...explains.from, blockId: 'blk-1' },
      }, storage],
    ]);

    // C2: storage-only duplicate edge forces Yellow L2 even when allowDirectReversibleCreate=true
    const dupOverStorage = await executeSaveEdge(db, makeScope('c2-dup', { allowDirectReversibleCreate: true }), {
      kind: 'explains', from: pageId, fromBlockId: 'blk-1', to: cB, scope: '试图覆写 storage 旧边',
    }, 1);
    proposalId(dupOverStorage);

    // C1: 4-node cycle A -> B -> C -> D -> A blocked on both save_edge and evolve_graph update_edge
    for (const [step, [from, to]] of ([[cA, cB], [cB, cC], [cC, cD]] as const).entries()) {
      const p = await executeSaveEdge(db, makeScope(`c1-chain-${step}`), {
        kind: 'prereq_of', from, to, scope: `链${step}`,
      }, step + 1);
      await decideGraphEvolutionProposal(db, proposalId(p), 'accept');
    }
    const cycleCreate = await executeSaveEdge(db, makeScope('c1-cycle-create'), {
      kind: 'prereq_of', from: cD, to: cA, scope: '形成四节点环',
    }, 10);
    expect(cycleCreate).toMatchObject({ ok: false, code: 'invalid_args' });

    // Create unrelated edge D -> E, then try update_edge D -> A (prereq_of) -> blocked
    const eDE = await executeSaveEdge(db, makeScope('c1-de', { allowDirectReversibleCreate: true }), {
      kind: 'contrasts_with', from: cD, to: cE, scope: '对比',
    }, 11);
    const eDEId = savedEdgeId(eDE.ok ? eDE.data : {});
    const cycleUpdate = await executeEvolveGraph(db, makeScope('c1-cycle-upd'), {
      action: 'update_edge', edgeId: eDEId, expectedRev: 1, expectedAccessEpoch: '0',
      kind: 'prereq_of', from: cD, to: cA, scope: '改边成环', reason: '测试环路阻断',
    }, 12);
    expect(cycleUpdate).toMatchObject({ ok: false, code: 'invalid_args' });

    // C1: Truncation in host bounded BFS fails closed
    const truncRes = await host.snapshot(tx => checkHostPrerequisiteDag(tx, {
      kind: 'prereq_of', fromId: cE, toId: cA,
    }, { pageLimit: 128, maxNodes: 2, maxEdges: 128, maxDepth: 32 }));
    expect(truncRes).toMatchObject({ ok: false, reason: 'truncated', truncated: true });

    // S4: readGraphAdjacency enforces history limit and propagates truncated
    const eHistUpd = await executeEvolveGraph(db, makeScope('s4-upd'), {
      action: 'update_edge', edgeId: eDEId, expectedRev: 1, expectedAccessEpoch: '0',
      kind: 'contrasts_with', from: cD, to: cE, scope: '对比第二版', reason: '产生双版本历史',
    }, 13);
    await decideGraphEvolutionProposal(db, proposalId(eHistUpd), 'accept');
    const adjTrunc = await readGraphAdjacency(db, {
      conceptId: cD, hops: 1, direction: 'both', edgeKinds: ['contrasts_with'],
    }, { edgeHistoryIds: [eDEId], historyLimit: 1 });
    expect(adjTrunc.history).toHaveLength(1);
    expect(adjTrunc.truncated).toBe(true);

    // C4 + S3: Pending withdrawKnowledgeEdge appears in readAiActivity with reviewActions, and hides on refusal
    const propWithdraw = await executeSaveEdge(db, makeScope('c4-w'), {
      action: 'withdraw', edgeId: eDEId, expectedRev: 2, reason: '测试撤边进入 AI 活动页',
    }, 14);
    const wPid = proposalId(propWithdraw);
    const activityBefore = await host.snapshot(tx => readAiActivity(tx, new Date().toISOString(), async () => {}));
    const foundW = activityBefore.pendingProposals.find(p => p.id === wPid);
    expect(foundW).toMatchObject({
      commandType: 'content.withdrawKnowledgeEdge',
      targetId: eDEId,
      actions: {
        accept: { method: 'POST', path: `/api/proposals/${wPid}/accept` },
        reject: { method: 'POST', path: `/api/proposals/${wPid}/reject` },
      },
    });

    // S3: Bumping accessEpoch of existingEdge source blocks withdraw_edge acceptance inside lock
    await mutateFactAccess(db, cE, { bumpEpoch: true });
    await expect(decideGraphEvolutionProposal(db, wPid, 'accept')).rejects.toThrow();

    // S3: collectGraphProposalIds collects nested candidates, verification & existingPrerequisiteEdgeIds
    const nestedIds = collectGraphProposalIds('content.evolveGraph', {
      action: 'split', id: cA,
      edge: { verification: { id: cB, rev: 1, accessEpoch: '0' } },
      existingPrerequisiteEdgeIds: [cC],
      children: [{ id: cD, resolution: { candidates: [{ id: cE, rev: 1, accessEpoch: '0' }], sourceUses: [] } }],
    });
    expect(nestedIds).toEqual(expect.arrayContaining([cA, cB, cC, cD, cE]));

    // S3: split with a held candidate in children[].resolution.candidates is blocked in verifyGraphProposalAdmission
    await cmds.send('companion.setMemoryHold', 'hold-cand', { target: cC, held: true });
    await expect(host.snapshot(tx => verifyGraphProposalAdmission(tx, 'content.evolveGraph', {
      action: 'split', id: cA, expectedRev: 1, purpose: 'teaching', reason: '拆分检验',
      children: [1, 2].map(index => ({
        id: factId(stableId(`split-ch-${index}`)),
        entity: { kind: 'concept', canonicalName: `子${index}`, aliases: [], merged_into: null },
        resolution: {
          decision: 'no-match', reason: 'r',
          candidates: index === 1 ? [{ id: cC, rev: 1, accessEpoch: '0' }] : [],
          sourceUses: [{ id: cA, rev: 1, accessEpoch: '0' }],
        },
      })),
      reattachments: [],
    }, 'teaching'))).rejects.toThrow();
    await cmds.send('companion.setMemoryHold', 'unhold-cand', { target: cC, held: false });

    // S2: Malformed/legacy refusal (FAIL_CLOSED_REFUSAL) blocks both save_edge, evolve_graph & preview
    const badRefId = factId(stableId('s2-bad-refusal'));
    await write(db, (tx, tick) => seedStudioFact(tx, tick, badRefId, 'companion.claim', {
      category: 'refusal', text: '畸形旧版无范围拒绝',
    }, teaching));
    const blockedSave = await executeSaveEdge(db, makeScope('s2-save'), {
      kind: 'contrasts_with', from: cA, to: cB, scope: '应被畸形拒绝阻断',
    }, 15);
    expect(blockedSave.ok).toBe(false);
    const blockedEvolve = await executeEvolveGraph(db, makeScope('s2-evolve'), {
      action: 'merge', id: cDup, expectedRev: 1, into: cB, targetRev: 1,
    }, 16);
    expect(blockedEvolve.ok).toBe(false);
    const previewHidden = await host.snapshot(async tx => {
      const row = await readProposalById(tx, commandId(wPid));
      const refused = await loadGraphRefusalState(tx);
      const access = createKnowledgeGraphAccess(
        tx, host.read(tx, 'teaching'), 'teaching', undefined, undefined, undefined, refused,
      );
      return row ? openPendingGraphProposal(access, { ...row, created_tick: '1' as never }) : undefined;
    });
    expect(previewHidden).toBeUndefined();
    await mutateFactAccess(db, badRefId, { retract: true });

    // C5: Canonical self-loop after merge rejected at proposal/preview + KnowledgeEdgeCycleError classified cleanly
    expect(classifyDecisionError(new KnowledgeEdgeCycleError('先修环路'))).toMatchObject({
      status: 400, code: 'invalid_input', retryable: false,
    });
    const preMergeProp = await executeSaveEdge(db, makeScope('c5-pre-merge'), {
      kind: 'contrasts_with', from: cDup, to: cB, scope: '合并前提议',
    }, 17);
    const preMergePid = proposalId(preMergeProp);
    await acceptMerge(db, 'c5-merge', 18, cDup, cB);
    const selfAfterMerge = await executeSaveEdge(db, makeScope('c5-self-after'), {
      kind: 'contrasts_with', from: cDup, to: cB, scope: '合并后自环应被拒',
    }, 19);
    expect(selfAfterMerge).toMatchObject({ ok: false, code: 'invalid_args' });
    const review = openRelationReview(db, content);
    expect(await review.proposal(preMergePid)).toMatchObject({ proposalId: preMergePid, status: 'expired' });
    // C5: Even when pinned revs match current post-merge revs, preview rejects canonical self-loop
    const selfPreview = await host.snapshot(async tx => {
      const access = createKnowledgeGraphAccess(tx, host.read(tx, 'teaching'), 'teaching');
      return openPendingGraphProposal(access, {
        id: stableId('c5-self-preview'),
        type: 'content.createKnowledgeEdge',
        created_tick: '1' as never,
        input: {
          id: factId(stableId('c5-self-edge')),
          purpose: 'teaching',
          edge: {
            kind: 'contrasts_with',
            from: { kind: 'concept', sourceUse: { id: cDup, rev: 2, accessEpoch: '0' } },
            to: { kind: 'concept', sourceUse: { id: cB, rev: 1, accessEpoch: '0' } },
            sourceUses: [
              { id: cDup, rev: 2, accessEpoch: '0' },
              { id: cB, rev: 1, accessEpoch: '0' },
            ],
            scope: '重定向后同实体预览',
          },
        },
      });
    });
    expect(selfPreview).toBeUndefined();
    await cmds.send('companion.setMemoryHold', 'noop-check', { target: cE, held: false });
  });

  studioPgTest('C1-a/S-1 预览不泄露 storage-only 先修边，展开 reader 无权提权，命令写入仍拒环', async db => {
    const [content] = await loadStudioTestModules('content');
    const host = studioHost(db);
    const cmds = studioTestCommands(db, [content], 'c1a-direct', 'teaching');
    const [cX, cY, storagePrereqId, reverseEdgeId] = graphIds('c1a', ['X', 'Y', 'storage-yx', 'teaching-xy']);
    const reverseEdge = conceptLink('prereq_of', cX, cY, '反向 teaching 先修边 X->Y');
    const hidden = conceptLink('prereq_of', cY, cX, '仅存储先修边 Y->X');
    await seedGraph(db, [
      concept(cX, '概念X'),
      concept(cY, '概念Y'),
      [storagePrereqId, 'content.knowledgeEdge', hidden, storage],
    ]);
    await host.snapshot(async tx => {
      const base = createCommandReadContext(tx, 'teaching');
      const spread = { ...base };
      const extReader = createExternalSourceReader(tx, { purpose: 'teaching' });
      expect(commandStorageRead(base)).toBeUndefined();
      expect(commandStorageRead(spread)).toBeUndefined();
      expect(commandStorageRead(extReader)).toBeUndefined();
      for (const reader of [extReader, base]) {
        const access = createKnowledgeGraphAccess(tx, reader, 'teaching');
        const preview = await openPendingGraphProposal(access, {
          id: stableId('s1-preview-xy'),
          type: 'content.createKnowledgeEdge',
          created_tick: '1' as never,
          input: { id: reverseEdgeId, purpose: 'teaching', edge: reverseEdge },
        });
        expect(preview).toMatchObject({ edgeKind: 'prereq_of', fromId: cX, toId: cY });
      }
    });
    await expect(cmds.send('content.createKnowledgeEdge', 'xy-cycle', {
      id: reverseEdgeId, purpose: 'teaching', edge: reverseEdge,
    })).rejects.toBeInstanceOf(KnowledgeEdgeCycleError);
    const wrappedHandle = host.boundHandler([content], createStudioCommandHooks(), undefined, {
      bindCommandRead: (_tx, _req, base) => ({ ...base }),
    });
    await expect(wrappedHandle({
      purpose: 'teaching', type: 'content.createKnowledgeEdge',
      id: commandId(stableId('c1a-wrapped-xy')),
      input: { id: reverseEdgeId, purpose: 'teaching', edge: reverseEdge },
    })).rejects.toBeInstanceOf(KnowledgeEdgeCycleError);
    const created = await host.snapshot(tx => readFactsWithRevs(tx, { ids: [reverseEdgeId] }));
    expect(created).toHaveLength(0);
  });

  studioPgTest('C1-b 宿主先修 DAG 规范化存量边 from 重定向别名并前置拒环', async db => {
    const [content] = await loadStudioTestModules('content');
    const host = studioHost(db);
    const [cA, cY, cC, cD, edgeAC, edgeCD] = graphIds('c1b', ['A', 'Y', 'C', 'D', 'edge-ac', 'edge-cd']);
    await seedGraph(db, [
      concept(cA, '概念A别名', teaching, 'companion'),
      concept(cY, '概念Y规范'),
      concept(cC, '概念C'),
      concept(cD, '概念D'),
      [edgeAC, 'content.knowledgeEdge', conceptLink('prereq_of', cA, cC, '合并前先修边 A->C'), teaching],
      [edgeCD, 'content.knowledgeEdge', conceptLink('contrasts_with', cC, cD, '待改边 C->D'), teaching],
    ]);
    const preProp = await executeSaveEdge(db, makeScope('c1b-pre-cy'), {
      kind: 'prereq_of', from: cC, to: cY, scope: '合并前待审 C->Y',
    }, 1);
    const prePid = proposalId(preProp);
    await acceptMerge(db, 'c1b-merge-ay', 2, cA, cY);

    const hostVerdict = await host.snapshot(tx => checkHostPrerequisiteDag(tx, {
      kind: 'prereq_of', fromId: cC, toId: cY,
    }));
    expect(hostVerdict).toMatchObject({ ok: false, reason: 'cycle', truncated: false });

    const saveBlocked = await executeSaveEdge(db, makeScope('c1b-save-cy'), {
      kind: 'prereq_of', from: cC, to: cY, scope: '合并后成环 C->Y',
    }, 3);
    expect(saveBlocked).toMatchObject({ ok: false, code: 'invalid_args' });

    const evolveBlocked = await executeEvolveGraph(db, makeScope('c1b-evolve-cy'), {
      action: 'update_edge', edgeId: edgeCD, expectedRev: 1, expectedAccessEpoch: '0',
      kind: 'prereq_of', from: cC, to: cY, scope: '改边成环 C->Y', reason: '验证宿主规范化拒环',
    }, 4);
    expect(evolveBlocked).toMatchObject({ ok: false, code: 'invalid_args' });

    const review = openRelationReview(db, content);
    expect(await review.proposal(prePid)).toMatchObject({ proposalId: prePid, status: 'expired' });
  });
});
