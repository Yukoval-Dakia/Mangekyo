import { describe, expect } from 'vitest';
import { findToolsSpec, ToolRegistry } from '@mangekyo/executor-agent-platform';
import {
  factId, readFactRevHistory, readFactsWithRevs, type Db, type FactId, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  questionMetaDraftId, questionMetaDraftType, questionStateId, questionStateType,
} from '@mangekyo/module-content/views/question-state';
import { openKnowledgeEntity } from '@mangekyo/module-content/views/knowledge-entity';
import {
  decideGraphEvolutionProposal, executeEvolveGraph, executeRefreshLivingSlots, executeSaveEdge,
  openGraphEvolutionTools, readGraphAdjacency, readLivingSlot, undoEdgeWrite, type GraphEvolutionScope,
} from '../graph-evolution.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import {
  mutateFactAccess, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from './fixtures/studio-pg.ts';

const teaching = ['storage', 'teaching'];
const storage = ['storage'];

const write = (
  db: Db,
  run: (
    tx: Parameters<typeof seedStudioFact>[0],
    tick: Parameters<typeof seedStudioFact>[1],
  ) => Promise<unknown> | void,
) => studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => { await run(tx, tick); }));

const makeScope = (turn: string, extra: Partial<GraphEvolutionScope> = {}): GraphEvolutionScope => ({
  turn,
  maySend: () => true,
  authorize: async () => {},
  ...extra,
});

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
    const conceptA = factId(stableId('b3-cA'));
    const conceptB = factId(stableId('b3-cB'));
    const archetypeC = factId(stableId('b3-archC'));
    const pageId = factId(stableId('b3-page'));
    const questionId = factId(stableId('b3-q1'));
    const heldId = factId(stableId('b3-held'));
    const storageOnlyId = factId(stableId('b3-priv'));
    const curiosityId = factId(stableId('b3-curious'));
    const turnOnlyId = factId(stableId('b3-turnonly'));

    const qState1 = await questionStateId(questionId);
    await write(db, async (tx, tick) => {
      await seedStudioFact(tx, tick, conceptA, 'content.asset', {
        kind: 'concept', title: '动量守恒', aliases: [], blocks: [], merged_into: null,
      }, teaching);
      await seedStudioFact(tx, tick, conceptB, 'content.asset', {
        kind: 'concept', title: '角动量守恒', aliases: [], blocks: [], merged_into: null,
      }, teaching);
      await seedStudioFact(tx, tick, archetypeC, 'content.asset', {
        kind: 'archetype', title: '对称与不变量', aliases: [], blocks: [], merged_into: null,
      }, teaching);
      await seedStudioFact(tx, tick, pageId, 'content.textbookPage', textbookPageData('力学第一章', [
        { id: 'b-intro', text: '外力合为零时总动量不变。' },
        { id: 'b-example', text: '碰撞例题与推导。' },
      ]), teaching);
      await seedStudioFact(tx, tick, questionId, 'content.asset', simpleQuestionAsset('弹性碰撞题'), teaching);
      await seedStudioFact(tx, tick, qState1, questionStateType, {
        questionId, restrictions: [], last: null, recheck: 0,
      }, teaching);
      await seedStudioFact(tx, tick, heldId, 'content.asset', {
        kind: 'concept', title: '暂缓概念', aliases: [], blocks: [], merged_into: null,
      }, teaching);
      await seedStudioFact(tx, tick, storageOnlyId, 'content.asset', {
        kind: 'concept', title: '仅存储概念', aliases: [], blocks: [], merged_into: null,
      }, storage);
      await seedStudioFact(tx, tick, curiosityId, 'content.asset', {
        kind: 'concept', title: '旷野概念', aliases: [], blocks: [], merged_into: null,
      }, [...teaching, 'curiosity']);
      await seedStudioFact(tx, tick, turnOnlyId, 'content.asset', {
        kind: 'concept', title: '仅本轮概念', aliases: [], blocks: [], merged_into: null,
      }, [...teaching, 'turn-only']);
    });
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

    const adj1 = await readGraphAdjacency(db, {
      conceptId: conceptA, hops: 1, direction: 'both', edgeKinds: ['explains'],
    }, { edgeHistoryIds: [l1EdgeId] });
    expect(adj1.graph?.edges.some(e => e.id === l1EdgeId && e.fromBlockId === 'b-intro')).toBe(true);

    // 3) Overwriting an existing edge is forced to Yellow L2 even when allowDirectReversibleCreate=true
    const overwrite = await executeSaveEdge(db, makeScope('b3-dup', { allowDirectReversibleCreate: true }), {
      kind: 'explains', from: blockRef(pageId, 1, 'content.textbookPage', 'b-intro'),
      to: conceptA, scope: '覆写同一块边',
    }, 2);
    expect(overwrite.ok).toBe(true);
    expect((overwrite.ok ? (overwrite.data as Record<string, unknown>) : {}).status).toBe('proposed');

    // 4) Undo L1 edge removes active edge while preserving revision history
    await undoEdgeWrite(db, l1EdgeId, String(l1Data.undo_token));
    const adjAfterUndo = await readGraphAdjacency(db, {
      conceptId: conceptA, hops: 1, direction: 'both', edgeKinds: ['explains'],
    }, { edgeHistoryIds: [l1EdgeId] });
    expect(adjAfterUndo.graph?.edges.some(e => e.id === l1EdgeId)).toBe(false);
    expect(adjAfterUndo.history.length).toBeGreaterThanOrEqual(2);

    // 5) Block-level explains L2 proposal -> accept -> save_edge(action=withdraw) -> accept
    const propExplains = await executeSaveEdge(db, makeScope('b3-l2-explains'), {
      kind: 'explains', from: pageId, fromBlockId: 'b-example', to: conceptA, scope: '例题块解释动量守恒',
    }, 1);
    expect(propExplains.ok).toBe(true);
    const pExplainsData = propExplains.ok ? (propExplains.data as Record<string, unknown>) : {};
    expect(pExplainsData.status).toBe('proposed');
    const acceptedExplains = await decideGraphEvolutionProposal(
      db, String(pExplainsData.proposalId), 'accept',
    );
    const explainsId = savedEdgeId(acceptedExplains);

    const propWithdraw = await executeSaveEdge(db, makeScope('b3-withdraw', { allowDirectReversibleCreate: true }), {
      action: 'withdraw', edgeId: explainsId, expectedRev: 1, expectedAccessEpoch: '0', reason: '改由新章节解释',
    }, 1);
    expect(propWithdraw.ok).toBe(true);
    const wData = propWithdraw.ok ? (propWithdraw.data as Record<string, unknown>) : {};
    expect(wData).toMatchObject({ status: 'proposed', autonomy: 'yellow', action: 'withdraw', edgeId: explainsId });
    await decideGraphEvolutionProposal(db, String(wData.proposalId), 'accept');
    const afterWithdraw = await readGraphAdjacency(db, {
      conceptId: conceptA, hops: 1, direction: 'both', edgeKinds: ['explains'],
    }, { edgeHistoryIds: [explainsId] });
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
    expect(legalMotif.ok).toBe(true);
    const lmData = legalMotif.ok ? (legalMotif.data as Record<string, unknown>) : {};
    expect(lmData.status).toBe('proposed');
    const motifAccepted = await decideGraphEvolutionProposal(db, String(lmData.proposalId), 'accept');
    const motifEdgeId = savedEdgeId(motifAccepted);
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
    const conceptA = factId(stableId('b3e-cA'));
    const conceptB = factId(stableId('b3e-cB'));
    const dupConcept = factId(stableId('b3e-dup'));
    const parentConcept = factId(stableId('b3e-parent'));
    const pageId = factId(stableId('b3e-page'));
    const questionId = factId(stableId('b3e-q'));
    const evidenceNote = factId(stableId('b3e-ev'));

    const qState2 = await questionStateId(questionId);
    await write(db, async (tx, tick) => {
      await seedStudioFact(tx, tick, conceptA, 'content.asset', {
        kind: 'concept', title: '牛顿第二定律', aliases: [], blocks: [], merged_into: null,
      }, teaching);
      await seedStudioFact(tx, tick, conceptB, 'content.asset', {
        kind: 'concept', title: '牛顿运动定律', aliases: [], blocks: [], merged_into: null,
      }, teaching);
      await seedStudioFact(tx, tick, dupConcept, 'content.asset', {
        kind: 'concept', title: '牛顿定律重复项', aliases: [], blocks: [], merged_into: null,
      }, teaching, { author: 'companion' });
      await seedStudioFact(tx, tick, parentConcept, 'content.asset', {
        kind: 'concept', title: '动力学综合', aliases: [], blocks: [], merged_into: null,
      }, teaching, { author: 'companion' });
      await seedStudioFact(tx, tick, pageId, 'content.textbookPage', textbookPageData('力学讲义', [
        { id: 'p-1', text: '基础定义' }, { id: 'p-2', text: '受力分析例题' },
      ]), teaching);
      await seedStudioFact(tx, tick, questionId, 'content.asset', simpleQuestionAsset('斜面受力题'), teaching);
      await seedStudioFact(tx, tick, qState2, questionStateType, {
        questionId, restrictions: [], last: null, recheck: 0,
      }, teaching);
      await seedStudioFact(tx, tick, evidenceNote, 'content.textbookPage', textbookPageData('拆分依据讲义', [
        { id: 'n1', text: '区分静力与动力' },
      ]), teaching);
    });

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
    expect(pEdge1).toMatchObject({ ok: true });
    const p1Pid = String((pEdge1.ok ? pEdge1.data as Record<string, unknown> : {}).proposalId);
    const edge1Id = savedEdgeId(await decideGraphEvolutionProposal(db, p1Pid, 'accept'));
    const pEdge2 = await executeSaveEdge(db, makeScope('b3e-seed-2'), {
      kind: 'targets_concept', from: questionId, to: parentConcept, scope: '原题归属',
    }, 2);
    expect(pEdge2.ok, JSON.stringify(pEdge2)).toBe(true);
    const p2Pid = String((pEdge2.ok ? pEdge2.data as Record<string, unknown> : {}).proposalId);
    const edge2Id = savedEdgeId(await decideGraphEvolutionProposal(db, p2Pid, 'accept'));

    // 2) update_edge -> L2 proposed (zero silent write) -> reject leaves rev=1
    const propUpdReject = await executeEvolveGraph(db, makeScope('b3e-upd-rej'), {
      action: 'update_edge', edgeId: edge1Id, expectedRev: 1, expectedAccessEpoch: '0',
      kind: 'explains', from: pageId, fromBlockId: 'p-2', to: conceptA, scope: '改指向例题块', reason: '更贴合例题',
    }, 1);
    expect(propUpdReject.ok).toBe(true);
    const rejPid = String((propUpdReject.ok ? propUpdReject.data as Record<string, unknown> : {}).proposalId);
    await decideGraphEvolutionProposal(db, rejPid, 'reject');
    const afterRej = await studioHost(db).snapshot(tx => readFactRevHistory(tx, { factIds: [edge1Id] }));
    expect(afterRej).toHaveLength(1);

    // 3) Acceptance guard: held / revoked / refused blocks accept with ZERO writes
    const propUpdGuard = await executeEvolveGraph(db, makeScope('b3e-upd-guard'), {
      action: 'update_edge', edgeId: edge1Id, expectedRev: 1, expectedAccessEpoch: '0',
      kind: 'explains', from: pageId, fromBlockId: 'p-2', to: conceptA, scope: '暂缓防护测试', reason: '校准锚点',
    }, 2);
    const guardPid = String((propUpdGuard.ok ? propUpdGuard.data as Record<string, unknown> : {}).proposalId);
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
    const stalePid = String((staleProp.ok ? staleProp.data as Record<string, unknown> : {}).proposalId);
    await decideGraphEvolutionProposal(db, guardPid, 'accept');
    await expect(decideGraphEvolutionProposal(db, stalePid, 'accept')).rejects.toThrow();
    const adjUpd = await readGraphAdjacency(db, {
      conceptId: conceptA, hops: 1, direction: 'both', edgeKinds: ['explains'],
    }, { edgeHistoryIds: [edge1Id] });
    expect(adjUpd.graph?.edges.find(e => e.id === edge1Id)?.fromBlockId).toBe('p-2');
    expect(adjUpd.history.map(h => h.rev)).toEqual([1, 2]);

    // 5) withdraw_edge -> L2 proposed -> accept -> removed from adjacency, history retains rev 1, 2, retract 3
    const propW = await executeEvolveGraph(db, makeScope('b3e-w'), {
      action: 'withdraw_edge', edgeId: edge1Id, expectedRev: 2, reason: '确认撤回过时解释边',
    }, 4);
    expect(propW.ok).toBe(true);
    const wPid = String((propW.ok ? propW.data as Record<string, unknown> : {}).proposalId);
    await decideGraphEvolutionProposal(db, wPid, 'accept');
    const adjW = await readGraphAdjacency(db, {
      conceptId: conceptA, hops: 1, direction: 'both', edgeKinds: ['explains'],
    }, { edgeHistoryIds: [edge1Id] });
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
    expect(propSplit.ok).toBe(true);
    const splitReceipt = await decideGraphEvolutionProposal(
      db, String((propSplit.ok ? propSplit.data as Record<string, unknown> : {}).proposalId), 'accept',
    ) as { wrote: readonly { id: FactId }[] };
    expect(splitReceipt.wrote.length).toBeGreaterThanOrEqual(4);
    const edge2Hist = await studioHost(db).snapshot(tx => readFactRevHistory(tx, { factIds: [edge2Id] }));
    expect(edge2Hist.map(h => h.rev)).toEqual([1, 2]);

    // 7) merge -> L2 proposed -> accept -> dupConcept redirects to conceptB
    const propMerge = await executeEvolveGraph(db, makeScope('b3e-merge'), {
      action: 'merge', id: dupConcept, expectedRev: 1, into: conceptB, targetRev: 1,
    }, 6);
    expect(propMerge.ok).toBe(true);
    await decideGraphEvolutionProposal(
      db, String((propMerge.ok ? propMerge.data as Record<string, unknown> : {}).proposalId), 'accept',
      { targetIds: [dupConcept, conceptB], targetRevisions: [1, 1] },
    );
    const merged = await studioHost(db).snapshot(tx =>
      openKnowledgeEntity(studioHost(db).read(tx, 'teaching'), dupConcept));
    expect(merged.snapshot.ref.id).toBe(conceptB);
  });

  studioPgTest('refresh_living_slots 仅刷新可重算槽位，原答/本人编辑/sticky 100% 不可触碰且守住隔离与 carePause', async db => {
    const [content, companion] = await loadStudioTestModules('content', 'companion');
    const cmds = studioTestCommands(db, [content, companion], 'b3-living', 'storage');
    const conceptA = factId(stableId('b3l-cA'));
    const heldConcept = factId(stableId('b3l-heldC'));
    const curiousConcept = factId(stableId('b3l-curC'));
    const turnOnlyConcept = factId(stableId('b3l-toC'));
    const pageId = factId(stableId('b3l-page'));
    const questionId = factId(stableId('b3l-q'));
    const attemptId = factId(stableId('b3l-attempt'));
    const draftId = await questionMetaDraftId({ learner: studioLearner, id: questionId, rev: 1 as Revision });
    const heldEdgeId = factId(stableId('b3l-e-held'));
    const curEdgeId = factId(stableId('b3l-e-cur'));
    const toEdgeId = factId(stableId('b3l-e-to'));

    await write(db, async (tx, tick) => {
      await seedStudioFact(tx, tick, conceptA, 'content.asset', {
        kind: 'concept', title: '电磁感应', aliases: [], blocks: [], merged_into: null,
      }, teaching);
      await seedStudioFact(tx, tick, heldConcept, 'content.asset', {
        kind: 'concept', title: '暂缓邻接', aliases: [], blocks: [], merged_into: null,
      }, teaching);
      await seedStudioFact(tx, tick, curiousConcept, 'content.asset', {
        kind: 'concept', title: '好奇心邻接', aliases: [], blocks: [], merged_into: null,
      }, [...teaching, 'curiosity']);
      await seedStudioFact(tx, tick, turnOnlyConcept, 'content.asset', {
        kind: 'concept', title: '仅本轮邻接', aliases: [], blocks: [], merged_into: null,
      }, [...teaching, 'turn-only']);
      await seedStudioFact(tx, tick, pageId, 'content.textbookPage', textbookPageData('电磁讲义', [
        { id: 'b-learner', text: '我本人手写的法拉第推导原稿。' },
      ]), teaching, { sticky: true, author: 'learner' });
      await seedStudioFact(tx, tick, questionId, 'content.asset', simpleQuestionAsset('感应电动势题'), teaching);
      await seedStudioFact(tx, tick, await questionStateId(questionId), questionStateType, {
        questionId, restrictions: [], last: null, recheck: 0,
      }, teaching);
      await seedStudioFact(tx, tick, draftId, questionMetaDraftType, {
        id: questionId, expectedRev: 1, sticky: true,
        basis: [{ id: questionId, rev: 1, epoch: '0', type: 'content.asset' }],
        append_metadata: {
          tags: [{ kind: 'target_skill', term: '磁通量变化率', scope: '楞次定律', source_ref: questionId }],
          solutions: [],
        },
      }, teaching, { sticky: true, author: 'learner' });
      await seedStudioFact(tx, tick, attemptId, 'activity.workbookAttempt', {
        paperId: questionId, answers: { q1: '学习者原答：42V' }, submittedAt: '2026-06-15T00:00:00Z',
      }, teaching, { sticky: true, author: 'learner' });
      const mkEdge = (fromId: FactId, toId: FactId, scope: string) => ({
        kind: 'contrasts_with',
        from: { kind: 'concept', sourceUse: { id: fromId, rev: 1, accessEpoch: '0' } },
        to: { kind: 'concept', sourceUse: { id: toId, rev: 1, accessEpoch: '0' } },
        sourceUses: [{ id: fromId, rev: 1, accessEpoch: '0' }, { id: toId, rev: 1, accessEpoch: '0' }],
        scope,
      });
      await seedStudioFact(
        tx, tick, heldEdgeId, 'content.knowledgeEdge', mkEdge(conceptA, heldConcept, '暂缓边'), teaching,
      );
      await seedStudioFact(
        tx, tick, curEdgeId, 'content.knowledgeEdge', mkEdge(conceptA, curiousConcept, '旷野边'), teaching,
      );
      await seedStudioFact(
        tx, tick, toEdgeId, 'content.knowledgeEdge', mkEdge(conceptA, turnOnlyConcept, '仅本轮边'), teaching,
      );
    });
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
    const cJson = JSON.stringify(cSlot?.value);
    expect(cJson).not.toContain(heldConcept);
    expect(cJson).not.toContain(curiousConcept);
    expect(cJson).not.toContain(turnOnlyConcept);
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
});
