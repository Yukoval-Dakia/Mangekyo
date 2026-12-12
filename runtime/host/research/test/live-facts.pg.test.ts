import { expect } from 'vitest';
import {
  factId, listFactIds, listLiveFactRows, listRevisionProvenance, readFactOrigin, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { stableId, studioLearner } from '../../core/identity.ts';
import { seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { listLiveFacts, parseLiveFacts, readLiveFact } from '../research-shared.ts';
import { readExamForecastTarget } from '../transparency.ts';

const id = (key: string) => factId(stableId('live-research', key));
const type = 'activity.classroom';
const active = { status: 'active' };
const filter = { types: [type], purpose: 'teaching', jsonField: ['status', 'active'] } as const;

studioPgTest('研究读取同一快照一次取齐当前修订，先按用途和状态过滤，再排序截取', async db => {
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const key of ['allowed', 'all', 'old', 'denied', 'rev-denied', 'split', 'retracted', 'erased']) {
      const masks = key === 'all' ? ['all'] : ['storage', 'teaching'];
      await seedStudioFact(tx, tick, id(key), type, active, masks);
    }
    await tx.query("UPDATE facts SET purpose='{storage}' WHERE id=$1", [id('denied')]);
    await tx.query("UPDATE fact_revs SET purpose='{storage}' WHERE fact_id=$1", [id('rev-denied')]);
    await tx.query("UPDATE facts SET purpose='{storage}' WHERE id=$1", [id('split')]);
    await tx.query("UPDATE fact_revs SET purpose='{teaching}' WHERE fact_id=$1", [id('split')]);
    await tx.query('UPDATE facts SET retracted_rev=current_rev WHERE id=$1', [id('retracted')]);
    await tx.insert('tombstones', { learner_id: tx.learner, id: id('erased'), kind: 'fact', generation: 1 });
    for (const key of ['old', 'allowed']) {
      await tx.insert('fact_revs', {
        learner_id: tx.learner, fact_id: id(key), rev: 2, data: JSON.stringify(key === 'old' ? { status: 'done' } : active),
        kind: 'value', purpose: ['teaching'], sticky: false, author: 'companion', command_id: id(key), tick,
      });
      await tx.query('UPDATE facts SET current_rev=2, changed_tick=2 WHERE id=$1', [id(key)]);
    }
  }));
  await db.snapshot({ learner: studioLearner }, async tx => {
    let calls = 0;
    const tracked: ReadTransaction = { ...tx, query(sql, args) {
      calls++;
      return tx.query(sql, args);
    } };
    const rows = await listLiveFacts(tracked, { ...filter, order: 'changed_desc' });
    expect(rows).toEqual([{ id: id('allowed'), rev: 2, value: active }, { id: id('all'), rev: 1, value: active }]);
    expect.soft(calls).toBe(1);
    const sorted = [id('all'), id('allowed')].sort();
    expect((await listLiveFacts(tx, filter)).map(row => row.id)).toEqual(sorted);
    expect(await listLiveFacts(tx, { ...filter, order: 'changed_desc', limit: 1 })).toEqual(rows.slice(0, 1));
    expect((await parseLiveFacts(tx, filter, x => x, { reverse: true, limit: 1 })).map(r => r.id)).toEqual(sorted.slice(-1));
    expect(await listFactIds(tx, { ...filter, matchHistoricalRevisions: true })).toContain(id('old'));
    expect(await readFactOrigin(tx, id('allowed'))).toMatchObject({ author: 'learner', tick: expect.any(String) });
    const both = [1, 2].map(rev => ({ id: id('allowed'), rev: rev as Revision }));
    const provenance = await listRevisionProvenance(tx, both);
    expect(provenance).toEqual(expect.arrayContaining(both.map(ref => ({ ...ref, author: 'learner', tick: expect.any(String) }))));
    const historical = { ids: [id('erased'), id('retracted')], includeTombstoned: true, includeRetracted: true };
    expect.soft(await listLiveFactRows(tx, historical)).toEqual([]);
    expect(await listLiveFactRows(tx, { ids: [] })).toEqual([]);
    const grants = { types: [type], purposes: ['teaching', 'storage'], order: 'id' } as const;
    const granted = await listLiveFactRows(tx, grants);
    expect.soft(await listLiveFactRows(tx, { ids: [id('all')], purposes: [] })).toEqual([]);
    const grantIds = granted.map(r => r.id);
    const expected = ['allowed', 'all', 'old', 'denied', 'rev-denied'].map(id).sort();
    expect(grantIds).toEqual(expected);
    const byId = new Map(granted.map(row => [row.id, row.purpose]));
    expect.soft(byId.get(id('allowed'))).toEqual(['teaching']);
    expect.soft(byId.get(id('rev-denied'))).toEqual(['storage']);
    expect(byId.get(id('denied'))).toEqual(['storage']);
    expect(byId.get(id('all'))).toEqual(['all']);
    expect(await listFactIds(tx, { ...filter, matchHistoricalRevisions: false })).toEqual(sorted);
    expect(await listFactIds(tx, { ...filter, includeRetracted: true })).toEqual([...sorted, id('retracted')].sort());
    calls = 0;
    expect(await readLiveFact(tracked, id('allowed'), type)).toEqual(rows[0]);
    expect.soft(calls).toBe(1);
    expect(await readLiveFact(tx, id('allowed'), 'plan.goal')).toBeNull();
    expect(await readLiveFact(tx, id('retracted'))).toBeNull();
    expect.soft(await readLiveFact(tx, id('erased'))).toBeNull();
    expect((await listLiveFacts(tx, { types: [type] })).map(row => row.id)).not.toContain(id('erased'));
  });
});

