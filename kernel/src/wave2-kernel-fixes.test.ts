import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { withLearnerDatabase } from '../test/learner-database.ts';
import { cosineSimilarity, createBusScope } from './bus.ts';
import type { CommandHooks } from './commands/contracts.ts';
import { createCommandHandler, readProposalById } from './commands/handle.ts';
import { undoCommand } from './commands/undo.ts';
import type { Db } from './db/types.ts';
import { defineCommand, defineFact, defineModule } from './declarations/define.ts';
import { commandId, factId, learnerId, type Revision } from './declarations/ids.ts';
import { stableId } from './declarations/random.ts';
import type { FactSnapshot, Json } from './declarations/types.ts';
import { eraseOriginal } from './lifecycle.ts';
import { formatSseFrame, parseSseText } from './sse-parser.ts';
import { EffectIdentityMismatch, upsertCompletedEffect } from './work/effects.ts';

const learner = learnerId(stableId('wave2-fixes'));
const scope = { learner };
const root = factId(stableId('wave2-root'));
const idFor = (name: string) => commandId(stableId('wave2', name));
const textFact = defineFact({ type: 'test.text', schema: z.string() });
const saveText = defineCommand({
  type: 'test.saveText', destructive: false,
  schema: z.object({
    id: z.string(), text: z.string(), expectedRev: z.number().optional(), basis: z.array(z.object({ id: z.string() })).optional(),
  }),
  write(_ctx, { id, text, expectedRev }) {
    return expectedRev === undefined
      ? [{ kind: 'create', id: factId(id), factType: textFact.type, data: text }]
      : [{ kind: 'correct', id: factId(id), expectedRev: expectedRev as Revision, data: text }];
  },
});
const testModule = {
  definition: defineModule({ name: 'test' }), facts: new Map([[textFact.type, textFact]]),
  commands: new Map([[saveText.type, saveText]]), slots: new Map(), derivers: new Map(),
};
const withDb = (test: (db: Db) => Promise<void>) => withLearnerDatabase(learner, test, { postgres: false });
const handler = (db: Db, beforeProposal?: CommandHooks['beforeProposal']) => createCommandHandler(db, {
  modules: [testModule], hooks: { onFactsChanged: async () => {}, ...(beforeProposal && { beforeProposal }) },
});
const save = (handle: ReturnType<typeof handler>, name: string, text: string, expectedRev?: number) =>
  handle({
    learner, id: idFor(name), type: saveText.type, actor: 'learner', purpose: 'storage',
    input: { id: root, text, ...(expectedRev === undefined ? {} : { expectedRev }) },
  });
const history = async (db: Db) => (await db.query<{ data: Json }>(
  'SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev', [learner, root],
)).rows.map(row => row.data);

it.each(['plain text', 'null'])('B1-01 restores the exact JSON string %j on undo', async original => {
  await withDb(async db => {
    const handle = handler(db);
    await save(handle, 'original', original);
    const edit = await save(handle, 'edit', 'edited text', 1);
    await undoCommand(db, { learner, commandId: edit.commandId, requestId: 'undo', actor: 'learner' });
    expect(await history(db)).toEqual([original, 'edited text', original]);
  });
});

it('A1-02 allows the companion to undo its own write and protects learner revisions', async () => {
  await withDb(async db => {
    const handle = handler(db);
    const original = await save(handle, 'original', 'learner text');
    const undo = (commandId: ReturnType<typeof idFor>, requestId: string) =>
      undoCommand(db, { learner, commandId, requestId, actor: 'companion' });
    await expect(undo(original.commandId, 'undo-learner')).rejects.toThrow('Companion cannot undo another author');
    expect(await history(db)).toEqual(['learner text']);
    const draft = factId(stableId('wave2-draft'));
    const created = await handle({
      learner, id: idFor('draft'), type: saveText.type, actor: 'companion', purpose: 'storage', input: { id: draft, text: 'draft' },
    });
    await expect(undo(created.commandId, 'undo-companion')).resolves.toMatchObject({ state: 'done', wrote: [{ id: draft, rev: 2 }] });
  });
});

const eraseRequest = { actor: 'learner', confirmed: true, requestId: idFor('erase'), root, expectedRev: 1 } as const;
const resolveRoot = async () => ({ ids: [root], commandTypes: [] });

it('B1-02 preserves the exact string generation across erasure retries', async () => {
  await withDb(async db => {
    await save(handler(db), 'original', 'text');
    const unlink = vi.fn(async () => {});
    const first = await eraseOriginal(db, scope, eraseRequest, resolveRoot, unlink);
    expect(first.generation).toBe('2');
    expect(await eraseOriginal(db, scope, eraseRequest, resolveRoot, unlink)).toEqual(first);
    expect(unlink).toHaveBeenCalledTimes(1);
  });
});

