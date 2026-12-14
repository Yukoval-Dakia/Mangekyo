import { describe, expect, it, vi } from 'vitest';
import { withLearnerDatabase } from '../test/learner-database.ts';
import type { CommandRequest } from './commands/contracts.ts';
import { createCommandHandler } from './commands/handle.ts';
import { createCommandReadContext, FactNotFoundError } from './commands/reads.ts';
import { undoCommand } from './commands/undo.ts';
import type { Db } from './db/types.ts';
import { defineCommand, defineFact, defineModule } from './declarations/define.ts';
import { commandId, factId, learnerId, type FactId, type Revision } from './declarations/ids.ts';
import { stableId } from './declarations/random.ts';
import type { FactWrite, Json } from './declarations/types.ts';
import { parseManifest } from './derivations/manifest.ts';
import { revalidateManifest } from './derivations/revalidate.ts';
import { exportLearnerArchive } from './export-archive.ts';
import { assertDeletionWatermark, deletionState, eraseOriginal } from './lifecycle.ts';

const learner = learnerId(stableId('adversarial-invariants-learner'));
const scope = { learner };
const cid = (key: string) => commandId(stableId('invariants-command', key));
const fid = (key: string) => factId(stableId('invariants-fact', key));
const rev = (value: number) => value as Revision;

const dataFact = defineFact<Json>({ type: 'fixture.data', schema: { parse: value => value as Json } });
const apply = defineCommand<readonly FactWrite[]>({
  type: 'fixture.apply',
  schema: {
    parse(value) {
      if (!Array.isArray(value)) throw new Error('Expected a list of fixture writes');
      return value as readonly FactWrite[];
    },
  },
  requiredPurpose: 'storage',
  destructive: false,
  write(_ctx, writes) {
    return writes;
  },
});
const fixtureModule = {
  definition: defineModule({ name: 'fixture' }),
  facts: new Map([[dataFact.type, dataFact]]),
  commands: new Map([[apply.type, apply]]),
  slots: new Map(),
  derivers: new Map(),
};

function fixture(db: Db) {
  const onFactsChanged = vi.fn(async () => {});
  const handle = createCommandHandler(db, { modules: [fixtureModule], hooks: { onFactsChanged } });
  const request = (key: string, input: Json): CommandRequest => ({
    ...scope,
    id: cid(key),
    actor: 'learner',
    type: apply.type,
    purpose: 'storage',
    input,
  });
  return { run: (key: string, writes: readonly Json[]) => handle(request(key, writes)), request, handle, onFactsChanged };
}

const create = (id: FactId, data: Json, purpose: readonly string[] = ['storage', 'teaching']) =>
  ({ kind: 'create', id, factType: dataFact.type, data, purpose }) as const;

const correct = (id: FactId, expectedRev: number, data: Json) => ({ kind: 'correct', id, expectedRev, data }) as const;

const withDb = (test: (db: Db) => Promise<void>) => withLearnerDatabase(learner, test, { postgres: false });

