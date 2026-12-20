import {
  backfillCatalog, commandId, countCatalogSubkinds, derivationId, ensureLearnerRow, eraseOriginal, iterateObjectCatalog,
  learnerId, listObjectCatalogHeads, readActiveMemoryHoldTargets, readEdgeDirectory, readInteractiveCheckEvidence,
  readObjectCatalog, readSupersedingFacts, revalidateManifest, storeSettledValue, type FactId, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  FLOW_DERIVATION_SLOT_TYPES, projectRecordFlow, projectTextbookShelf, summarizeRecordFlowForList,
} from '@mangekyo/module-learner/views/record-flow';
import { expect } from 'vitest';
import { studioPgTest, mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { projectReceipt } from '../../core/capture-receipt.ts';
import { storageRead, studioLearner } from '../../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot, loadFlowDirectorySnapshot } from '../../core/record-flow.ts';
import { queryCurrentMemoryClaims } from '../../knowledge/claim-evidence.ts';
import { questionBankSnapshot } from '../../knowledge/iqdb-read.ts';
import { sourceShelf } from '../../knowledge/source-interrogation.ts';
import { conceptId, fixture, id, linkedQuestion } from './workbook-evidence.ts';

studioPgTest('MAN-642 题库目录和定向选题只打开获准关系，空选择、暂缓与失权不回退到完整记录流', async db => {
  const ctx = await fixture(db);
  await linkedQuestion(ctx);
  const question = id('source'), edge = id('target');
  const scope = { learner: studioLearner };
  await db.snapshot(scope, async tx => {
    const purpose = 'teaching';
    const directory = { questions: [question] };
    const full = await questionBankSnapshot(tx, { purpose });
    expect(full.conceptsFor(question)).toEqual([conceptId]);
    const related = new Set<string>([question, edge, conceptId]);
    for (const group of ['bank' as const, directory]) {
      const slice = await questionBankSnapshot(tx, { purpose, directory: group });
      expect(slice.conceptsFor(question)).toEqual(full.conceptsFor(question));
      expect([...slice.snapshots.keys()]).toEqual([...full.snapshots.keys()]
        .filter(key => related.has(key)));
    }
    for (const target of [question, edge, conceptId]) {
      const held = await questionBankSnapshot(tx, { purpose, directory }, new Set([target]));
      expect(held.conceptsFor(question)).toEqual([]);
    }
    const named = await questionBankSnapshot(tx, { purpose, directory: 'names' });
    expect([...named.snapshots.keys()]).toContain(conceptId);
    expect(named.snapshots.has(question)).toBe(false);
    const empty = await questionBankSnapshot(tx, { purpose, directory: { questions: [] } });
    expect(empty.snapshots.size).toBe(0);
  });
  await mutateFactAccess(db, conceptId, { purpose: ['storage'], bumpEpoch: true });
  const revoked = await db.snapshot(scope, tx => questionBankSnapshot(tx, { purpose: 'teaching', directory: 'bank' }));
  expect(revoked.conceptsFor(question)).toEqual([]);
});

studioPgTest('MAN-642 擦除与重建代未追平窗口回退原账本保持题库目录完整', async db => {
  const ctx = await fixture(db);
  await linkedQuestion(ctx);
  const question = id('source'), edge = id('target'), scope = { learner: studioLearner };
  const purpose = 'teaching', erased = id('erased-concept');
  const check = async () => {
    const full = await db.snapshot(scope, tx => questionBankSnapshot(tx, { purpose }));
    expect(full.snapshots.has(erased)).toBe(false);
    expect(full.conceptsFor(question)).toEqual([conceptId]);
    const related = new Set<string>([question, edge, conceptId]);
    await db.snapshot(scope, async tx => {
      const directory = { questions: [question] };
      for (const group of ['bank' as const, directory]) {
        const slice = await questionBankSnapshot(tx, { purpose, directory: group });
        expect(slice.conceptsFor(question)).toEqual(full.conceptsFor(question));
        expect([...slice.snapshots.keys()]).toEqual(
          [...full.snapshots.keys()].filter(key => related.has(key)),
        );
      }
      const named = await questionBankSnapshot(tx, { purpose, directory: 'names' });
      expect([...named.snapshots.keys()]).toContain(conceptId);
      expect([...named.snapshots.keys()]).not.toContain(erased);
      expect(named.snapshots.has(question)).toBe(false);
    });
  };
  await ctx.createConcept('erased-concept', erased, '临时概念');
  const before = await db.snapshot(scope, tx => questionBankSnapshot(tx, { purpose, directory: 'names' }));
  expect([...before.snapshots.keys()]).toContain(erased);
  await eraseOriginal(db, scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase-concept')), root: erased, expectedRev: 1,
  }, async () => ({ ids: [erased], commandTypes: [], hasObject: false }), async () => {});
  const edges = (await db.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM object_edge WHERE learner_id=$1', [studioLearner])).rows[0]!;
  expect(edges.count).toBe(0);
  await check();
  await db.query('SELECT shadow_queue($1, clock) FROM learners WHERE id=$1', [studioLearner]);
  const work = (await db.query<{ id: string; generation: string }>(
    `SELECT id, generation::text FROM work WHERE learner_id=$1
      AND slot_type='kernel.projectionShadow' AND state='ready'
      ORDER BY generation DESC LIMIT 1`, [studioLearner])).rows[0]!;
  const rebuilt = (await db.query<{ ok: boolean }>('SELECT rebuild_shadow($1,$2,$3) ok',
    [studioLearner, work.id, work.generation])).rows[0]!;
  expect(rebuilt.ok).toBe(true);
  await check();
});

studioPgTest('MAN-643 Kagami 投影目录、货架/边/证据/覆盖点查在投影态、擦除回退与撤权下严格等价', async db => {
  const ctx = await fixture(db);
  await linkedQuestion(ctx);
  const scope = { learner: studioLearner }, other = { learner: learnerId(id('other-learner-man643')) };
  const matId = id('mat'), refMatId = id('ref-mat'), pageId = id('page'), refPageId = id('ref-page');
  const [edgeId, edgeNew] = [id('pe'), id('pe-new')].sort() as [FactId, FactId];
  const noteId = id('org-note'), noteEdge = id('ne'), turnEdge = id('te'), holdId = id('hold');
  const heldTarget = id('held-obj'), c1 = id('c1'), c2 = id('c2'), turnId = id('turn');
  const chkId = id('chk'), erased = id('erased-p6'), use = ['teaching', 'storage'];
  const ep = (kind: string, target: FactId, blockId?: string) =>
    ({ kind, sourceUse: { id: target, rev: 1, accessEpoch: '0' }, ...(blockId && { blockId }) });
  const edgeData = (kind: string, from: ReturnType<typeof ep>, to: ReturnType<typeof ep>) =>
    ({ kind, scope: 'textbook', from, to, sourceUses: [from.sourceUse, to.sourceUse] });
  await ctx.createConcept('erased-p6', erased, '待擦除概念');
  await db.tx(scope, async tx => tx.withLearnerWrite(async tick => {
    const seed = (fid: FactId, type: string, data: unknown, p = use, o?: { sticky?: boolean }) =>
      seedStudioFact(tx, tick, fid, type, data, p, o);
    await seed(matId, 'activity.textMaterial', { title: '原件', text: '正交' });
    await seed(refMatId, 'activity.textMaterial', { title: '引用原件', text: '摘录' });
    await seed(pageId, 'content.textbookPage', {
      title: '微积分笔记', blocks: [
        { id: 'b1', parentId: null, body: { kind: 'text', text: '定义' } },
        { id: 'b2', parentId: null, body: { kind: 'text', text: '新版定义' } },
      ], basis: [{ id: matId, rev: 1, type: 'activity.textMaterial', epoch: '0' }],
    }, use, { sticky: true });
    const refTarget = {
      fact: { learner: studioLearner, id: refMatId, rev: 1 },
      type: 'activity.textMaterial', anchor: { kind: 'whole' },
    };
    await seed(refPageId, 'content.textbookPage', {
      title: '引用页',
      blocks: [{ id: 'r1', parentId: null, body: { kind: 'reference', role: 'citation', target: refTarget } }],
    });
    await seed(noteId, 'activity.organizerNote', { title: '手记', markdown: '注', materialId: null });
    await seed(turnId, 'activity.studyTurn', { sessionId: turnId, answer: '求助' });
    await storeSettledValue(tx, tick, {
      kind: 'publish', id: derivationId(id('crisis-fb')), previous: null, key: turnId,
      slotType: 'activity.teachingFeedback', deriver: 'teach', scope: { turnId }, value: { carePause: true },
      manifest: {
        version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
        inputs: [{ kind: 'fact', id: turnId, rev: 1, mode: 'pinned', accessEpoch: '0' as Tick }],
      },
    }, { onSlotChanged: async () => {} });
    const ch = (b?: string) => ep('chapter', pageId, b);
    await seed(edgeId, 'content.knowledgeEdge', edgeData('explains', ch('b1'), ep('concept', conceptId)));
    await seed(noteEdge, 'content.knowledgeEdge', edgeData('related_to', ch(), ep('note', noteId)));
    await seed(turnEdge, 'content.knowledgeEdge', edgeData('related_to', ch(), ep('note', turnId)));
    await seed(holdId, 'companion.memoryHold', { target: heldTarget, held: true }, ['storage']);
    await seed(c1, 'companion.claim', { version: 1, text: '旧规则' }, ['teaching']);
    await seed(c2, 'companion.claim', { version: 1, text: '新规则', supersedes: { id: c1 } }, ['storage']);
    await seed(chkId, 'activity.interactiveCheck', {
      checkId: chkId, turnId, sessionId: turnId, occurredAt: '2026-06-01T00:00:00Z', conceptIds: [conceptId],
    }, ['teaching']);
  }));
  const newEdge = edgeData('explains', ep('chapter', pageId, 'b2'), ep('concept', conceptId));
  await db.tx(scope, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, edgeNew, 'content.knowledgeEdge', newEdge, use)));
  const receiptDoc = {
    materialId: matId, title: '方程移项讲义', purposePreset: 'learning' as const, learnerNote: '',
    original: { name: 'a.txt', mediaType: 'text/plain' as const, size: 8, sha256: '0'.repeat(64) },
    extraction: {
      status: 'ok' as const, method: 'learner' as const, text: '方程移项讲义', error: null,
      warnings: [], characterCount: 6, truncated: false, pages: null,
    },
  };
  await db.tx(other, async tx => {
    await ensureLearnerRow(tx, other.learner);
    await tx.withLearnerWrite(tick => seedStudioFact(
      tx, tick, id('other-hold'), 'companion.memoryHold', { target: id('other-target'), held: true }, ['storage'],
    ));
  });
  const verify = async (hasErased: boolean, uncovered = false) => db.snapshot(scope, async tx => {
    const [full, shelf, primer] = await Promise.all([
      loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'teaching' }),
      loadFlowDirectorySnapshot(tx, {
        purpose: 'teaching', directory: { textbookShelf: [pageId] }, includeDerivations: ['activity.teachingFeedback'],
      }),
      loadFlowDirectorySnapshot(tx, { purpose: 'teaching', directory: { conceptPrimer: [conceptId] } }),
    ]);
    const shelfView = projectTextbookShelf(shelf.snap, pageId);
    expect(shelfView).toEqual(projectTextbookShelf(full.snap, pageId));
    expect(shelfView.exerciseCount).toBe(1);
    expect(shelfView.graphNeighbors.some(n => n.id === noteId)).toBe(true);
    expect(shelfView.graphNeighbors.some(n => n.id === turnId)).toBe(false);
    expect(primer.snap.neighborsById.get(conceptId)?.some(n => n.targetId === pageId)).toBe(true);
    expect((await readEdgeDirectory(tx, { anchors: [pageId], purpose: 'teaching' })).map(r => r.id))
      .toEqual([edgeId, edgeNew, noteEdge, turnEdge].sort());
    const st = { state: 'structural' as const, sourceTypes: ['content.textbookPage'], purpose: 'teaching' };
    const stIds = (q: Omit<Parameters<typeof readEdgeDirectory>[1], 'state' | 'sourceTypes' | 'purpose'>) =>
      readEdgeDirectory(tx, { ...st, ...q }).then(r => r.map(x => x.id));
    expect(await stIds({ anchors: [matId], direction: 'in', relations: ['basis'] })).toEqual([pageId]);
    expect(await stIds({ anchors: [refMatId], direction: 'in', relations: ['references'] })).toEqual([refPageId]);
    expect(await stIds({ anchors: [refPageId], direction: 'out', relations: ['references'] })).toEqual([refPageId]);
    expect(await stIds({ anchors: [pageId], direction: 'out', relations: ['references'] })).toEqual([]);
    expect(await stIds({ anchors: [matId, refPageId], direction: 'both', relations: ['basis', 'references'] }))
      .toEqual([pageId, refPageId].sort());
    if (uncovered) {
      await expect(stIds({ anchors: [matId], direction: 'in', relations: ['redirect'] })).rejects.toThrow();
      await expect(stIds({ anchors: [matId], direction: 'in' })).rejects.toThrow();
    }
    const refMatSnap = await storageRead(tx).fact(refMatId, { mode: 'following' });
    expect((await (await sourceShelf(tx, [refMatId]))(refMatSnap)).borrowedSliceCount).toBe(1);
    expect((await projectReceipt(tx, receiptDoc, true, matId)).target?.book.blockId).toBe('b2');
    expect(await countCatalogSubkinds(tx, 'content.asset', ['concept', 'question'], 'teaching'))
      .toEqual({ concept: hasErased ? 2 : 1, question: 1 });
    expect((await listObjectCatalogHeads(tx, { sticky: true, purpose: 'teaching' })).map(r => r.id)).toEqual([pageId]);
    const paged: string[] = [];
    for await (const row of iterateObjectCatalog(tx, { types: ['companion.claim'], order: 'id', pageSize: 1 })) {
      paged.push(row.id);
    }
    expect(paged).toEqual([c1, c2].sort());
    expect([...await readActiveMemoryHoldTargets(tx)]).toEqual([heldTarget]);
    const supers = await readSupersedingFacts(tx, { types: ['companion.claim'], targets: [c1] });
    expect(supers.map(r => r.id)).toEqual([c2]);
    expect((await readInteractiveCheckEvidence(tx, [turnId], 'teaching')).map(r => r.id)).toEqual([chkId]);
  });
  await backfillCatalog(db, scope);
  expect((await db.query<{ c: number }>('SELECT count(*)::int AS c FROM object_edge WHERE learner_id=$1',
    [studioLearner])).rows[0]!.c).toBeGreaterThan(0);
  await verify(true);
  await eraseOriginal(db, scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase-p6')), root: erased, expectedRev: 1,
  }, async () => ({ ids: [erased], commandTypes: [], hasObject: false }), async () => {});
  expect((await db.query<{ c: number }>('SELECT count(*)::int AS c FROM object_edge WHERE learner_id=$1',
    [studioLearner])).rows[0]!.c).toBe(0);
  await verify(false, true);
  await db.query('SELECT shadow_queue($1, clock) FROM learners WHERE id=$1', [studioLearner]);
  const w = (await db.query<{ id: string; generation: string }>(
    `SELECT id, generation::text FROM work WHERE learner_id=$1
      AND slot_type='kernel.projectionShadow' AND state='ready' ORDER BY generation DESC LIMIT 1`, [studioLearner],
  )).rows[0]!;
  const ok = (await db.query<{ ok: boolean }>(
    'SELECT rebuild_shadow($1,$2,$3) ok', [studioLearner, w.id, w.generation],
  )).rows[0]!.ok;
  expect(ok).toBe(true);
  await verify(false);
  await mutateFactAccess(db, pageId, { purpose: ['storage'], bumpEpoch: true });
  await db.snapshot(scope, async tx => {
    expect((await readObjectCatalog(tx, { types: ['content.textbookPage'], purpose: 'teaching' })).map(r => r.id))
      .toEqual([refPageId]);
    const stored = await readObjectCatalog(tx, { types: ['content.textbookPage'], purpose: 'storage' });
    expect(stored.map(r => r.id).sort()).toEqual([pageId, refPageId].sort());
    expect(await readEdgeDirectory(tx, {
      anchors: [matId], direction: 'in', relations: ['basis'], state: 'structural',
      sourceTypes: ['content.textbookPage'], purpose: 'teaching',
    })).toEqual([]);
  });
});