studioPgTest('考试预测按日期和标识选可读规则，修订用途和撤销生效，按批读取规则', async db => {
  const day = '2026-12-12';
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const key of ['past', 'denied', 'removed', 'next-a', 'next-b', 'later']) {
      const date = key === 'past' ? '2026-12-11' : key.startsWith('next') ? '2026-12-13' : day;
      await seedStudioFact(tx, tick, id(key), 'plan.rule', {
        kind: 'exam', date: key === 'later' ? '2026-12-14' : date, scope: ['力学'], weights: [],
      }, ['storage']);
    }
    await tx.query("UPDATE fact_revs SET purpose='{teaching}' WHERE fact_id=$1", [id('denied')]);
    await tx.query('UPDATE facts SET retracted_rev=current_rev WHERE id=$1', [id('removed')]);
  }));
  await db.snapshot({ learner: studioLearner }, async tx => {
    let calls = 0;
    const target = await readExamForecastTarget({
      ...tx, query(sql, args) {
        calls++;
        return tx.query(sql, args);
      },
    }, day);
    expect(target?.fact.ref).toMatchObject({ id: [id('next-a'), id('next-b')].sort()[0], rev: 1 });
    expect(target?.exam.date).toBe('2026-12-13');
    expect(calls).toBeLessThanOrEqual(2);
    expect(await readExamForecastTarget(tx, '2026-12-15')).toBeUndefined();
  });
  const keys = Array.from({ length: 130 }, (_, i) => id('batch-' + i)).sort();
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    for (const key of keys) {
      await seedStudioFact(tx, tick, key, 'plan.rule', {
        kind: 'exam', date: key === keys.at(-1) ? day : '2026-12-14', scope: ['力学'], weights: [],
      }, ['storage']);
    }
  }));
  await db.snapshot({ learner: studioLearner }, async tx => {
    const batches: number[] = [];
    const target = await readExamForecastTarget({
      ...tx, query(sql, args) {
        if (sql.includes('equivalent_rev') && Array.isArray(args?.[1])) batches.push(args[1].length);
        return tx.query(sql, args);
      },
    }, day);
    expect(target?.fact.ref.id).toBe(keys.at(-1));
    expect(batches).toEqual([128, 6]);
  });
});