describe('command identity, validation, and undo boundaries', () => {
  it('replays reordered objects once but conflicts on actor, purpose, command type, and array order', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { handle, request, onFactsChanged } = fixture(db);
      const id = fid('replay');
      const input = request('replay', [create(id, { first: ['a', 'b'], second: 2 })]);
      const reordered = request('replay', [create(id, { second: 2, first: ['a', 'b'] })]);
      const receipt = { commandId: input.id, state: 'done', wrote: [{ learner, id, rev: 1 }], proposals: [] };
      expect(await handle(input)).toStrictEqual(receipt);
      expect(await handle(reordered)).toStrictEqual(receipt);

      for (const changed of [
        { ...input, actor: 'companion' as const },
        { ...input, purpose: 'teaching' },
        { ...input, type: 'fixture.different' },
        { ...input, input: [create(id, { first: ['b', 'a'], second: 2 })] },
      ]) {
        await expect(handle(changed)).rejects.toThrow('Command ID already used with a different command identity');
      }
      expect(onFactsChanged).toHaveBeenCalledTimes(1);
      expect((await db.query('SELECT rev, data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [learner, id])).rows).toStrictEqual([
        { rev: 1, data: { first: ['a', 'b'], second: 2 } },
      ]);
    }),
  );

  it('rolls back failed mixed batches without consuming their command ID or writing a new revision', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { run, onFactsChanged } = fixture(db);
      const [id, newcomer] = [fid('existing'), fid('newcomer')];
      await run('create-existing', [create(id, { phase: 'initial' })]);
      await expect(run('mixed-batch', [create(newcomer, { phase: 'new' }), correct(id, 2, { phase: 'bad' })])).rejects.toThrow(
        'Fact revision conflict: ' + id,
      );
      await expect(run('bad-rev', [correct(id, 0, null)])).rejects.toThrow('Fact revision must be a positive integer');
      await expect(run('duplicate-target', [correct(id, 1, null), correct(id, 1, true)])).rejects.toThrow(
        'A command cannot write the same fact more than once',
      );
      const logs = await db.query('SELECT id FROM commands WHERE learner_id=$1', [learner]);
      expect(logs.rows).toStrictEqual([{ id: cid('create-existing') }]);
      const rows = await db.query('SELECT id, current_rev FROM facts WHERE learner_id=$1', [learner]);
      expect(rows.rows).toStrictEqual([{ id, current_rev: 1 }]);
      expect(onFactsChanged).toHaveBeenCalledTimes(1);
      expect(await run('mixed-batch', [create(newcomer, { phase: 'new' }), correct(id, 1, { phase: 'fixed' })])).toStrictEqual({
        commandId: cid('mixed-batch'),
        state: 'done',
        proposals: [],
        wrote: [
          { learner, id: newcomer, rev: 1 },
          { learner, id, rev: 2 },
        ],
      });
    }),
  );

  it('binds undo replay to actor, target, and reason, and treats a changed deletion watermark as stale', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { run } = fixture(db);
      const id = fid('undo-target');
      await run('undo-target', [create(id, { text: 'before' })]);
      const request = {
        ...scope,
        commandId: cid('undo-target'),
        requestId: ' undo-once ',
        actor: 'learner',
        reason: 'accident',
        deletionWatermark: '0',
      } as const;
      await expect(undoCommand(db, { ...request, requestId: ' \t ' })).rejects.toThrow('Undo request ID must be a non-empty string');
      const receipt = await undoCommand(db, request);
      const undoId = commandId(stableId('kernel.undoCommand', 'undo-once'));
      expect(receipt).toStrictEqual({
        commandId: undoId,
        state: 'done',
        wrote: [{ learner, id, rev: 2 }],
        proposals: [],
        output: { undoneCommandId: request.commandId, reason: 'accident' },
        undoneCommandId: request.commandId,
        undoCommandId: undoId,
        replayed: false,
        reason: 'accident',
      });
      expect(await undoCommand(db, { ...request, requestId: 'undo-once' })).toStrictEqual({ ...receipt, replayed: true });
      for (const changed of [
        { ...request, reason: '' },
        { ...request, actor: 'companion' as const },
        { ...request, commandId: cid('other-target') },
      ]) {
        await expect(undoCommand(db, changed)).rejects.toThrow('Command ID already used with a different command identity');
      }
      await expect(undoCommand(db, { ...request, deletionWatermark: '1' })).rejects.toMatchObject({
        status: 409,
        code: 'deletion_watermark_stale',
      });
      const { rows } = await db.query(
        'SELECT rev, kind, author, corrects_rev FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev',
        [learner, id],
      );
      expect(rows).toStrictEqual([
        { rev: 1, kind: 'value', author: 'learner', corrects_rev: null },
        { rev: 2, kind: 'retraction', author: 'learner', corrects_rev: 1 },
      ]);
    }),
  );
});