studioPgTest('MAN-643 P6-b 扩展子图/JSON目录与撤权不复活、高扇出擦除、重建防墓碑绕过', async db => {
  const ctx = await fixture(db);
  const linked = await linkedQuestion(ctx);
  const q1 = id('source'), q2 = id('variant-q'), vEdge = id('variant-edge');
  const paper = id('p6b-paper'), attempt = id('p6b-attempt'), note = id('p6b-note');
  const bulkPage = id('bulk-page'), fanoutRoot = id('fanout-root'), holdTarget = id('held-c');
  const [c1, c2, c3] = [id('cl-a'), id('cl-b'), id('cl-c')].sort() as [FactId, FactId, FactId];
  const pres = id('p6b-pres'), scope = { learner: studioLearner }, use = ['storage', 'teaching'];
  const ep = (kind: string, target: FactId) =>
    ({ kind, sourceUse: { id: target, rev: 1, accessEpoch: '0' } });
  await ctx.createConcept('held-c', holdTarget, '暂缓概念');
  await ctx.createConcept('fanout-root', fanoutRoot, '高扇出源');
  await ctx.savePaper('p6b-paper', paper, [linked]);
  await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    const seed = (fid: FactId, type: string, data: unknown, p = use) => seedStudioFact(tx, tick, fid, type, data, p);
    await seed(q2, 'content.asset', { kind: 'question', title: '变式题', blocks: [] });
    await seed(vEdge, 'content.knowledgeEdge', {
      kind: 'variant_of', scope: 'bank', from: ep('question', q2), to: ep('question', q1),
      sourceUses: [ep('question', q2).sourceUse, ep('question', q1).sourceUse],
    });
    await seed(attempt, 'activity.workbookAttempt', {
      paperId: paper, paperRev: 1, submittedAt: '2026-06-01T00:00:00Z',
      paper: { title: 'P6b', materialId: null, savedAt: '2026-06-01T00:00:00Z', questions: [linked] },
      answers: { q1: '1' }, feedback: [{ questionId: 'q1', result: 'incorrect', errorStage: 'modeling' }],
    });
    await seed(note, 'activity.organizerNote', { title: '错题记', markdown: '注', source: { id: conceptId } });
    await seed(bulkPage, 'activity.workspaceEntry', {
      kind: 'page', title: '无关页', body: '正文', tags: [], links: [], basis: [],
    }, ['storage']);
    await seed(pres, 'activity.workbookPresentation', {
      kind: 'question', phase: 'displayed', paper: { id: paper, rev: 1 }, items: ['q1'],
    }, ['storage']);
    await seed(c1, 'companion.claim', { version: 1, text: '旧偏好' }, use);
    await seed(c2, 'companion.claim', { version: 1, text: '私密更正', supersedes: { id: c1 } }, ['storage']);
    await seed(c3, 'companion.claim', { version: 1, text: '新偏好' }, use);
    for (let i = 0; i < 12; i += 1) {
      const fNode = id(`fanout-node-${i}`);
      await seed(fNode, 'content.asset', { kind: 'concept', title: `F${i}`, blocks: [] });
      await seed(id(`fanout-edge-${i}`), 'content.knowledgeEdge', {
        kind: 'related_to', scope: 'fanout', from: ep('concept', fanoutRoot), to: ep('concept', fNode),
        sourceUses: [ep('concept', fanoutRoot).sourceUse, ep('concept', fNode).sourceUse],
      });
    }
  }));
  const fanoutEraseIds: FactId[] = [fanoutRoot, ...Array.from({ length: 12 }, (_, i) => id(`fanout-edge-${i}`))];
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
    expect(plan.snap.factsById.has(bulkPage)).toBe(false);
    expect(plan.snap.factsById.has(conceptId)).toBe(true);
    expect(plan.snap.suppressedConceptTitles).toEqual(full.snap.suppressedConceptTitles);
    expect(plan.snap.factsById.has(fanoutRoot)).toBe(hasFanout);
    expect((await readEdgeDirectory(tx, { anchors: [fanoutRoot], purpose: 'teaching' })).length)
      .toBe(hasFanout ? 12 : 0);
    expect(mem.snap.factsById.has(attempt) && mem.snap.factsById.has(conceptId)).toBe(true);
    expect(mine.snap.factsById.has(note) && mine.snap.factsById.has(attempt)).toBe(true);
    expect(projectRecordFlow(q1, recSnap.snap)).toEqual(projectRecordFlow(q1, full.snap));
    expect(summarizeRecordFlowForList([q1], recSnap.snap)).toEqual(summarizeRecordFlowForList([q1], full.snap));
    expect(nm.snap.factsById.has(q2) && nm.snap.factsById.has(attempt)).toBe(true);
    expect(bt.snap.factsById.has(q2) && bt.snap.factsById.has(attempt) && bt.snap.factsById.has(paper)).toBe(true);
    const matchedPres = await readObjectCatalog(tx, {
      types: ['activity.workbookPresentation'], purpose: 'storage', jsonField: [['paper', 'id'], paper],
    });
    expect(matchedPres.map(r => r.id)).toEqual([pres]);
    const claimsDesc = await readObjectCatalog(tx, { types: ['companion.claim'], order: 'id_desc', beforeId: c3 });
    expect(claimsDesc.map(r => r.id)).toEqual([c2, c1]);
    expect((await queryCurrentMemoryClaims(tx, {})).map(r => r.id)).toEqual([c3]);
    expect((await queryCurrentMemoryClaims(tx, { learner: true })).map(r => r.id)).toEqual([c3, c2]);
  });
  await backfillCatalog(db, scope);
  await checkParity(true);
  // 撤权即阻断，重授推进访问代次且绝不复活旧候选清单。
  await mutateFactAccess(db, q1, { purpose: ['storage'], bumpEpoch: true });
  await db.snapshot(scope, async tx => {
    expect((await revalidateManifest(tx, staleManifest, 'teaching')).kind).not.toBe('valid');
    expect((await loadFlowDirectorySnapshot(tx, {
      purpose: 'teaching', directory: { nearMiss: { paperId: paper, sourceQuestionId: q1 } },
    })).snap.factsById.has(q1)).toBe(false);
  });
  await mutateFactAccess(db, q1, { purpose: use, bumpEpoch: true });
  await db.snapshot(scope, async tx => {
    expect((await revalidateManifest(tx, staleManifest, 'teaching')).kind).not.toBe('valid');
  });
  // 高扇出永久擦除立即清零并在未覆盖回退与重建代后均不绕过墓碑。
  await eraseOriginal(db, scope, {
    actor: 'learner', confirmed: true, requestId: commandId(id('erase-fanout')), root: fanoutRoot, expectedRev: 1,
  }, async () => ({ ids: fanoutEraseIds, commandTypes: [], hasObject: false }), async () => {});
  await checkParity(false);
  await db.query('SELECT shadow_queue($1, clock) FROM learners WHERE id=$1', [studioLearner]);
  const w = (await db.query<{ id: string; generation: string }>(
    `SELECT id, generation::text FROM work WHERE learner_id=$1
      AND slot_type='kernel.projectionShadow' AND state='ready' ORDER BY generation DESC LIMIT 1`, [studioLearner],
  )).rows[0]!;
  expect((await db.query<{ ok: boolean }>('SELECT rebuild_shadow($1,$2,$3) ok',
    [studioLearner, w.id, w.generation])).rows[0]!.ok).toBe(true);
  await backfillCatalog(db, scope);
  await checkParity(false);
  const headCount = (await db.query<{ c: number }>(
    'SELECT count(*)::int AS c FROM object_head WHERE learner_id=$1 AND object_id=$2', [studioLearner, fanoutRoot],
  )).rows[0]!.c;
  const edgeCount = (await db.query<{ c: number }>(
    'SELECT count(*)::int AS c FROM object_edge WHERE learner_id=$1 AND (from_id=$2 OR to_id=$2)',
    [studioLearner, fanoutRoot],
  )).rows[0]!.c;
  expect(headCount + edgeCount).toBe(0);
});
