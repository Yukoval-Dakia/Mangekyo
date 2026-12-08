import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { withLearnerDatabase } from '../test/learner-database.ts';
import { cosineSimilarity, rrfFuse } from './bus.ts';
import { canonicalJsonString, canonicalizeJson } from './commands/canonical.ts';
import type { CommandRequest } from './commands/contracts.ts';
import { createCommandHandler } from './commands/handle.ts';
import { createCommandReadContext, FactNotFoundError } from './commands/reads.ts';
import { undoCommand } from './commands/undo.ts';
import type { Db, DbTransaction } from './db/types.ts';
import { defineCommand, defineFact, defineModule } from './declarations/define.ts';
import { commandId, factId, learnerId, type FactId, type Revision } from './declarations/ids.ts';
import { stableId } from './declarations/random.ts';
import type { FactWrite, Json } from './declarations/types.ts';
import { parseManifest } from './derivations/manifest.ts';
import { revalidateManifest } from './derivations/revalidate.ts';
import { exportLearnerArchive } from './export-archive.ts';
import { assertDeletionWatermark, deletionState, eraseOriginal } from './lifecycle.ts';
import { queryRetrievalIndexText, vectorLiteral } from './retrieval-store.ts';
import { readRetrievalTierCounts, reclassifyRetrievalTiers } from './retrieval-tiers.ts';
import { createSseParser, formatSseComment, formatSseFrame, parseSseText, readSseFrames, type SseFrame } from './sse-parser.ts';
import { recordCompletedEffect } from './work/effects.ts';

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
    ...scope, id: cid(key), actor: 'learner', type: apply.type, purpose: 'storage', input,
  });
  return { run: (key: string, writes: readonly Json[]) => handle(request(key, writes)), request, handle, onFactsChanged };
}

const create = (id: FactId, data: Json, purpose: readonly string[] = ['storage', 'teaching']) =>
  ({ kind: 'create', id, factType: dataFact.type, data, purpose }) as const;

const correct = (id: FactId, expectedRev: number, data: Json) => ({ kind: 'correct', id, expectedRev, data }) as const;

const withDb = (test: (db: Db) => Promise<void>) => withLearnerDatabase(learner, test, { postgres: false });

describe('canonical JSON and persisted effect identity', () => {
  it('keeps canonical bytes stable across key permutations and repeated subobjects', () => {
    const shared = { z: 0, a: '波' };
    const left = { '2': 'two', Z: shared, z: [shared, null], '10': 'ten', 'ä': 'umlaut', A: false, ['__proto__']: 'value' };
    const right = { ['__proto__']: 'value', A: false, 'ä': 'umlaut', '10': 'ten', z: [{ a: '波', z: 0 }, null], Z: shared, '2': 'two' };
    const expected = '{"2":"two","10":"ten","A":false,"Z":{"a":"波","z":0},'
      + '"__proto__":"value","z":[{"a":"波","z":0},null],"ä":"umlaut"}';
    expect(canonicalJsonString(left)).toBe(expected);
    expect(canonicalJsonString(right)).toBe(expected);
    const copy = canonicalizeJson(left);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(Object.hasOwn(copy as object, '__proto__')).toBe(true);
    expect(JSON.stringify(copy)).toBe(expected);
    expect(Object.keys(shared)).toStrictEqual(['z', 'a']);
    expect(canonicalJsonString(['x', 'y'])).toBe('["x","y"]');
    expect(canonicalJsonString(['y', 'x'])).toBe('["y","x"]');
  });

  it('distinguishes omitted object keys, explicit nulls, holes, and repeated references from cycles', () => {
    expect(canonicalJsonString({ x: [undefined, null], y: undefined }, { omitUndefined: true })).toBe('{"x":[null,null]}');
    expect(canonicalJsonString(undefined, { omitUndefined: true })).toBe('null');
    expect(() => canonicalJsonString({ x: [undefined] })).toThrow('JSON input must not contain undefined or unsupported values');
    expect(() => canonicalJsonString(Array(1), { omitUndefined: true })).toThrow('JSON input must not contain sparse arrays');
    const cyclic: { back?: unknown } = {};
    cyclic.back = [cyclic];
    expect(() => canonicalJsonString(cyclic)).toThrow('JSON input must not contain cycles');
  });

  it.each([
    [Number.NaN, 'JSON input must not contain non-finite numbers'],
    [-Infinity, 'JSON input must not contain non-finite numbers'],
    [1n, 'JSON input must not contain undefined or unsupported values'],
    [Symbol('number'), 'JSON input must not contain undefined or unsupported values'],
    [new Date(0), 'JSON input must contain only plain objects and arrays'],
    [new Map(), 'JSON input must contain only plain objects and arrays'],
  ])('rejects unsupported values before hashing case %#', (input, error) => {
    expect(() => canonicalJsonString({ nested: [input] })).toThrow(error);
  });

  it('stores SHA-256 of canonical input while preserving array order and the original completed receipt', { timeout: 20_000 }, () =>
    withDb(async db => {
      await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
        const base = { ownerKind: 'session', ownerId: 'digest-owner', label: 'local-read', result: { done: true } } as const;
        await recordCompletedEffect(tx, tick, { ...base, stepKey: 'first', input: { z: [1, 2], a: '波' } });
        await recordCompletedEffect(tx, tick, { ...base, stepKey: 'second', input: { a: '波', z: [1, 2] } });
        await recordCompletedEffect(tx, tick, { ...base, stepKey: 'third', input: { a: '波', z: [2, 1] } });
        await recordCompletedEffect(tx, tick, { ...base, stepKey: 'first', input: { other: true }, result: { done: false } });
      }));
      const { rows } = await db.query(
        'SELECT step_key, input_digest, result FROM effects WHERE learner_id=$1 ORDER BY step_key', [learner],
      );
      const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
      expect(rows).toStrictEqual([
        { step_key: 'first', input_digest: digest('{"a":"波","z":[1,2]}'), result: { done: true } },
        { step_key: 'second', input_digest: digest('{"a":"波","z":[1,2]}'), result: { done: true } },
        { step_key: 'third', input_digest: digest('{"a":"波","z":[2,1]}'), result: { done: true } },
      ]);
    }));
});

