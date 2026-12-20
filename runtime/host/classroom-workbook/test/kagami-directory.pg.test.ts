import {
  backfillCatalog, commandId, countCatalogSubkinds, ensureLearnerRow, eraseOriginal, iterateObjectCatalog, learnerId,
  listObjectCatalogHeads, readActiveMemoryHoldTargets, readEdgeDirectory, readInteractiveCheckEvidence,
  readObjectCatalog, readSupersedingFacts,
} from '@mangekyo/kernel/host-api';
import { projectTextbookShelf } from '@mangekyo/module-learner/views/record-flow';
import { expect } from 'vitest';
import { studioPgTest, mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { studioLearner } from '../../core/identity.ts';
import { loadAuthorizedRecordFlowSnapshot, loadFlowDirectorySnapshot } from '../../core/record-flow.ts';
import { questionBankSnapshot } from '../../knowledge/iqdb-read.ts';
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
  const matId = id('mat'), pageId = id('page'), edgeId = id('pe'), holdId = id('hold');
  const heldTarget = id('held-obj'), c1 = id('c1'), c2 = id('c2'), turnId = id('turn');
  const chkId = id('chk'), erased = id('erased-p6');
  await ctx.createConcept('erased-p6', erased, '待擦除概念');
  await db.tx(scope, async tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(
      tx, tick, matId, 'activity.textMaterial', { title: '原件', text: '正交' }, ['teaching', 'storage'],
    );
    await seedStudioFact(tx, tick, pageId, 'content.textbookPage', {
      title: '微积分笔记', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '定义' } }],
      basis: [{ id: matId, rev: 1, type: 'activity.textMaterial', epoch: '0' }],
    }, ['teaching', 'storage'], { sticky: true });
    await seedStudioFact(tx, tick, edgeId, 'content.knowledgeEdge', {
      kind: 'explains', scope: 'textbook',
      from: { kind: 'chapter', sourceUse: { id: pageId, rev: 1, accessEpoch: '0' } },
      to: { kind: 'concept', sourceUse: { id: conceptId, rev: 1, accessEpoch: '0' } },
      sourceUses: [{ id: pageId, rev: 1, accessEpoch: '0' }, { id: conceptId, rev: 1, accessEpoch: '0' }],
    }, ['teaching', 'storage']);
    await seedStudioFact(tx, tick, holdId, 'companion.memoryHold', { target: heldTarget, held: true }, ['storage']);
    await seedStudioFact(tx, tick, c1, 'companion.claim', { version: 1, text: '旧规则' }, ['teaching']);
    await seedStudioFact(tx, tick, c2, 'companion.claim', {
      version: 1, text: '新规则', supersedes: { id: c1 },
    }, ['storage']);
    await seedStudioFact(tx, tick, chkId, 'activity.interactiveCheck', {
      checkId: chkId, turnId, sessionId: turnId, occurredAt: '2026-06-01T00:00:00Z', conceptIds: [conceptId],
    }, ['teaching']);
  }));
  await db.tx(other, async tx => {
    await ensureLearnerRow(tx, other.learner);
    await tx.withLearnerWrite(tick => seedStudioFact(
      tx, tick, id('other-hold'), 'companion.memoryHold', { target: id('other-target'), held: true }, ['storage'],
    ));
  });
  const verify = async (hasErased: boolean) => db.snapshot(scope, async tx => {
    const [full, shelf, primer] = await Promise.all([
      loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'teaching' }),
      loadFlowDirectorySnapshot(tx, { purpose: 'teaching', directory: { textbookShelf: [pageId] } }),
      loadFlowDirectorySnapshot(tx, { purpose: 'teaching', directory: { conceptPrimer: [conceptId] } }),
    ]);
    expect(projectTextbookShelf(shelf.snap, pageId)).toEqual(projectTextbookShelf(full.snap, pageId));
    expect(projectTextbookShelf(shelf.snap, pageId).exerciseCount).toBe(1);
    expect(primer.snap.neighborsById.get(conceptId)?.some(n => n.targetId === pageId)).toBe(true);
    expect((await readEdgeDirectory(tx, { anchors: [pageId], purpose: 'teaching' })).map(r => r.id)).toEqual([edgeId]);
    const byBasis = await readEdgeDirectory(tx, {
      anchors: [matId], direction: 'in', relations: ['basis'], state: 'structural',
      sourceTypes: ['content.textbookPage'], purpose: 'teaching',
    });
    expect(byBasis.map(r => r.id)).toEqual([pageId]);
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
  await verify(false);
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
    expect(await readObjectCatalog(tx, { types: ['content.textbookPage'], purpose: 'teaching' })).toEqual([]);
    const stored = await readObjectCatalog(tx, { types: ['content.textbookPage'], purpose: 'storage' });
    expect(stored.map(r => r.id)).toEqual([pageId]);
    expect(await readEdgeDirectory(tx, {
      anchors: [matId], direction: 'in', relations: ['basis'], state: 'structural',
      sourceTypes: ['content.textbookPage'], purpose: 'teaching',
    })).toEqual([]);
  });
});
