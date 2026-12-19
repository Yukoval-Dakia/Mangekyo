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