describe('command identity, validation, and undo boundaries', () => {
  it('checks command envelopes before writing or invoking change hooks', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { handle, request, onFactsChanged } = fixture(db);
      const valid = request('validated', []);
      const invalid = [
        [{ ...valid, learner: 'invalid' }, 'Learner ID must be a ULID'],
        [{ ...valid, id: 'invalid' }, 'Command ID must be a ULID'],
        [{ ...valid, type: '' }, 'Command type must be a non-empty string'],
        [{ ...valid, purpose: '' }, 'Command purpose must be a non-empty string'],
        [{ ...valid, actor: 'system' }, 'Command actor must be learner or companion'],
        [{ ...valid, input: { x: Infinity } }, 'JSON input must not contain non-finite numbers'],
        [{ ...valid, input: {} }, 'Expected a list of fixture writes'],
        [{ ...valid, type: 'fixture.missing' }, 'Unknown command: fixture.missing'],
        [{ ...valid, purpose: 'teaching' }, 'Command fixture.apply requires purpose storage'],
      ] as const;
      for (const [input, error] of invalid) await expect(handle(input as CommandRequest)).rejects.toThrow(error);
      expect((await db.query('SELECT id FROM commands WHERE learner_id=$1', [learner])).rows).toStrictEqual([]);
      expect((await db.query('SELECT clock::text FROM learners WHERE id=$1', [learner])).rows).toStrictEqual([{ clock: '0' }]);
      expect(onFactsChanged).not.toHaveBeenCalled();
      expect(await handle(valid)).toStrictEqual({ commandId: valid.id, state: 'done', wrote: [], proposals: [] });
    }));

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
      expect((await db.query('SELECT rev, data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [learner, id])).rows)
        .toStrictEqual([{ rev: 1, data: { first: ['a', 'b'], second: 2 } }]);
    }));

  it('rolls back failed mixed batches without consuming their command ID or writing a new revision', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { run, onFactsChanged } = fixture(db);
      const [id, newcomer] = [fid('existing'), fid('newcomer')];
      await run('create-existing', [create(id, { phase: 'initial' })]);
      await expect(run('mixed-batch', [create(newcomer, { phase: 'new' }), correct(id, 2, { phase: 'bad' })]))
        .rejects.toThrow('Fact revision conflict: ' + id);
      await expect(run('bad-rev', [correct(id, 0, null)])).rejects.toThrow('Fact revision must be a positive integer');
      await expect(run('duplicate-target', [correct(id, 1, null), correct(id, 1, true)]))
        .rejects.toThrow('A command cannot write the same fact more than once');
      const logs = await db.query('SELECT id FROM commands WHERE learner_id=$1', [learner]);
      expect(logs.rows).toStrictEqual([{ id: cid('create-existing') }]);
      const rows = await db.query('SELECT id, current_rev FROM facts WHERE learner_id=$1', [learner]);
      expect(rows.rows).toStrictEqual([{ id, current_rev: 1 }]);
      expect(onFactsChanged).toHaveBeenCalledTimes(1);
      expect(await run('mixed-batch', [create(newcomer, { phase: 'new' }), correct(id, 1, { phase: 'fixed' })]))
        .toStrictEqual({
          commandId: cid('mixed-batch'), state: 'done', proposals: [],
          wrote: [{ learner, id: newcomer, rev: 1 }, { learner, id, rev: 2 }],
        });
    }));

  it('binds undo replay to actor, target, and reason, and treats a changed deletion watermark as stale', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { run } = fixture(db);
      const id = fid('undo-target');
      await run('undo-target', [create(id, { text: 'before' })]);
      const request = {
        ...scope, commandId: cid('undo-target'), requestId: ' undo-once ', actor: 'learner', reason: 'accident',
        deletionWatermark: '0',
      } as const;
      await expect(undoCommand(db, { ...request, requestId: ' \t ' })).rejects.toThrow('Undo request ID must be a non-empty string');
      const receipt = await undoCommand(db, request);
      const undoId = commandId(stableId('kernel.undoCommand', 'undo-once'));
      expect(receipt).toStrictEqual({
        commandId: undoId, state: 'done', wrote: [{ learner, id, rev: 2 }], proposals: [],
        output: { undoneCommandId: request.commandId, reason: 'accident' },
        undoneCommandId: request.commandId, undoCommandId: undoId, replayed: false, reason: 'accident',
      });
      expect(await undoCommand(db, { ...request, requestId: 'undo-once' })).toStrictEqual({ ...receipt, replayed: true });
      for (const changed of [
        { ...request, reason: '' }, { ...request, actor: 'companion' as const }, { ...request, commandId: cid('other-target') },
      ]) {
        await expect(undoCommand(db, changed)).rejects.toThrow('Command ID already used with a different command identity');
      }
      await expect(undoCommand(db, { ...request, deletionWatermark: '1' }))
        .rejects.toMatchObject({ status: 409, code: 'deletion_watermark_stale' });
      const { rows } = await db.query(
        'SELECT rev, kind, author, corrects_rev FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev', [learner, id],
      );
      expect(rows).toStrictEqual([
        { rev: 1, kind: 'value', author: 'learner', corrects_rev: null },
        { rev: 2, kind: 'retraction', author: 'learner', corrects_rev: 1 },
      ]);
    }));
});

