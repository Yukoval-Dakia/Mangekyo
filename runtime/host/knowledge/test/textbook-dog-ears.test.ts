import { expect, it } from 'vitest';
import { listSlotStates, readFactsWithRevs, readSlotDerivations } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { seedDerivationSlot } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost, studioLearner as learner, studioModule } from '../../core/identity.ts';
import { openMemoryNetwork } from '../../research/memory-network.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openTextbook } from '../textbook.ts';

it('MAN-142 折角按页段隔离，撤回与再折角不改变 cognition@6.1', { timeout: 30_000 }, async () => {
  await withLearnerDatabase(learner, async db => {
    const host = studioHost(db);
    const content = await studioModule('content');
    const textbook = () => openTextbook(db, content, createStudioCommandHooks());
    const create = (title: string, requestId: string) => textbook().create({
      learner, requestId, clientEditSeq: 1, purpose: ['storage', 'teaching'],
      page: { title, blocks: ['a', 'b'].map(id => ({ id, parentId: null, body: { kind: 'text', text: title + id } })) },
    });
    const first = await create('守恒', 'dog-ear-first');
    const other = await create('碰撞', 'dog-ear-other');
    const get = async (id = first.id, rev?: number, purpose = 'storage') => {
      const view = await textbook().get({ learner, id, rev, purpose });
      if (view.kind !== 'textbook') throw new Error('教材读取失败');
      return view;
    };
    const network = openMemoryNetwork(db);
    const scope = { activity: 'textbook-dog-ear', context: first.id, subject: 'a' };
    const declare = (requestId: string) => network.mutatePreference('declare', { requestId, text: '教材折角留展', scope });
    const ordinary = await network.mutatePreference('declare', { requestId: 'ordinary-note', text: '先画图' });
    const slotTypes = ['learner.cognition'];
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedDerivationSlot(tx, tick, {
      id: stableId('man142-cog'), slotType: 'learner.cognition', slotKey: 'global', pending: 'none',
      deriver: 'learner/cognition@6.1', manifest: { version: 1, learner, purpose: 'teaching', gatherTick: tick, inputs: [] },
      value: { kind: 'value', value: { method_version: 'cognition@6.1', beliefs_v2: [{ kc_id: 'c1', r_now: 0.88 }] } },
    })));
    const cognition = () => host.snapshot(async tx => ({
      slots: await listSlotStates(tx, { slotTypes }),
      results: await readSlotDerivations(tx, { slotTypes }),
      facts: await readFactsWithRevs(tx, { includeRetracted: true }).then(rows => rows.filter(row => row.type !== 'learner.preference')),
    }));
    const before = await cognition();
    expect(before.results).toMatchObject([{ deriver: 'learner/cognition@6.1', lifecycle: expect.any(String) }]);
    await expect(network.mutatePreference('declare', {
      requestId: 'dog-ear-missing', text: '教材折角留展', scope: { ...scope, subject: 'missing' },
    })).rejects.toMatchObject({ status: 409 });
    await expect(network.mutatePreference('declare', {
      requestId: 'dog-ear-mixed', text: '教材折角留展', scope, processTrace: {},
    })).rejects.toMatchObject({ status: 400 });
    const [left, right] = await Promise.allSettled([declare('dog-ear-left'), declare('dog-ear-right')]);
    expect([left, right].filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const winner = left.status === 'fulfilled' ? left : right;
    if (winner.status !== 'fulfilled') throw new Error('折角保存失败');
    const saved = winner.value;
    expect(saved.undo_token).toBeTruthy();
    expect(await declare(winner === left ? 'dog-ear-left' : 'dog-ear-right')).toEqual(saved);
    const pinned = await get();
    expect(pinned.dogEaredMap).toEqual({ a: { id: saved.ref.id, rev: 1 } });
    expect(pinned.elastic?.blocks[0]).toMatchObject({ depth: 'expanded', dogEared: true });
    expect(pinned.elastic?.blocks[1]?.dogEared).toBeUndefined();
    expect((await get(other.id)).dogEaredMap).toEqual({});
    expect((await get(first.id, 1)).dogEaredMap).toEqual({});
    expect((await get(first.id, undefined, 'teaching')).dogEaredMap).toEqual({});
    const rows = await host.snapshot(tx => readFactsWithRevs(tx, { ids: [saved.ref.id] }));
    expect(rows).toMatchObject([{ sticky: true, purpose: ['storage'], data: { scope } }]);
    await expect(network.mutatePreference('purposes', {
      requestId: 'dog-ear-teach', id: saved.ref.id, expectedRev: 1, teaching: true,
    })).rejects.toMatchObject({ status: 409 });
    const overview = await openTransparency(db).memoryOverview();
    expect(overview.stickyDirectives.map(item => item.id)).toEqual([ordinary.ref.id]);
    expect(JSON.stringify(overview.memoryNetwork)).not.toContain('教材折角留展');
    expect(await cognition()).toEqual(before);
    const retract = (requestId: string, expectedRev: number, undo_token?: string) =>
      network.mutatePreference('retract', { id: saved.ref.id, requestId, expectedRev, undo_token });
    await retract('dog-ear-undo', saved.ref.rev, saved.undo_token);
    expect((await get()).dogEaredMap).toEqual({});
    expect(await cognition()).toEqual(before);
    const again = await declare('dog-ear-again');
    expect(again.ref).toMatchObject({ id: saved.ref.id, rev: 3 });
    await expect(retract('dog-ear-stale', 3, saved.undo_token)).rejects.toMatchObject({ status: 409 });
    expect((await get()).dogEaredMap?.a?.rev).toBe(3);
    await retract('dog-ear-clear', 3);
    expect((await get()).elastic?.blocks[0]?.dogEared).toBeUndefined();
    expect(await cognition()).toEqual(before);
  }, { postgres: Boolean(testDatabaseUrl) });
});