it('A1-03 rejects stale erasure confirmation before modifying either storage layer', async () => {
  await withDb(async db => {
    const handle = handler(db);
    await save(handle, 'original', 'confirmed text');
    await save(handle, 'edit', 'new text', 1);
    const unlink = vi.fn(async () => {});
    await expect(eraseOriginal(db, scope, eraseRequest, resolveRoot, unlink)).rejects.toMatchObject({ status: 409 });
    expect(await history(db)).toEqual(['confirmed text', 'new text']);
    expect(unlink).not.toHaveBeenCalled();
  });
});

it('B1-05 formats undefined SSE data as an empty data field', () => {
  expect(parseSseText(formatSseFrame({ data: undefined }))).toEqual([{ event: 'message', data: '' }]);
});

it.each(['9'.repeat(309), String(Number.MAX_SAFE_INTEGER + 1)])('B1-06 ignores an unsafe SSE retry', retry => {
  expect(parseSseText(`retry: 2000\nretry: ${retry}\ndata: ok\n\n`)).toEqual([{ event: 'message', retry: 2000, data: 'ok' }]);
});

it('B1-07 compares vectors with extreme finite magnitudes', () => {
  expect(cosineSimilarity([1e200], [1e200])).toBe(1);
  expect(cosineSimilarity([1e-200], [-1e200])).toBe(-1);
});

const busFor = (db: Db, handle: ReturnType<typeof handler>) => createBusScope({ db, learner }, {
  actor: 'companion', purpose: 'storage', defaultPreset: 'full', maySend: () => true,
  presets: new Map([['full' as const, (fact: FactSnapshot) => fact.value]]),
}, handle);

it.each([
  { name: 'invalid input', input: { id: root, text: 1 }, type: saveText.type, code: 'invalid_args', hookCalls: 0 },
  {
    name: 'missing basis', input: { id: root, text: 'draft', basis: [{ id: root }] },
    type: saveText.type, code: 'not_found', hookCalls: 0,
  },
  { name: 'denied by hook', input: { id: root, text: 'draft' }, type: saveText.type, code: 'invalid_args', hookCalls: 1 },
  { name: 'unknown command', input: { id: root, text: 'draft' }, type: 'test.unknown', code: 'invalid_args', hookCalls: 0 },
])('A1-01 validates red proposals before persistence ($name)', async ({ input, type, code, hookCalls }) => {
  await withDb(async db => {
    const hook = vi.fn(async () => { throw new Error('Proposal denied by policy'); });
    const bus = busFor(db, handler(db, hook));
    const id = idFor('proposal');
    expect(await bus.mutateSafe!({ id, type, input, autonomyTier: 3 })).toMatchObject({ ok: false, code });
    expect(hook).toHaveBeenCalledTimes(hookCalls);
    expect(await db.snapshot(scope, tx => readProposalById(tx, id))).toBeUndefined();
  });
});

it.each(['confirm', 'reject'])('A1-01 can %s a red proposal for a non-destructive command', async selection => {
  await withDb(async db => {
    const hook = vi.fn(async () => {});
    const handle = handler(db, hook);
    const bus = busFor(db, handle);
    const id = idFor('proposal');
    const mutation = { id, type: saveText.type, input: { id: root, text: 'draft' }, autonomyTier: 3 } as const;
    const proposed = await bus.mutateSafe!(mutation);
    expect(proposed).toMatchObject({ ok: true, autonomy: 'red', proposalId: id, confirmationRequired: true });
    expect(await bus.mutateSafe!(mutation)).toEqual(proposed);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(await history(db)).toEqual([]);
    const decision = await handle.decideProposal(
      { learner, id: idFor('decision'), proposalId: id, type: saveText.type, purpose: 'storage', selection },
      async (_tx, input) => selection === 'confirm' ? input : null,
    );
    expect(decision.state).toBe(selection === 'confirm' ? 'done' : 'rejected');
    expect(await history(db)).toEqual(selection === 'confirm' ? ['draft'] : []);
  });
});

it('A1-07 preserves the effect receipt on a conflicting input and accepts updates with the same input', async () => {
  await withDb(async db => {
    const record = { ownerKind: 'session', ownerId: 'session', stepKey: 'title', label: 'title', input: 'source' } as const;
    const publish = (input: string, result: string) => db.tx(scope, tx => tx.withLearnerWrite(tick =>
      upsertCompletedEffect(tx, tick, { ...record, input, result }),
    ));
    const receipt = async () => (await db.query('SELECT result, input_digest, ended_tick FROM effects')).rows[0];
    await publish(record.input, 'old title');
    const original = await receipt();
    await expect(publish('different source', 'wrong title')).rejects.toThrow(EffectIdentityMismatch);
    expect(await receipt()).toEqual(original);
    await publish(record.input, 'updated title');
    expect(await receipt()).toMatchObject({ result: 'updated title' });
  });
});