describe('purpose witnesses, erasure fences, and learner export', () => {
  it('preserves unrelated following witnesses through scoped purpose changes and fences older grants', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { run } = fixture(db);
      const id = fid('purpose-root');
      await run('purpose-create', [create(id, { note: 'source' }, ['storage', 'teaching', 'background-research'])]);
      const one = await db.snapshot(scope, tx => createCommandReadContext(tx, 'teaching').fact(id, { mode: 'following' }));
      const manifest = parseManifest({
        version: 1, ...scope, purpose: 'teaching', gatherTick: '1',
        inputs: [{ kind: 'fact', id, rev: one.ref.rev, accessEpoch: one.accessEpoch, mode: 'following' }],
      });
      expect([one.ref.rev, one.accessEpoch, one.equivalentSince]).toStrictEqual([1, '0', undefined]);
      await expect(run('scope-invalid', [{
        kind: 'set_purpose', id, expectedRev: 1, purpose: ['storage'], scopedPurpose: 'background-research',
      }])).rejects.toThrow('A scoped purpose change must preserve all other purposes');
      const changed = await run('scope-unrelated', [{
        kind: 'set_purpose', id, expectedRev: 1, purpose: ['storage', 'teaching'], scopedPurpose: 'background-research',
      }]);
      expect(changed.scopedPurposeChanges).toStrictEqual([{ id, rev: 2, purpose: 'background-research' }]);
      const denied = { kind: 'invalid', reason: 'Fact input changed or is denied' };
      await db.snapshot(scope, async tx => {
        const read = createCommandReadContext(tx, 'teaching');
        const current = await read.fact(id, { mode: 'following' });
        expect(current).toStrictEqual({
          type: 'fixture.data', ref: { learner, id, rev: 2 }, accessEpoch: '1',
          equivalentSince: { purpose: 'teaching', rev: 1 }, value: { note: 'source' }, purpose: ['storage', 'teaching'],
        });
        expect(await revalidateManifest(tx, manifest)).toStrictEqual({ kind: 'valid', freshness: 'current' });
        expect(await revalidateManifest(tx, manifest, 'background-research')).toStrictEqual(denied);
        expect(await revalidateManifest(tx, parseManifest({
          ...manifest, inputs: [{ ...manifest.inputs[0], accessEpoch: '1' }],
        }))).toStrictEqual(denied);
      });

      await run('scope-revoked', [{ kind: 'set_purpose', id, expectedRev: 2, purpose: ['storage'], scopedPurpose: 'teaching' }]);
      await run('scope-restored', [{
        kind: 'set_purpose', id, expectedRev: 3, purpose: ['storage', 'teaching'], scopedPurpose: 'teaching',
      }]);
      await db.snapshot(scope, async tx => {
        const read = createCommandReadContext(tx, 'teaching');
        expect(await revalidateManifest(tx, manifest)).toStrictEqual(denied);
        await expect(read.fact(id, { mode: 'pinned', rev: rev(3) })).rejects.toMatchObject({ reason: 'purpose' });
        const latest = await read.fact(id, { mode: 'following' });
        expect([latest.accessEpoch, latest.ref.rev, latest.equivalentSince]).toStrictEqual(['3', 4, undefined]);
      });
    }));

  it('blocks access before physical unlink, retries unlink only, and burns command and fact replay', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { handle, request } = fixture(db);
      const root = fid('erase-root');
      const original = request('erase-target', [create(root, { secret: 'private witness' })]);
      await handle(original);
      const erase = { root, requestId: cid('erase-request'), expectedRev: 1, actor: 'learner', confirmed: true } as const;
      const resolve = vi.fn(async () => ({ ids: [root], commandTypes: [] }));
      const unlink = vi.fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error('storage temporarily unavailable'))
        .mockResolvedValue(undefined);
      await expect(eraseOriginal(db, scope, { ...erase, confirmed: false }, resolve, unlink)).rejects.toMatchObject({
        status: 403, message: '须由学习者明确确认永久删除。',
      });
      await expect(eraseOriginal(db, scope, { ...erase, actor: 'companion' }, resolve, unlink)).rejects.toMatchObject({
        status: 403, message: '须由学习者明确确认永久删除。',
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(unlink).not.toHaveBeenCalled();

      const result = await eraseOriginal(db, scope, erase, resolve, unlink);
      const receipt = {
        id: root, generation: '2', blocked: true, original: 'pending', copies: 'unverified',
        backups: 'unverified', devices: 'unverified', stage: 'blocked',
        stages: { accessBlocked: true, onlinePurged: false, offlineBackupsUnverified: true },
      };
      expect(result).toStrictEqual(receipt);
      await db.snapshot(scope, async tx => {
        expect(await deletionState(tx)).toStrictEqual({
          watermark: '2', tombstones: [{ id: root, generation: '2' }],
        });
        await expect(assertDeletionWatermark(tx, '0')).rejects.toMatchObject({ status: 409, code: 'deletion_watermark_stale' });
        await expect(createCommandReadContext(tx, 'storage').fact(root, { mode: 'pinned', rev: rev(1) }))
          .rejects.toBeInstanceOf(FactNotFoundError);
        expect((await tx.query('SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [learner, root])).rows)
          .toStrictEqual([]);
      });
      await expect(handle(original)).rejects.toMatchObject({ status: 410, message: '这项内容已永久删除。' });
      await expect(handle(request('new-id-after-erase', original.input))).rejects.toMatchObject({ status: 410 });
      await expect(undoCommand(db, { ...scope, commandId: original.id, requestId: 'undo-erased', actor: 'learner' }))
        .rejects.toMatchObject({ status: 410 });
      await expect(eraseOriginal(db, scope, { ...erase, expectedRev: 2 }, resolve, unlink)).rejects.toMatchObject({ status: 409 });

      const completed = {
        ...receipt, original: 'removed', stage: 'offline_backup_notice',
        stages: { accessBlocked: true, onlinePurged: true, offlineBackupsUnverified: true },
      };
      for (const attempt of [1, 2]) {
        const replay = await eraseOriginal(db, scope, erase, resolve, unlink);
        expect({ ...replay, generation: String(replay.generation) }, 'unlink replay ' + attempt).toStrictEqual(completed);
      }
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(unlink).toHaveBeenCalledTimes(2);
    }));

  it('round-trips archive JSON, omits private revision payloads, and rejects a mismatched learner scope', { timeout: 20_000 }, () =>
    withDb(async db => {
      const { run } = fixture(db);
      const id = fid('archive-keep');
      const erased = fid('archive-burn');
      const pathText = '../study/第1课.md';
      await run('archive-create', [create(id, { text: 'private history', retention: 'ephemeral_24h' })]);
      await run('archive-update', [correct(id, 1, { text: pathText })]);
      await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
        await tx.insert('erasure_requests', {
          learner_id: learner, request_id: cid('burned'), root_id: erased, expected_rev: 1, generation: tick,
        });
        await tx.insert('tombstones', { learner_id: learner, id: erased, kind: 'fact', generation: tick });
        const row = {
          learner_id: learner, slot_type: 'fixture.value', slot_key: id, deriver: 'fixture/value',
          scope_keys: '{}', value: JSON.stringify({ kind: 'value', value: { text: pathText } }),
          lifecycle: 'effective', freshness: 'current', gather_tick: tick, effective_tick: tick,
          manifest: JSON.stringify({ purpose: 'storage', inputs: [{ kind: 'fact', id }] }),
        };
        await tx.insert('derivations', [
          { ...row, id: 'derivation-keep' },
          {
            ...row, id: 'derivation-burned-input',
            manifest: JSON.stringify({ purpose: 'storage', inputs: [{ kind: 'fact', id: erased }] }),
          },
          { ...row, id: 'derivation-burned-slot', slot_key: erased },
          { ...row, id: 'derivation-ephemeral', manifest: JSON.stringify({ purpose: 'ephemeral_24h', inputs: [] }) },
          { ...row, id: 'derivation-history', lifecycle: 'superseded' },
        ]);
      }));
      const exportedAt = '2026-12-08T02:00:00.000Z';
      const archive = await db.snapshot(scope, async tx => {
        await expect(exportLearnerArchive(tx, { learnerId: learnerId(stableId('different-learner')) }))
          .rejects.toThrow('Learner archive export scope does not match transaction learner');
        return exportLearnerArchive(tx, { exportedAt });
      });
      expect(archive.schemaVersion).toBe('mangekyo.learner-archive.v1');
      expect([archive.learnerId, archive.deletionWatermark, archive.exportedAt, archive.omissions])
        .toStrictEqual([learner, '3', exportedAt, ['permanently_erased', 'ephemeral_24h']]);
      expect(archive.summary).toStrictEqual({
        factCount: 1, revisionCount: 1, derivationCount: 2, activeDerivationCount: 1,
        historicalDerivationCount: 1, omittedErasedCount: 1, omittedRetractedCount: 0,
      });
      expect(archive.facts).toStrictEqual([{
        id, type: 'fixture.data', currentRev: 2, accessEpoch: '0', purpose: ['storage', 'teaching'],
        sticky: true, createdTick: '1', changedTick: '2', value: { text: pathText },
        revisions: [{
          rev: 2, kind: 'value', author: 'learner', purpose: ['storage', 'teaching'], sticky: true,
          sourceDerivationId: null, tick: '2', correctsRev: 1, data: { text: pathText },
        }],
      }]);
      expect(archive.derivations.map(d => [d.id, d.lifecycle, d.value])).toStrictEqual([
        ['derivation-history', 'superseded', { kind: 'value', value: { text: pathText } }],
        ['derivation-keep', 'effective', { kind: 'value', value: { text: pathText } }],
      ]);
      const wire = JSON.stringify(archive);
      expect(JSON.parse(wire)).toStrictEqual(archive);
      expect(wire).not.toContain('private history');
      expect(wire).not.toContain(erased);
    }));
});