describe('purpose witnesses, erasure fences, and learner export', () => {
  it('preserves unrelated following witnesses through scoped purpose changes and fences older grants', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { run } = fixture(db);
      const id = fid('purpose-root');
      await run('purpose-create', [create(id, { note: 'source' }, ['storage', 'teaching', 'background-research'])]);
      const one = await db.snapshot(scope, tx => createCommandReadContext(tx, 'teaching').fact(id, { mode: 'following' }));
      const manifest = parseManifest({
        version: 1,
        ...scope,
        purpose: 'teaching',
        gatherTick: '1',
        inputs: [{ kind: 'fact', id, rev: one.ref.rev, accessEpoch: one.accessEpoch, mode: 'following' }],
      });
      expect([one.ref.rev, one.accessEpoch, one.equivalentSince]).toStrictEqual([1, '0', undefined]);
      await expect(
        run('scope-invalid', [
          {
            kind: 'set_purpose',
            id,
            expectedRev: 1,
            purpose: ['storage'],
            scopedPurpose: 'background-research',
          },
        ]),
      ).rejects.toThrow('A scoped purpose change must preserve all other purposes');
      const changed = await run('scope-unrelated', [
        {
          kind: 'set_purpose',
          id,
          expectedRev: 1,
          purpose: ['storage', 'teaching'],
          scopedPurpose: 'background-research',
        },
      ]);
      expect(changed.scopedPurposeChanges).toStrictEqual([{ id, rev: 2, purpose: 'background-research' }]);
      const denied = { kind: 'invalid', reason: 'Fact input changed or is denied' };
      await db.snapshot(scope, async tx => {
        const read = createCommandReadContext(tx, 'teaching');
        const current = await read.fact(id, { mode: 'following' });
        expect(current).toStrictEqual({
          type: 'fixture.data',
          ref: { learner, id, rev: 2 },
          accessEpoch: '1',
          equivalentSince: { purpose: 'teaching', rev: 1 },
          value: { note: 'source' },
          purpose: ['storage', 'teaching'],
        });
        expect(await revalidateManifest(tx, manifest)).toStrictEqual({ kind: 'valid', freshness: 'current' });
        expect(await revalidateManifest(tx, manifest, 'background-research')).toStrictEqual(denied);
        expect(
          await revalidateManifest(
            tx,
            parseManifest({
              ...manifest,
              inputs: [{ ...manifest.inputs[0], accessEpoch: '1' }],
            }),
          ),
        ).toStrictEqual(denied);
      });

      await run('scope-revoked', [{ kind: 'set_purpose', id, expectedRev: 2, purpose: ['storage'], scopedPurpose: 'teaching' }]);
      await run('scope-restored', [
        {
          kind: 'set_purpose',
          id,
          expectedRev: 3,
          purpose: ['storage', 'teaching'],
          scopedPurpose: 'teaching',
        },
      ]);
      await db.snapshot(scope, async tx => {
        const read = createCommandReadContext(tx, 'teaching');
        expect(await revalidateManifest(tx, manifest)).toStrictEqual(denied);
        await expect(read.fact(id, { mode: 'pinned', rev: rev(3) })).rejects.toMatchObject({ reason: 'purpose' });
        const latest = await read.fact(id, { mode: 'following' });
        expect([latest.accessEpoch, latest.ref.rev, latest.equivalentSince]).toStrictEqual(['3', 4, undefined]);
      });
    }),
  );

  it('blocks access before physical unlink, retries unlink only, and burns command and fact replay', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { handle, request } = fixture(db);
      const root = fid('erase-root');
      const original = request('erase-target', [create(root, { secret: 'private witness' })]);
      await handle(original);
      const erase = { root, requestId: cid('erase-request'), expectedRev: 1, actor: 'learner', confirmed: true } as const;
      const resolve = vi.fn(async () => ({ ids: [root], commandTypes: [] }));
      const unlink = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error('storage temporarily unavailable'))
        .mockResolvedValue(undefined);
      await expect(eraseOriginal(db, scope, { ...erase, confirmed: false }, resolve, unlink)).rejects.toMatchObject({
        status: 403,
        message: '须由学习者明确确认永久删除。',
      });
      await expect(eraseOriginal(db, scope, { ...erase, actor: 'companion' }, resolve, unlink)).rejects.toMatchObject({
        status: 403,
        message: '须由学习者明确确认永久删除。',
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(unlink).not.toHaveBeenCalled();

      const result = await eraseOriginal(db, scope, erase, resolve, unlink);
      const receipt = {
        id: root,
        generation: '2',
        blocked: true,
        original: 'pending',
        copies: 'unverified',
        backups: 'unverified',
        devices: 'unverified',
        stage: 'blocked',
        stages: { accessBlocked: true, onlinePurged: false, offlineBackupsUnverified: true },
      };
      expect(result).toStrictEqual(receipt);
      await db.snapshot(scope, async tx => {
        expect(await deletionState(tx)).toStrictEqual({
          watermark: '2',
          tombstones: [{ id: root, generation: '2' }],
        });
        await expect(assertDeletionWatermark(tx, '0')).rejects.toMatchObject({ status: 409, code: 'deletion_watermark_stale' });
        await expect(createCommandReadContext(tx, 'storage').fact(root, { mode: 'pinned', rev: rev(1) })).rejects.toBeInstanceOf(
          FactNotFoundError,
        );
        expect((await tx.query('SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [learner, root])).rows).toStrictEqual([]);
      });
      await expect(handle(original)).rejects.toMatchObject({ status: 410, message: '这项内容已永久删除。' });
      await expect(handle(request('new-id-after-erase', original.input))).rejects.toMatchObject({ status: 410 });
      await expect(undoCommand(db, { ...scope, commandId: original.id, requestId: 'undo-erased', actor: 'learner' })).rejects.toMatchObject(
        { status: 410 },
      );
      await expect(eraseOriginal(db, scope, { ...erase, expectedRev: 2 }, resolve, unlink)).rejects.toMatchObject({ status: 409 });

      const completed = {
        ...receipt,
        original: 'removed',
        stage: 'offline_backup_notice',
        stages: { accessBlocked: true, onlinePurged: true, offlineBackupsUnverified: true },
      };
      for (const attempt of [1, 2]) {
        const replay = await eraseOriginal(db, scope, erase, resolve, unlink);
        expect({ ...replay, generation: String(replay.generation) }, 'unlink replay ' + attempt).toStrictEqual(completed);
      }
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledTimes(2);
    }),
  );

  it('round-trips archive JSON, omits private revision payloads, and rejects a mismatched learner scope', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { run } = fixture(db);
      const id = fid('archive-keep');
      const erased = fid('archive-burn');
      const pathText = '../study/第1课.md';
      await run('archive-create', [create(id, { text: 'private history', retention: 'ephemeral_24h' })]);
      await run('archive-update', [correct(id, 1, { text: pathText })]);
      await db.tx(scope, tx =>
        tx.withLearnerWrite(async tick => {
          await tx.insert('erasure_requests', {
            learner_id: learner,
            request_id: cid('burned'),
            root_id: erased,
            expected_rev: 1,
            generation: tick,
          });
          await tx.insert('tombstones', { learner_id: learner, id: erased, kind: 'fact', generation: tick });
          const row = {
            learner_id: learner,
            slot_type: 'fixture.value',
            slot_key: id,
            deriver: 'fixture/value',
            scope_keys: '{}',
            value: JSON.stringify({ kind: 'value', value: { text: pathText } }),
            lifecycle: 'effective',
            freshness: 'current',
            gather_tick: tick,
            effective_tick: tick,
            manifest: JSON.stringify({ purpose: 'storage', inputs: [{ kind: 'fact', id }] }),
          };
          await tx.insert('derivations', [
            { ...row, id: 'derivation-keep' },
            {
              ...row,
              id: 'derivation-burned-input',
              manifest: JSON.stringify({ purpose: 'storage', inputs: [{ kind: 'fact', id: erased }] }),
            },
            { ...row, id: 'derivation-burned-slot', slot_key: erased },
            { ...row, id: 'derivation-ephemeral', manifest: JSON.stringify({ purpose: 'ephemeral_24h', inputs: [] }) },
            { ...row, id: 'derivation-history', lifecycle: 'superseded' },
          ]);
        }),
      );
      const exportedAt = '2026-12-08T02:00:00.000Z';
      const archive = await db.snapshot(scope, async tx => {
        await expect(exportLearnerArchive(tx, { learnerId: learnerId(stableId('different-learner')) })).rejects.toThrow(
          'Learner archive export scope does not match transaction learner',
        );
        return exportLearnerArchive(tx, { exportedAt });
      });
      expect(archive.schemaVersion).toBe('mangekyo.learner-archive.v1');
      expect([archive.learnerId, archive.deletionWatermark, archive.exportedAt, archive.omissions]).toStrictEqual([
        learner,
        '3',
        exportedAt,
        ['permanently_erased', 'ephemeral_24h'],
      ]);
      expect(archive.summary).toStrictEqual({
        factCount: 1,
        revisionCount: 1,
        derivationCount: 2,
        activeDerivationCount: 1,
        historicalDerivationCount: 1,
        omittedErasedCount: 1,
        omittedRetractedCount: 0,
      });
      expect(archive.facts).toStrictEqual([
        {
          id,
          type: 'fixture.data',
          currentRev: 2,
          accessEpoch: '0',
          purpose: ['storage', 'teaching'],
          sticky: true,
          createdTick: '1',
          changedTick: '2',
          value: { text: pathText },
          revisions: [
            {
              rev: 2,
              kind: 'value',
              author: 'learner',
              purpose: ['storage', 'teaching'],
              sticky: true,
              sourceDerivationId: null,
              tick: '2',
              correctsRev: 1,
              data: { text: pathText },
            },
          ],
        },
      ]);
      expect(archive.derivations.map(d => [d.id, d.lifecycle, d.value])).toStrictEqual([
        ['derivation-history', 'superseded', { kind: 'value', value: { text: pathText } }],
        ['derivation-keep', 'effective', { kind: 'value', value: { text: pathText } }],
      ]);
      const wire = JSON.stringify(archive);
      expect(JSON.parse(wire)).toStrictEqual(archive);
      expect(wire).not.toContain('private history');
      expect(wire).not.toContain(erased);
    }),
  );
});
