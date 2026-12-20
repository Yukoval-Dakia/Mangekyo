import {
  backfillCatalog, commandId, countCatalogSubkinds, derivationId, ensureLearnerRow, eraseOriginal,
  iterateObjectCatalog, learnerId, listObjectCatalogHeads, readActiveMemoryHoldTargets, readEdgeDirectory,
  readFlowDirectory, readInteractiveCheckEvidence, readObjectCatalog, readSupersedingFacts, revalidateManifest,
  storeSettledValue, type Db, type DbTransaction, type FactId, type JsonObject, type Tick,
} from '@mangekyo/kernel/host-api';
import { factSubmittedAt } from '@mangekyo/module-activity/views/today-values';
import { parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { findUnexposedVariantInPool } from '@mangekyo/module-content/views/variant-pool';
import {
  FLOW_DERIVATION_SLOT_TYPES, projectRecordFlow, projectTextbookShelf, summarizeRecordFlowForList,
  type FlowGraphSnapshot,
} from '@mangekyo/module-learner/views/record-flow';
import { collectCompressionInputs, selectCompressionMotif } from '@mangekyo/module-plan/views/fire-compression';
import { expect } from 'vitest';
import {
  conceptAsset, holdSeed, lockedWrite, mapIds, mutateFactAccess, seedFactRows, seedStudioFact, studioPgTest,
  type StudioFactSeed,
} from '../../companion/test/fixtures/studio-pg.ts';
import { projectReceipt } from '../../core/capture-receipt.ts';
import { storageRead, studioLearner } from '../../core/identity.ts';
import {
  authoringWitnesses, loadAuthorizedRecordFlowSnapshot, loadFlowDirectorySnapshot,
} from '../../core/record-flow.ts';
import { queryCurrentMemoryClaims } from '../../knowledge/claim-evidence.ts';
import { questionBankSnapshot } from '../../knowledge/iqdb-read.ts';
import { sourceShelf } from '../../knowledge/source-interrogation.ts';
import { gatherCompressionCandidates } from '../../research/research-maintenance.ts';
import { conceptId, fixture, id, linkedQuestion } from './workbook-evidence.ts';

const scope = { learner: studioLearner };
const USE = ['storage', 'teaching'] as const;
const STORE = ['storage'] as const;
const ep = (kind: string, target: FactId, blockId?: string) =>
  ({ kind, sourceUse: { id: target, rev: 1, accessEpoch: '0' }, ...(blockId && { blockId }) });
const edgeData = (
  kind: string, from: ReturnType<typeof ep>, to: ReturnType<typeof ep>, extra: Record<string, unknown> = {},
) => ({ kind, scope: 'textbook', from, to, sourceUses: [from.sourceUse, to.sourceUse], ...extra });
const idsOf = (rows: readonly { id: string }[]) => rows.map(r => r.id);
const eraseIds = (db: Db, key: string, root: FactId, ids: FactId[] = [root]) => eraseOriginal(
  db, scope, { actor: 'learner', confirmed: true, requestId: commandId(id(key)), root, expectedRev: 1 },
  async () => ({ ids, commandTypes: [], hasObject: false }), async () => {},
);
const publishSlot = (
  tx: DbTransaction, tick: Tick, derivKey: string, slotType: string, key: string,
  deriver: string, scopeObj: JsonObject, value: JsonObject, inputIds: readonly FactId[],
) => storeSettledValue(tx, tick, {
  kind: 'publish', id: derivationId(id(derivKey)), previous: null, key, slotType, deriver, scope: scopeObj, value,
  manifest: {
    version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
    inputs: inputIds.map(fid => ({ kind: 'fact', id: fid, rev: 1, mode: 'pinned', accessEpoch: '0' as Tick })),
  },
}, { onSlotChanged: async () => {} });

async function rebuildShadow(db: Db) {
  await db.query('SELECT shadow_queue($1, clock) FROM learners WHERE id=$1', [studioLearner]);
  const w = (await db.query<{ id: string; generation: string }>(
    `SELECT id, generation::text FROM work WHERE learner_id=$1
      AND slot_type='kernel.projectionShadow' AND state='ready' ORDER BY generation DESC LIMIT 1`, [studioLearner],
  )).rows[0]!;
  const ok = (await db.query<{ ok: boolean }>(
    'SELECT rebuild_shadow($1,$2,$3) ok', [studioLearner, w.id, w.generation],
  )).rows[0]!.ok;
  expect(ok).toBe(true);
}

const countTable = async (db: Db, sql: string, params: readonly string[] = [studioLearner]) =>
  (await db.query<{ c: number }>(sql, params)).rows[0]!.c;

async function checkBankDirectory(db: Db, question: FactId, edge: FactId, absent?: FactId) {
  const purpose = 'teaching';
  const directory = { questions: [question] };
  const related = new Set<string>([question, edge, conceptId]);
  await db.snapshot(scope, async tx => {
    const full = await questionBankSnapshot(tx, { purpose });
    expect([full.conceptsFor(question), absent ? full.snapshots.has(absent) : false]).toEqual([[conceptId], false]);
    for (const group of ['bank' as const, directory]) {
      const slice = await questionBankSnapshot(tx, { purpose, directory: group });
      expect([slice.conceptsFor(question), [...slice.snapshots.keys()]]).toEqual([
        full.conceptsFor(question), [...full.snapshots.keys()].filter(k => related.has(k)),
      ]);
    }
    const named = await questionBankSnapshot(tx, { purpose, directory: 'names' });
    expect([
      named.snapshots.has(conceptId), named.snapshots.has(question), absent ? named.snapshots.has(absent) : false,
    ]).toEqual([true, false, false]);
  });
}

studioPgTest('MAN-642 题库目录和定向选题只打开获准关系，空选择、暂缓与失权不回退到完整记录流', async db => {
  await linkedQuestion(await fixture(db));
  const question = id('source');
  const edge = id('target');
  await checkBankDirectory(db, question, edge);
  await db.snapshot(scope, async tx => {
    const directory = { questions: [question] };
    for (const target of [question, edge, conceptId]) {
      expect((await questionBankSnapshot(tx, { purpose: 'teaching', directory }, new Set([target])))
        .conceptsFor(question)).toEqual([]);
    }
    expect((await questionBankSnapshot(tx, { purpose: 'teaching', directory: { questions: [] } })).snapshots.size)
      .toBe(0);
  });
  await mutateFactAccess(db, conceptId, { purpose: ['storage'], bumpEpoch: true });
  expect((await db.snapshot(scope, tx => questionBankSnapshot(tx, { purpose: 'teaching', directory: 'bank' })))
    .conceptsFor(question)).toEqual([]);
});

studioPgTest('MAN-642 擦除与重建代未追平窗口回退原账本保持题库目录完整', async db => {
  const ctx = await fixture(db);
  await linkedQuestion(ctx);
  const question = id('source');
  const edge = id('target');
  const erased = id('erased-concept');
  await ctx.createConcept('erased-concept', erased, '临时概念');
  const before = await db.snapshot(scope, tx => questionBankSnapshot(tx, { purpose: 'teaching', directory: 'names' }));
  expect(before.snapshots.has(erased)).toBe(true);
  await eraseIds(db, 'erase-concept', erased);
  expect(await countTable(db, 'SELECT count(*)::int AS c FROM object_edge WHERE learner_id=$1')).toBe(0);
  await checkBankDirectory(db, question, edge, erased);
  await rebuildShadow(db);
  await checkBankDirectory(db, question, edge, erased);
});

studioPgTest('MAN-643 Kagami 投影目录、货架/边/证据/覆盖点查在投影态、擦除回退与撤权下严格等价', async db => {
  const ctx = await fixture(db);
  await linkedQuestion(ctx);
  const other = { learner: learnerId(id('other-learner-man643')) };
  const [matId, refMatId, pageId, refPageId, noteId, noteEdge, turnEdge, holdId, heldTarget, c1, c2, turnId, chkId,
    erased] = mapIds(['mat', 'ref-mat', 'page', 'ref-page', 'org-note', 'ne', 'te', 'hold', 'held-obj', 'c1', 'c2',
    'turn', 'chk', 'erased-p6'], id);
  const [edgeId, edgeNew] = [id('pe'), id('pe-new')].sort() as [FactId, FactId];
  await ctx.createConcept('erased-p6', erased, '待擦除概念');
  const ch = (b?: string) => ep('chapter', pageId, b);
  await lockedWrite(db, async (tx, tick) => {
    await seedFactRows(tx, tick, [
      [matId, 'activity.textMaterial', { title: '原件', text: '正交' }, USE],
      [refMatId, 'activity.textMaterial', { title: '引用原件', text: '摘录' }, USE],
      [pageId, 'content.textbookPage', {
        title: '微积分笔记', basis: [{ id: matId, rev: 1, type: 'activity.textMaterial', epoch: '0' }],
        blocks: [
          { id: 'b1', parentId: null, body: { kind: 'text', text: '定义' } },
          { id: 'b2', parentId: null, body: { kind: 'text', text: '新版定义' } },
        ],
      }, USE, { sticky: true }],
      [refPageId, 'content.textbookPage', {
        title: '引用页',
        blocks: [{
          id: 'r1', parentId: null, body: {
            kind: 'reference', role: 'citation', target: {
              fact: { learner: studioLearner, id: refMatId, rev: 1 },
              type: 'activity.textMaterial', anchor: { kind: 'whole' },
            },
          },
        }],
      }, USE],
      [noteId, 'activity.organizerNote', { title: '手记', markdown: '注', materialId: null }, USE],
      [turnId, 'activity.studyTurn', { sessionId: turnId, answer: '求助' }, USE],
      [edgeId, 'content.knowledgeEdge', edgeData('explains', ch('b1'), ep('concept', conceptId)), USE],
      [noteEdge, 'content.knowledgeEdge', edgeData('related_to', ch(), ep('note', noteId)), USE],
      [turnEdge, 'content.knowledgeEdge', edgeData('related_to', ch(), ep('note', turnId)), USE],
      holdSeed(holdId, heldTarget),
      [c1, 'companion.claim', { version: 1, text: '旧规则' }, ['teaching']],
      [c2, 'companion.claim', { version: 1, text: '新规则', supersedes: { id: c1 } }, STORE],
      [chkId, 'activity.interactiveCheck', {
        checkId: chkId, turnId, sessionId: turnId, occurredAt: '2026-06-01T00:00:00Z', conceptIds: [conceptId],
      }, ['teaching']],
    ]);
    await publishSlot(
      tx, tick, 'crisis-fb', 'activity.teachingFeedback', turnId, 'teach', { turnId }, { carePause: true }, [turnId],
    );
  });
  await lockedWrite(db, (tx, tick) => seedStudioFact(
    tx, tick, edgeNew, 'content.knowledgeEdge', edgeData('explains', ch('b2'), ep('concept', conceptId)), [...USE],
  ));
  await db.tx(other, async tx => {
    await ensureLearnerRow(tx, other.learner);
    await tx.withLearnerWrite(tick => seedStudioFact(
      tx, tick, id('other-hold'), 'companion.memoryHold', { target: id('other-target'), held: true }, ['storage'],
    ));
  });
  const receiptDoc = {
    materialId: matId, title: '方程移项讲义', purposePreset: 'learning' as const, learnerNote: '',
    original: { name: 'a.txt', mediaType: 'text/plain' as const, size: 8, sha256: '0'.repeat(64) },
    extraction: {
      status: 'ok' as const, method: 'learner' as const, text: '方程移项讲义', error: null,
      warnings: [], characterCount: 6, truncated: false, pages: null,
    },
  };

  const verify = async (hasErased: boolean, uncovered = false) => db.snapshot(scope, async tx => {
    const [full, shelf, primer] = await Promise.all([
      loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'teaching' }),
      loadFlowDirectorySnapshot(tx, {
        purpose: 'teaching', directory: { textbookShelf: [pageId] }, includeDerivations: ['activity.teachingFeedback'],
      }),
      loadFlowDirectorySnapshot(tx, { purpose: 'teaching', directory: { conceptPrimer: [conceptId] } }),
    ]);
    const shelfView = projectTextbookShelf(shelf.snap, pageId);
    expect([
      shelfView, shelfView.exerciseCount, shelfView.graphNeighbors.some(n => n.id === noteId),
      shelfView.graphNeighbors.some(n => n.id === turnId),
      primer.snap.neighborsById.get(conceptId)?.some(n => n.targetId === pageId),
      idsOf(await readEdgeDirectory(tx, { anchors: [pageId], purpose: 'teaching' })),
    ]).toEqual([
      projectTextbookShelf(full.snap, pageId), 1, true, false, true, [edgeId, edgeNew, noteEdge, turnEdge].sort(),
    ]);

    const st = { state: 'structural' as const, sourceTypes: ['content.textbookPage'], purpose: 'teaching' };
    const stIds = (q: Omit<Parameters<typeof readEdgeDirectory>[1], 'state' | 'sourceTypes' | 'purpose'>) =>
      readEdgeDirectory(tx, { ...st, ...q }).then(idsOf);
    for (const [q, expected] of [
      [{ anchors: [matId], direction: 'in', relations: ['basis'] }, [pageId]],
      [{ anchors: [refMatId], direction: 'in', relations: ['references'] }, [refPageId]],
      [{ anchors: [refPageId], direction: 'out', relations: ['references'] }, [refPageId]],
      [{ anchors: [pageId], direction: 'out', relations: ['references'] }, []],
      [
        { anchors: [matId, refPageId], direction: 'both', relations: ['basis', 'references'] },
        [pageId, refPageId].sort(),
      ],
    ] as const) expect(await stIds(q as Parameters<typeof stIds>[0])).toEqual(expected);
    if (uncovered) {
      await expect(stIds({ anchors: [matId], direction: 'in', relations: ['redirect'] })).rejects.toThrow();
      await expect(stIds({ anchors: [matId], direction: 'in' })).rejects.toThrow();
    }
    const refMatSnap = await storageRead(tx).fact(refMatId, { mode: 'following' });
    const paged: string[] = [];
    for await (const row of iterateObjectCatalog(tx, { types: ['companion.claim'], order: 'id', pageSize: 1 })) {
      paged.push(row.id);
    }
    expect([
      (await (await sourceShelf(tx, [refMatId]))(refMatSnap)).borrowedSliceCount,
      (await projectReceipt(tx, receiptDoc, true, matId)).target?.book.blockId,
      await countCatalogSubkinds(tx, 'content.asset', ['concept', 'question'], 'teaching'),
      idsOf(await listObjectCatalogHeads(tx, { sticky: true, purpose: 'teaching' })), paged,
      [...await readActiveMemoryHoldTargets(tx)],
      idsOf(await readSupersedingFacts(tx, { types: ['companion.claim'], targets: [c1] })),
      idsOf(await readInteractiveCheckEvidence(tx, [turnId], 'teaching')),
    ]).toEqual([
      1, 'b2', { concept: hasErased ? 2 : 1, question: 1 }, [pageId],
      [c1, c2].sort(), [heldTarget], [c2], [chkId],
    ]);
  });

  await backfillCatalog(db, scope);
  expect(await countTable(db, 'SELECT count(*)::int AS c FROM object_edge WHERE learner_id=$1')).toBeGreaterThan(0);
  await verify(true);
  await eraseIds(db, 'erase-p6', erased);
  expect(await countTable(db, 'SELECT count(*)::int AS c FROM object_edge WHERE learner_id=$1')).toBe(0);
  await verify(false, true);
  await rebuildShadow(db);
  await verify(false);
  await mutateFactAccess(db, pageId, { purpose: ['storage'], bumpEpoch: true });
  await db.snapshot(scope, async tx => {
    expect([
      idsOf(await readObjectCatalog(tx, { types: ['content.textbookPage'], purpose: 'teaching' })),
      idsOf(await readObjectCatalog(tx, { types: ['content.textbookPage'], purpose: 'storage' })).sort(),
      await readEdgeDirectory(tx, {
        anchors: [matId], direction: 'in', relations: ['basis'], state: 'structural',
        sourceTypes: ['content.textbookPage'], purpose: 'teaching',
      }),
    ]).toEqual([[refPageId], [pageId, refPageId].sort(), []]);
  });
});