function sseResponse(chunks: readonly Uint8Array[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }));
}

const utf8 = new TextEncoder();

describe('SSE incremental decoding and framing', () => {
  it('decodes every possible byte split and drops malformed metadata without losing the event', async () => {
    const stream = ': start\r\nid: good\r\nid: bad\0value\rretry: 17\rretry: +20\nevent: update\r\n'
      + 'data: 波😀\r\ndata:  second\r\n\r\nevent:\r\ndata\r\n\r\n';
    const bytes = utf8.encode(stream);
    const expected = [
      { event: 'update', id: 'good', retry: 17, data: '波😀\n second' },
      { event: 'message', data: '' },
    ];
    expect(parseSseText(stream)).toStrictEqual(expected);
    expect(parseSseText(stream, { ignoreEmptyData: true })).toStrictEqual(expected.slice(0, 1));
    for (let split = 0; split <= bytes.length; split++) {
      const frames: SseFrame[] = [];
      await readSseFrames(sseResponse([bytes.slice(0, split), bytes.slice(split)]), frame => {
        frames.push(frame);
      }, { strictEof: true });
      expect(frames, 'byte split ' + split).toStrictEqual(expected);
    }
  });

  it('checks exact UTF-8 byte boundaries for line, frame, and total scope', async () => {
    const bytes = utf8.encode('data: 波\r\ndata: 😀\r\n\r\n');
    const read = (options: Parameters<typeof readSseFrames>[2]) =>
      readSseFrames(sseResponse(Array.from(bytes, byte => Uint8Array.of(byte))), onFrame, options);
    const onFrame = vi.fn();
    const exact = { maxLineBytes: 10, maxFrameBytes: 7, maxStreamBytes: 25, strictEof: true };
    expect(bytes.byteLength).toBe(25);
    await read(exact);
    expect(onFrame.mock.calls).toStrictEqual([[{ event: 'message', data: '波\n😀' }]]);
    onFrame.mockClear();
    await expect(read({ ...exact, maxLineBytes: 9 })).rejects.toMatchObject({ code: 'line_too_large' });
    await expect(read({ ...exact, maxFrameBytes: 6 })).rejects.toMatchObject({ code: 'frame_too_large' });
    await expect(read({ ...exact, maxStreamBytes: 24 })).rejects.toMatchObject({ code: 'stream_too_large' });
    expect(onFrame).not.toHaveBeenCalled();
  });

  it('separates strict EOF from lenient EOF and discards invalid UTF-8 before dispatch', async () => {
    const onFrame = vi.fn();
    const bytes = utf8.encode('data: unterminated\r');
    await expect(readSseFrames(sseResponse([bytes]), onFrame, { strictEof: true }))
      .rejects.toMatchObject({ code: 'incomplete_event' });
    await expect(readSseFrames(sseResponse([Uint8Array.of(0xff)]), onFrame)).rejects.toThrow(TypeError);
    await expect(readSseFrames(new Response(), onFrame)).rejects.toMatchObject({ code: 'missing_body' });
    expect(onFrame).not.toHaveBeenCalled();
    await readSseFrames(sseResponse([bytes]), onFrame);
    expect(onFrame.mock.calls).toStrictEqual([[{ event: 'message', data: 'unterminated' }]]);
  });

  it('honors callback stop in the same chunk and cancellation before the first frame', async () => {
    const onFrame = vi.fn(() => true);
    const parser = createSseParser(onFrame);
    const wire = formatSseComment('a\r\nb') + formatSseFrame({ event: 'do\nne', id: '0\r7', retryMs: 3.7, data: 'a\rb\n' });
    expect(wire).toBe(': a b\n\nretry: 3\nid: 07\nevent: done\ndata: a\ndata: b\ndata: \n\n');
    expect(await parser.feed(wire + 'data: discard\n\n')).toBe(true);
    await parser.flush({ strictEof: true });
    expect(parser.isStopped()).toBe(true);
    expect(onFrame.mock.calls).toStrictEqual([[{ event: 'done', id: '07', retry: 3, data: 'a\nb\n' }]]);
    onFrame.mockClear();
    const signal = AbortSignal.abort();
    await expect(readSseFrames(sseResponse([utf8.encode(wire)]), onFrame, { signal })).rejects.toMatchObject({ code: 'aborted' });
    expect(onFrame).not.toHaveBeenCalled();
  });
});

