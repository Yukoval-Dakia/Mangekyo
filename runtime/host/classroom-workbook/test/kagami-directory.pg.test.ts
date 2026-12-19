import { commandId, eraseOriginal } from '@mangekyo/kernel/host-api';
import { expect } from 'vitest';
import { studioPgTest, mutateFactAccess } from '../../companion/test/fixtures/studio-pg.ts';
import { studioLearner } from '../../core/identity.ts';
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