studioPgTest('MAN-643 P6-b 扩展子图/JSON目录与撤权不复活、高扇出擦除、重建防墓碑绕过', async db => {
  const ctx = await fixture(db);
  const linked = await linkedQuestion(ctx);
  const [q1, q2, vEdge, paper, attempt, note, bulkPage, fanoutRoot, holdTarget, pres] = mapIds([
    'source', 'variant-q', 'variant-edge', 'p6b-paper', 'p6b-attempt', 'p6b-note',
    'bulk-page', 'fanout-root', 'held-c', 'p6b-pres',
  ], id);
  const [c1, c2, c3] = [id('cl-a'), id('cl-b'), id('cl-c')].sort() as [FactId, FactId, FactId];
  await ctx.createConcept('held-c', holdTarget, '暂缓概念');
  await ctx.createConcept('fanout-root', fanoutRoot, '高扇出源');
  await ctx.savePaper('p6b-paper', paper, [linked]);
  const fanoutNodes = Array.from({ length: 12 }, (_, i) => id(`fanout-node-${i}`));
  const fanoutEdges = Array.from({ length: 12 }, (_, i) => id(`fanout-edge-${i}`));
  await lockedWrite(db, (tx, tick) => seedFactRows(tx, tick, [
    [q2, 'content.asset', { kind: 'question', title: '变式题', blocks: [] }, USE],
    [vEdge, 'content.knowledgeEdge',
      edgeData('variant_of', ep('question', q2), ep('question', q1), { scope: 'bank' }), USE],
    [attempt, 'activity.workbookAttempt', {
      paperId: paper, paperRev: 1, submittedAt: '2026-06-01T00:00:00Z',
      paper: { title: 'P6b', materialId: null, savedAt: '2026-06-01T00:00:00Z', questions: [linked] },
      answers: { q1: '1' }, feedback: [{ questionId: 'q1', result: 'incorrect', errorStage: 'modeling' }],
    }, USE],
    [note, 'activity.organizerNote', { title: '错题记', markdown: '注', source: { id: conceptId } }, USE],
    [bulkPage, 'activity.workspaceEntry',
      { kind: 'page', title: '无关页', body: '正文', tags: [], links: [], basis: [] }, STORE],
    [pres, 'activity.workbookPresentation', {
      kind: 'question', phase: 'displayed', paper: { id: paper, rev: 1 }, items: ['q1'],
    }, STORE],
    [c1, 'companion.claim', { version: 1, text: '旧偏好' }, USE],
    [c2, 'companion.claim', { version: 1, text: '私密更正', supersedes: { id: c1 } }, STORE],
    [c3, 'companion.claim', { version: 1, text: '新偏好' }, USE],
    ...fanoutNodes.flatMap((fNode, i): StudioFactSeed[] => [
      [fNode, 'content.asset', conceptAsset(`F${i}`), USE],
      [fanoutEdges[i]!, 'content.knowledgeEdge',
        edgeData('related_to', ep('concept', fanoutRoot), ep('concept', fNode), { scope: 'fanout' }), USE],
    ]),
  ]));
  const staleManifest = {
    version: 1 as const, learner: studioLearner, purpose: 'teaching', gatherTick: '1' as Tick,
    inputs: [{ kind: 'fact' as const, id: q1, rev: 1, mode: 'following' as const, accessEpoch: '0' as Tick }],
  };
  const checkParity = async (hasFanout: boolean) => db.snapshot(scope, async tx => {
    const held = new Set<string>([holdTarget]);
    const [full, plan, mem, mine, recSnap, nm, bt] = await Promise.all([
      loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'storage', excludedIds: held }),
      loadFlowDirectorySnapshot(tx, {
        purpose: 'storage', directory: 'planning', includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
        propagateHolds: true, excludedIds: held,
      }),
      loadFlowDirectorySnapshot(tx, { purpose: 'teaching', directory: 'memorize' }),
      loadFlowDirectorySnapshot(tx, { purpose: 'teaching', directory: 'livingMine' }),
      loadFlowDirectorySnapshot(tx, {
        directory: { records: [q1] }, includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
        snapshotRevalidate: true, propagateHolds: true, excludedIds: held,
      }),
      loadFlowDirectorySnapshot(tx, {
        purpose: 'teaching', directory: { nearMiss: { paperId: paper, sourceQuestionId: q1 } },
      }),
      loadFlowDirectorySnapshot(tx, {
        purpose: 'storage', directory: { backtrace: { paperId: paper, conceptIds: [conceptId], questionIds: [q1] } },
      }),
    ]);
    expect([
      plan.snap.factsById.has(bulkPage), plan.snap.factsById.has(conceptId), plan.snap.factsById.has(fanoutRoot),
      plan.snap.suppressedConceptTitles,
      (await readEdgeDirectory(tx, { anchors: [fanoutRoot], purpose: 'teaching' })).length,
      mem.snap.factsById.has(attempt) && mem.snap.factsById.has(conceptId),
      mine.snap.factsById.has(note) && mine.snap.factsById.has(attempt),
      nm.snap.factsById.has(q2) && nm.snap.factsById.has(attempt),
      bt.snap.factsById.has(q2) && bt.snap.factsById.has(attempt) && bt.snap.factsById.has(paper),
      projectRecordFlow(q1, recSnap.snap), summarizeRecordFlowForList([q1], recSnap.snap),
      idsOf(await readObjectCatalog(tx, {
        types: ['activity.workbookPresentation'], purpose: 'storage', jsonField: [['paper', 'id'], paper],
      })),
      idsOf(await readObjectCatalog(tx, { types: ['companion.claim'], order: 'id_desc', beforeId: c3 })),
      idsOf(await queryCurrentMemoryClaims(tx, {})), idsOf(await queryCurrentMemoryClaims(tx, { learner: true })),
    ]).toEqual([
      false, true, hasFanout, full.snap.suppressedConceptTitles, hasFanout ? 12 : 0, true, true, true, true,
      projectRecordFlow(q1, full.snap), summarizeRecordFlowForList([q1], full.snap),
      [pres], [c2, c1], [c3], [c3, c2],
    ]);
  });

  await backfillCatalog(db, scope);
  await checkParity(true);
  await mutateFactAccess(db, q1, { purpose: ['storage'], bumpEpoch: true });
  await db.snapshot(scope, async tx => {
    expect([
      (await revalidateManifest(tx, staleManifest, 'teaching')).kind === 'valid',
      (await loadFlowDirectorySnapshot(tx, {
        purpose: 'teaching', directory: { nearMiss: { paperId: paper, sourceQuestionId: q1 } },
      })).snap.factsById.has(q1),
    ]).toEqual([false, false]);
  });
  await mutateFactAccess(db, q1, { purpose: USE, bumpEpoch: true });
  expect((await db.snapshot(scope, tx => revalidateManifest(tx, staleManifest, 'teaching'))).kind).not.toBe('valid');

  await eraseIds(db, 'erase-fanout', fanoutRoot, [fanoutRoot, ...fanoutEdges]);
  await checkParity(false);
  await rebuildShadow(db);
  await backfillCatalog(db, scope);
  await checkParity(false);
  const headCount = await countTable(db,
    'SELECT count(*)::int AS c FROM object_head WHERE learner_id=$1 AND object_id=$2', [studioLearner, fanoutRoot]);
  const edgeCount = await countTable(db,
    'SELECT count(*)::int AS c FROM object_edge WHERE learner_id=$1 AND (from_id=$2 OR to_id=$2)',
    [studioLearner, fanoutRoot]);
  expect(headCount + edgeCount).toBe(0);
});