type RetrievalSeed = {
  id: string;
  occurredAt: Date;
  validAt?: Date;
  lastUsedAt?: Date;
  invalidAt?: Date;
  validUntil?: Date;
  basis?: readonly string[];
  concepts?: readonly string[];
  purpose?: readonly string[];
  revisionPurpose?: readonly string[];
  state?: 'active' | 'resolved';
  exposure?: 'independent' | 'solution_seen';
  factType?: string;
  tier?: 'hot' | 'warm' | 'cold';
};

async function seedRetrieval(tx: DbTransaction, seeds: readonly RetrievalSeed[]) {
  await tx.withLearnerWrite(async tick => {
    const type = (s: RetrievalSeed) => s.factType ?? 'companion.memoryAssertion';
    await tx.insert('facts', seeds.map(s => ({
      learner_id: learner, id: s.id, type: type(s), current_rev: 1, purpose: s.purpose ?? ['teaching'],
      created_tick: tick, changed_tick: tick,
    })));
    await tx.insert('fact_revs', seeds.map(s => ({
      learner_id: learner, fact_id: s.id, rev: 1, data: '{}', purpose: s.revisionPurpose ?? s.purpose ?? ['teaching'],
      kind: 'value', author: 'learner', command_id: s.id, sticky: false, tick,
    })));
    await tx.query('DELETE FROM retrieval_index WHERE learner_id=$1', [learner]);
    await tx.insert('retrieval_index', seeds.map(s => ({
      learner_id: learner, fact_id: s.id, rev: 1, fact_type: type(s), tier: s.tier ?? 'warm',
      occurred_at: s.occurredAt, valid_at: s.validAt ?? s.occurredAt, recorded_tick: tick,
      last_used_at: s.lastUsedAt ?? null, invalid_at: s.invalidAt ?? null, valid_until: s.validUntil ?? null,
      cognitive_state: s.state ?? 'active', exposure_kind: s.exposure ?? 'independent',
      search_tsv: 'wave:1', alias_text: 'wave', embed_text: ' ', concept_ids: s.concepts ?? ['wave'],
      basis_ids: s.basis ?? [], tag_terms: [],
    })));
  });
}