studioPgTest('MAN-643 P6-b R1 缺陷闭环：livingMine 原件/FIR 压缩/变式同族与 covered-ledger 严格等价', async db => {
  const [
    noteMat, otherMat, intakeMat, imgMat, imgPage, n1, n2, n3, privNote, motifC, pre1, pre2, pre3, studyRec,
    q0, q1, q2, q3, ve01, ve23, nmPaper, btPaper2, btAtt2, kcC, kcPaper, kcAtt, kcAppeal, kcReb, kcHelp,
    heldC, holdFact, revokedC, erasedC,
  ] = mapIds([
    'nmat', 'omat', 'imat', 'imgm', 'imgp', 'n1', 'n2', 'n3', 'pnote', 'motif', 'pre1', 'pre2', 'pre3', 'srec',
    'q0', 'q1', 'q2', 'q3', 've01', 've23', 'nmp', 'btp2', 'bta2', 'kcc', 'kcp', 'kca', 'kcap', 'kcr', 'kch',
    'held', 'holdf', 'rev', 'eras',
  ], k => id(`r1-${k}`));
  const mkPaper = (title: string, qid: FactId) => ({
    title, materialId: null, savedAt: '2026-05-02T00:00:00Z',
    questions: [{
      id: 'item-1', prompt: title, kind: 'bank', sourceQuestionRef: { id: qid, rev: 1 },
      sourceAccessEpoch: '0', conceptIds: [],
    }],
  });
  const p2Data = mkPaper('同族卷', q3);
  const kcPaperData = {
    title: 'KC卷', materialId: null, savedAt: '2026-05-04T00:00:00Z',
    questions: [{
      id: 'item-kc', prompt: 'KC题', conceptIds: [], intakeBasis: [{ id: intakeMat, rev: 1, accessEpoch: '0' }],
    }],
    assessmentRelease: { items: [{ itemId: 'item-kc', criteria: [{ criterionId: 'cr1', kcLinks: [{ kcId: kcC }] }] }] },
  };
  const vEdge = (from: FactId, to: FactId, changed: string) => edgeData(
    'variant_of', ep('question', from), ep('question', to), {
      scope: 'bank',
      variant: {
        familyId: 'F', relation: 'single_condition', preserved: ['主干'], changed: [changed], spoilsNext: 'none',
      },
    },
  );
  await db.tx(scope, async tx => {
    await ensureLearnerRow(tx, studioLearner);
    await tx.withLearnerWrite(async tick => {
      await seedFactRows(tx, tick, [
        [noteMat, 'activity.textMaterial', { title: '笔记原件', text: '原件正文' }, USE],
        [otherMat, 'activity.textMaterial', { title: '无关原件', text: '不关联' }, USE],
        [intakeMat, 'activity.textMaterial', { title: '题源原件', text: '题干依据' }, USE],
        [imgMat, 'activity.textMaterial', { title: '配图原件', text: '图源' }, USE],
        [imgPage, 'activity.workspaceEntry', {
          kind: 'page', title: '配图页', body: '', tags: [], links: [], basis: [],
          blocks: [{
            id: 'img-1', parentId: null, body: {
              kind: 'image', alt: '图', source: {
                fact: { learner: studioLearner, id: imgMat, rev: 1 },
                type: 'activity.textMaterial', anchor: { kind: 'whole' },
              },
            },
          }],
        }, USE],
        ...([[n1, '笔记1'], [n2, '笔记2'], [n3, '笔记3']] as const).map(([nid, t]): StudioFactSeed => [
          nid, 'activity.organizerNote', { title: t, markdown: t, source: { id: noteMat, title: '笔记原件' } }, USE,
        ]),
        [privNote, 'activity.organizerNote',
          { title: '私密', markdown: '私密', source: { id: otherMat, title: '无关原件' } }, STORE],
        ...([
          [motifC, '综合母题'], [pre1, '前置1'], [pre2, '前置2'], [pre3, '前置3'],
          [kcC, '评分标准概念'], [heldC, '暂缓点'], [revokedC, '仅保存点'], [erasedC, '待擦除点'],
        ] as const).map(([cid, t]): StudioFactSeed => [
          cid, 'content.asset', conceptAsset(t), cid === revokedC ? STORE : USE,
        ]),
        [studyRec, 'activity.studyRecord', { submittedAt: '2026-05-10T00:00:00Z', minutes: 15 }, USE],
        ...[pre1, pre2, pre3].map((pre, idx): StudioFactSeed => [
          id(`r1-pe-${idx}`), 'content.knowledgeEdge',
          edgeData('prerequisite', ep('concept', pre), ep('concept', motifC),
            { scope: 'graph', verified: true, weight: 0.9 }), USE,
        ]),
        ...([[q0, '题0'], [q1, '题1'], [q2, '题2'], [q3, '题3']] as const).map(([qid, title]): StudioFactSeed => [
          qid, 'content.asset', { kind: 'question', title, blocks: [] }, USE,
        ]),
        [ve01, 'content.knowledgeEdge', vEdge(q0, q1, '系数'), USE],
        [ve23, 'content.knowledgeEdge', vEdge(q2, q3, '边界'), USE],
        [nmPaper, 'activity.workbookPaper', mkPaper('源卷', q0), USE],
        [btPaper2, 'activity.workbookPaper', p2Data, USE],
        [btAtt2, 'activity.workbookAttempt', {
          paperId: btPaper2, paperRev: 1, submittedAt: '2026-05-03T00:00:00Z', paper: p2Data,
          answers: { 'item-1': '42' }, feedback: [{ questionId: 'item-1', result: 'correct' }],
        }, USE],
        [kcPaper, 'activity.workbookPaper', kcPaperData, USE],
        [kcAtt, 'activity.workbookAttempt', {
          paperId: kcPaper, paperRev: 1, submittedAt: '2026-05-05T00:00:00Z', paper: kcPaperData,
          answers: { 'item-kc': 'x' }, feedback: [{ questionId: 'item-kc', result: 'incorrect' }],
        }, USE],
        [kcAppeal, 'learner.workbookAppealGrade', {
          paperId: kcPaper, attemptId: kcAtt, attemptRev: 1, itemId: 'item-kc', verdict: 'correct',
          resolvedAt: '2026-05-06T00:00:00.000Z',
          basis: {
            version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
            inputs: [{ kind: 'fact', id: kcAtt, rev: 1, mode: 'pinned', accessEpoch: '0' }],
          },
        }, USE],
        [kcReb, 'learner.cognitiveRebuttal', {
          conceptId: kcC, targetSubmissionId: kcAtt, declaredAt: '2026-05-06T01:00:00Z', reason: '复核',
        }, USE],
        [kcHelp, 'activity.helpExposure', {
          kind: 'displayed', mount: { activityId: kcPaper, item: { itemId: 'item-kc' } },
          step: { kind: 'hint' }, alsoAppliesTo: [],
        }, USE],
        holdSeed(holdFact, heldC),
      ]);
      for (const [idx, pre] of [pre1, pre2, pre3].entries()) {
        await publishSlot(tx, tick, `r1-fc-${idx}`, 'predict.forecast', pre, 'cognition', { conceptId: pre }, {
          method: { id: 'cognition', version: '6.1' },
          input: {
            target: { condition: 'same-item', dimensions: { kcId: pre } },
            observedThrough: tick, window: { requestedAt: '2026-06-01T00:00:00Z' },
            observations: [{
              submission: { id: studyRec, rev: 1 }, submittedAt: '2026-05-10T00:00:00Z',
              admittedAt: tick, result: 'incorrect', exposure: { kind: 'independent' }, dimensions: { kcId: pre },
            }],
          },
          estimate: { kind: 'probabilistic', probability: 0.35, masteryProb: 0.35, controlState: { n_indep: 1 } },
        }, [pre, studyRec]);
      }
      await publishSlot(tx, tick, 'r1-cog', 'learner.cognition', 'global', 'cognition', {}, {
        method_version: 'cognition@6.1',
        beliefs_v2: [{ kc_id: motifC, state: 'prior_belief', prior_reason: 'graph', probability: 0.5 }],
      }, [motifC]);
    });
  });
  await eraseIds(db, 'r1-erase', erasedC);
  const runCompression = (snap: FlowGraphSnapshot, now: string) => {
    let lastOpenedAt = '';
    for (const fact of snap.factsById.values()) {
      if (fact.type !== 'activity.workbookAttempt' && fact.type !== 'activity.studyRecord') continue;
      const at = factSubmittedAt(fact.data);
      if (at && at > lastOpenedAt) lastOpenedAt = at;
    }
    return {
      lastOpenedAt,
      selection: lastOpenedAt
        ? selectCompressionMotif({ ...collectCompressionInputs(snap, now), lastOpenedAt, now })
        : null,
    };
  };
  const captureAll = () => db.snapshot(scope, async tx => {
    const asOf = '2026-06-01T00:00:00Z';
    const [mineIds, planIds, memIds, recIds, nmIds, btIds] = (await Promise.all([
      readFlowDirectory(tx, 'livingMine', 'teaching'),
      readFlowDirectory(tx, 'planning', 'teaching'),
      readFlowDirectory(tx, 'memorize', 'teaching'),
      readFlowDirectory(tx, { records: [kcC] }, 'teaching'),
      readFlowDirectory(tx, { nearMiss: { paperId: nmPaper, sourceQuestionId: q0 } }, 'teaching'),
      readFlowDirectory(tx, { backtrace: { paperId: nmPaper, conceptIds: [kcC], questionIds: [q0] } }, 'teaching'),
    ])).map(idsOf) as [string[], string[], string[], string[], string[], string[]];
    const [full, planSnap, memSnap, mineSnap, nmSnap] = await Promise.all([
      loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'teaching' }),
      loadFlowDirectorySnapshot(tx, {
        purpose: 'teaching', directory: 'planning', includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
      }),
      loadFlowDirectorySnapshot(tx, {
        purpose: 'teaching', directory: 'memorize', includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
      }),
      loadFlowDirectorySnapshot(tx, { purpose: 'teaching', directory: 'livingMine' }),
      loadFlowDirectorySnapshot(tx, {
        purpose: 'teaching', directory: { nearMiss: { paperId: nmPaper, sourceQuestionId: q0 } },
      }),
    ]);
    const fullComp = runCompression(full.snap, asOf);
    const nmEdges = [...nmSnap.snap.factsById.values()]
      .filter(f => f.type === 'content.knowledgeEdge')
      .map(f => ({ id: f.id as FactId, edge: parseKnowledgeEdge(f.data) }));
    const hit = await findUnexposedVariantInPool({
      sourceQuestionId: q0, edges: nmEdges, isExposed: qid => qid === q1,
    });
    expect([
      mineIds.includes(noteMat), mineIds.includes(otherMat),
      gatherCompressionCandidates(mineSnap.snapshots, 'teaching').find(c => c.targetId === noteMat)?.targetTitle,
      authoringWitnesses(mineSnap.snapshots, [n1, n2, n3, noteMat]).map(w => w.id),
      [fullComp.lastOpenedAt, fullComp.selection?.motifConceptId, fullComp.selection?.coveredCount],
      [runCompression(planSnap.snap, asOf), runCompression(memSnap.snap, asOf)],
      [projectRecordFlow(motifC, planSnap.snap)?.mastery.beliefState,
        projectRecordFlow(motifC, memSnap.snap)?.mastery.beliefState],
      Boolean(hit && [q2, q3].includes(hit.questionId)),
      btIds, planIds, recIds,
    ]).toEqual([
      true, false, '笔记原件', expect.arrayContaining([noteMat]),
      ['2026-05-10T00:00:00.000Z', motifC, 3], [fullComp, fullComp], ['prior_belief', 'prior_belief'], true,
      expect.arrayContaining([q0, q1, q2, q3, ve01, ve23, btPaper2, btAtt2, kcPaper, kcAtt, kcAppeal, intakeMat]),
      expect.arrayContaining([imgPage, imgMat, studyRec]),
      expect.arrayContaining([kcPaper, kcAtt, kcAppeal, kcReb, kcHelp, intakeMat]),
    ]);
    for (const ids of [mineIds, planIds, memIds, recIds, nmIds, btIds]) {
      for (const secret of [heldC, revokedC, erasedC]) expect(ids).not.toContain(secret);
    }
    return { mine: mineIds, plan: planIds, mem: memIds, rec: recIds, nm: nmIds, bt: btIds };
  });
  await backfillCatalog(db, scope);
  expect(await countTable(db, 'SELECT count(*)::int AS c FROM object_head WHERE learner_id=$1')).toBeGreaterThan(0);
  const coveredRes = await captureAll();
  await db.query('DELETE FROM object_head WHERE learner_id=$1', [studioLearner]);
  expect([await countTable(db, 'SELECT count(*)::int AS c FROM object_head WHERE learner_id=$1'), await captureAll()])
    .toEqual([0, coveredRes]);
  await backfillCatalog(db, scope);
  expect(await captureAll()).toEqual(coveredRes);
});