const dayMs = 86_400_000;
const asOf = new Date('2025-04-01T00:00:00.000Z');
const daysAgo = (days: number) => new Date(asOf.getTime() - days * dayMs);

describe('retrieval eligibility, ranking, and tier transitions', () => {
  it('keeps cosine sign, symmetry and scale, and accumulates exact reciprocal ranks', () => {
    expect(cosineSimilarity([1, 0], [-1, 0])).toBe(-1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    for (const scale of [0.25, 1, 2, 16]) {
      const a = [3 * scale, 4 * scale];
      const b = [0, 5];
      expect(cosineSimilarity(a, b)).toBe(0.8);
      expect(cosineSimilarity(b, a)).toBe(0.8);
    }
    for (const [a, b] of [[[], []], [[1], [1, 0]], [[NaN], [1]], [[0], [1]], [[1], [Infinity]]] as const) {
      expect(cosineSimilarity(a, b)).toBe(0);
    }
    expect(vectorLiteral([-Infinity, NaN, -0, 2.5])).toBe('[0,0,0,2.5]');
    expect([...rrfFuse([['a', 'b', 'c'], ['b', 'd']], 2)]).toStrictEqual([
      ['a', 1 / 3], ['b', 1 / 4 + 1 / 3], ['c', 1 / 5], ['d', 1 / 4],
    ]);
    expect([...rrfFuse([['first']])]).toStrictEqual([['first', 1 / 61]]);
    expect([...rrfFuse([[], []])]).toStrictEqual([]);
  });

  it('filters held subjects, held bases, expired entries, denied revisions, and resolved or spoiled items', { timeout: 20_000 }, () =>
    withDb(async db => {
      const seed = { occurredAt: daysAgo(1) };
      await db.tx(scope, tx => seedRetrieval(tx, [
        { ...seed, id: 'b-accepted', validAt: asOf },
        { ...seed, id: 'a-accepted', validAt: asOf, validUntil: daysAgo(-1), invalidAt: daysAgo(-1) },
        { ...seed, id: 'held-subject', validAt: asOf },
        { ...seed, id: 'held-basis', basis: ['held-subject'] },
        { ...seed, id: 'expired', validUntil: asOf },
        { ...seed, id: 'invalid-at-query', invalidAt: asOf },
        { ...seed, id: 'future', validAt: daysAgo(-1) },
        { ...seed, id: 'cold', tier: 'cold' },
        { ...seed, id: 'resolved', state: 'resolved' },
        { ...seed, id: 'spoiled', exposure: 'solution_seen' },
        { ...seed, id: 'denied-revision', revisionPurpose: ['storage'] },
        { ...seed, id: 'denied-fact', purpose: ['storage'], revisionPurpose: ['teaching'] },
      ]));
      await db.snapshot(scope, async tx => {
        const options = { now: asOf, held: ['held-subject'], mode: 'graph' as const, nodeIds: ['wave'] };
        const rows = await queryRetrievalIndexText(tx, options);
        expect(rows.map(row => [row.id, row.terms, row.rev, row.tier, row.concepts])).toStrictEqual([
          ['a-accepted', 'wave', 1, 'warm', ['wave']],
          ['b-accepted', 'wave', 1, 'warm', ['wave']],
        ]);
        expect((await queryRetrievalIndexText(tx, { ...options, limit: 1 })).map(row => row.id)).toStrictEqual(['a-accepted']);
        expect(await queryRetrievalIndexText(tx, { ...options, nodeIds: [] })).toStrictEqual([]);
      });
    }));

  it('keeps the deterministic 40th hot and 500th warm entries and applies recency and resolution boundaries', { timeout: 20_000 }, () =>
    withDb(async db => {
      const hot = Array.from({ length: 41 }, (_, i) => ({ id: 'hot-' + String(i).padStart(2, '0'), occurredAt: daysAgo(14) }));
      const warm = Array.from({ length: 501 }, (_, i) => ({
        id: 'warm-' + String(i).padStart(3, '0'), occurredAt: daysAgo(20), factType: 'fixture.reference',
      }));
      await db.tx(scope, tx => seedRetrieval(tx, [
        ...hot, ...warm,
        { id: 'resolved', occurredAt: asOf, state: 'resolved' },
        { id: 'old', occurredAt: daysAgo(31) },
        { id: 'stable', occurredAt: daysAgo(1), concepts: ['stable'], factType: 'fixture.reference' },
        { id: 'invalidated', occurredAt: asOf, invalidAt: asOf, tier: 'hot' },
      ]));
      expect(await db.tx(scope, tx => reclassifyRetrievalTiers(tx, asOf, ['stable'])))
        .toStrictEqual({ hot: 40, warm: 501, cold: 4 });
      expect(await db.snapshot(scope, readRetrievalTierCounts)).toStrictEqual({ hot: 40, warm: 501, cold: 4 });
      const targets = ['hot-39', 'hot-40', 'warm-499', 'warm-500', 'resolved', 'old', 'stable', 'invalidated'];
      const { rows } = await db.query(
        'SELECT fact_id, tier FROM retrieval_index WHERE learner_id=$1 AND fact_id=ANY($2::text[]) ORDER BY fact_id',
        [learner, targets],
      );
      expect(rows).toStrictEqual([
        { fact_id: 'hot-39', tier: 'hot' }, { fact_id: 'hot-40', tier: 'warm' },
        { fact_id: 'invalidated', tier: 'hot' }, { fact_id: 'old', tier: 'cold' },
        { fact_id: 'resolved', tier: 'cold' }, { fact_id: 'stable', tier: 'cold' },
        { fact_id: 'warm-499', tier: 'warm' }, { fact_id: 'warm-500', tier: 'cold' },
      ]);
    }));
});
