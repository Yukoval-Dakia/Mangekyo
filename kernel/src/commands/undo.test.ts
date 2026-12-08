import { describe, expect, it, vi } from 'vitest';
import { withLearnerDatabase } from '../../test/learner-database.ts';
import { defineCommand, defineFact, defineModule } from '../declarations/define.ts';
import { commandId, factId, learnerId, type FactId, type Revision } from '../declarations/ids.ts';
import { stableId } from '../declarations/random.ts';
import type { Json } from '../declarations/types.ts';
import type { CommandHooks } from './contracts.ts';
import { classifyKernelError } from './errors.ts';
import { createCommandHandler, UNDO_COMMAND_TYPE, undoCommand } from './index.ts';

const learner = learnerId(stableId('undo-test-learner'));
const noteFact = defineFact<{ text: string }>({
  type: 'test.note',
  schema: {
    parse(value: unknown) {
      if (typeof value !== 'object' || value === null || typeof (value as { text?: unknown }).text !== 'string') {
        throw new Error('invalid note');
      }
      return { text: (value as { text: string }).text };
    },
  },
});

const passThrough = <T>() => ({ parse: (v: unknown) => v as T });

const createNote = defineCommand<{ id: FactId; text: string; sticky?: boolean; purpose?: string[] }>({
  type: 'test.createNote',
  schema: passThrough(),
  destructive: false,
  write(_ctx, input) {
    const { id, text, sticky, purpose } = input;
    return [{
      kind: 'create', id, factType: 'test.note', data: { text },
      ...(sticky ? { sticky: true } : {}),
      ...(purpose ? { purpose } : {}),
    }];
  },
});

const createTwoNotes = defineCommand<{ idA: FactId; idB: FactId; text: string }>({
  type: 'test.createTwoNotes',
  schema: passThrough(),
  destructive: false,
  write(_ctx, input) {
    return [
      { kind: 'create', id: input.idA, factType: 'test.note', data: { text: `${input.text}-A` } },
      { kind: 'create', id: input.idB, factType: 'test.note', data: { text: `${input.text}-B` } },
    ];
  },
});

const updateNote = defineCommand<{ id: FactId; expectedRev: Revision; text: string; sticky?: boolean }>({
  type: 'test.updateNote',
  schema: passThrough(),
  destructive: false,
  write(_ctx, input) {
    const { id, expectedRev, text, sticky } = input;
    return [{
      kind: 'correct', id, expectedRev, data: { text },
      ...(sticky === undefined ? {} : { sticky }),
    }];
  },
});

const retractNote = defineCommand<{ id: FactId; expectedRev: Revision }>({
  type: 'test.retractNote',
  schema: passThrough(),
  destructive: false,
  write(_ctx, input) {
    return [{ kind: 'retract', id: input.id, expectedRev: input.expectedRev }];
  },
});

const proposeNote = defineCommand<{ id: FactId; text: string }>({
  type: 'test.proposeNote',
  schema: passThrough(),
  destructive: true,
  write(_ctx, input) {
    return [{ kind: 'create', id: input.id, factType: 'test.note', data: { text: input.text } }];
  },
});

const testModule = {
  definition: defineModule({ name: 'test' }),
  facts: new Map([[noteFact.type, noteFact]]),
  commands: new Map([createNote, createTwoNotes, updateNote, retractNote, proposeNote].map(c => [c.type, c])),
  slots: new Map(),
  derivers: new Map(),
};

const noopHooks = { onFactsChanged: async () => {} };
const handleFor = (db: Parameters<typeof createCommandHandler>[0]) =>
  createCommandHandler(db, { modules: [testModule], hooks: noopHooks });

describe('kernel atomic undoCommand', () => {
  it('atomically retracts created facts, marks target undone, replays idempotently, and blocks double undo', async () => {
    await withLearnerDatabase(learner, async db => {
      const onFactsChanged = vi.fn<CommandHooks['onFactsChanged']>(async () => {});
      const handle = handleFor(db);
      const id = factId(stableId('undo-create-fact'));
      const cmdId = commandId(stableId('undo-create-cmd'));
      await handle({ learner, id: cmdId, type: 'test.createNote', actor: 'learner', purpose: 'storage', input: { id, text: 'hello' } });

      const receipt = await undoCommand(db, {
        commandId: cmdId, requestId: 'req-undo-1', actor: 'learner', reason: '误操作', hooks: { onFactsChanged },
      });
      expect(receipt).toMatchObject({
        state: 'done', undoneCommandId: cmdId, replayed: false, reason: '误操作',
        wrote: [{ learner, id, rev: 2 }],
      });
      expect(onFactsChanged).toHaveBeenCalledTimes(1);
      expect(onFactsChanged.mock.calls[0]?.[2]).toEqual([{ ref: { learner, id, rev: 2 }, factType: 'test.note', kind: 'retract' }]);

      const cmdRow = (await db.query<{ state: string; undo_command_id: string | null }>(
        'SELECT state, undo_command_id FROM commands WHERE learner_id=$1 AND id=$2', [learner, cmdId],
      )).rows[0];
      expect(cmdRow).toEqual({ state: 'undone', undo_command_id: receipt.undoCommandId });

      const undoRow = (await db.query<{ type: string; state: string }>(
        'SELECT type, state FROM commands WHERE learner_id=$1 AND id=$2', [learner, receipt.undoCommandId],
      )).rows[0];
      expect(undoRow).toEqual({ type: UNDO_COMMAND_TYPE, state: 'done' });

      const factRow = (await db.query<{ current_rev: number; retracted_rev: number | null }>(
        'SELECT current_rev, retracted_rev FROM facts WHERE learner_id=$1 AND id=$2', [learner, id],
      )).rows[0];
      expect(factRow).toEqual({ current_rev: 2, retracted_rev: 2 });

      const revs = (await db.query<{ rev: number; kind: string }>(
        'SELECT rev, kind FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev', [learner, id],
      )).rows;
      expect(revs).toEqual([{ rev: 1, kind: 'value' }, { rev: 2, kind: 'retraction' }]);

      const replay = await undoCommand(db, {
        learner, commandId: cmdId, requestId: 'req-undo-1', actor: 'learner', reason: '误操作',
      });
      expect(replay).toMatchObject({
        undoCommandId: receipt.undoCommandId, undoneCommandId: cmdId, replayed: true, wrote: receipt.wrote,
      });

      await expect(undoCommand(db, {
        learner, commandId: cmdId, requestId: 'req-undo-1', actor: 'learner', reason: '不同理由',
      })).rejects.toThrow(/different command identity/);

      await expect(undoCommand(db, {
        learner, commandId: cmdId, requestId: 'req-undo-2', actor: 'learner',
      })).rejects.toSatisfy((err: unknown) => classifyKernelError(err).kind === 'command_already_undone');

      await expect(undoCommand(db, {
        learner, commandId: receipt.undoCommandId, requestId: 'req-undo-of-undo', actor: 'learner',
      })).rejects.toSatisfy((err: unknown) => classifyKernelError(err).kind === 'command_not_undoable');
    }, { postgres: false });
  });

  it('restores prior value on undo of correct and retract using append-only revisions', async () => {
    await withLearnerDatabase(learner, async db => {
      const handle = handleFor(db);
      const id = factId(stableId('undo-restore-fact'));
      await handle({
        learner, id: commandId(stableId('c1')), type: 'test.createNote', actor: 'learner', purpose: 'storage',
        input: { id, text: 'v1', purpose: ['storage', 'learning'] },
      });
      const editCmd = commandId(stableId('c2'));
      await handle({
        learner, id: editCmd, type: 'test.updateNote', actor: 'learner', purpose: 'storage',
        input: { id, expectedRev: 1, text: 'v2', sticky: true },
      });

      const undoEdit = await undoCommand(db, { learner, commandId: editCmd, requestId: 'undo-edit', actor: 'learner' });
      expect(undoEdit.wrote).toEqual([{ learner, id, rev: 3 }]);
      const afterEditUndo = (await db.query<{ current_rev: number; sticky: boolean; access_epoch: string; data: Json }>(
        `SELECT f.current_rev, f.sticky, f.access_epoch::text AS access_epoch, r.data
         FROM facts f JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
         WHERE f.learner_id=$1 AND f.id=$2`,
        [learner, id],
      )).rows[0];
      expect(afterEditUndo).toMatchObject({ current_rev: 3, sticky: false, data: { text: 'v1' } });
      expect(Number(afterEditUndo!.access_epoch)).toBeGreaterThanOrEqual(1);

      const retCmd = commandId(stableId('c3'));
      await handle({
        learner, id: retCmd, type: 'test.retractNote', actor: 'learner', purpose: 'storage',
        input: { id, expectedRev: 3 },
      });
      const undoRetract = await undoCommand(db, { learner, commandId: retCmd, requestId: 'undo-retract', actor: 'learner' });
      expect(undoRetract.wrote).toEqual([{ learner, id, rev: 5 }]);
      const afterRetractUndo = (await db.query<{ current_rev: number; retracted_rev: number | null; data: Json }>(
        `SELECT f.current_rev, f.retracted_rev, r.data
         FROM facts f JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
         WHERE f.learner_id=$1 AND f.id=$2`,
        [learner, id],
      )).rows[0];
      expect(afterRetractUndo).toEqual({ current_rev: 5, retracted_rev: null, data: { text: 'v1' } });
    }, { postgres: false });
  });

  it('rolls back entire transaction on partial revision conflict and enforces sticky & state guards', async () => {
    await withLearnerDatabase(learner, async db => {
      const handle = handleFor(db);
      const idA = factId(stableId('multi-a'));
      const idB = factId(stableId('multi-b'));
      const batchCmd = commandId(stableId('batch-cmd'));
      await handle({
        learner, id: batchCmd, type: 'test.createTwoNotes', actor: 'learner', purpose: 'storage',
        input: { idA, idB, text: 'pair' },
      });
      await handle({
        learner, id: commandId(stableId('edit-b')), type: 'test.updateNote', actor: 'learner', purpose: 'storage',
        input: { id: idB, expectedRev: 1, text: 'edited-B' },
      });

      await expect(undoCommand(db, {
        learner, commandId: batchCmd, requestId: 'undo-batch-conflict', actor: 'learner',
      })).rejects.toSatisfy((err: unknown) => classifyKernelError(err).kind === 'revision_conflict');

      const rowA = (await db.query<{ current_rev: number; retracted_rev: number | null }>(
        'SELECT current_rev, retracted_rev FROM facts WHERE learner_id=$1 AND id=$2', [learner, idA],
      )).rows[0];
      expect(rowA).toEqual({ current_rev: 1, retracted_rev: null });
      const cmdRow = (await db.query<{ state: string; undo_command_id: string | null }>(
        'SELECT state, undo_command_id FROM commands WHERE learner_id=$1 AND id=$2', [learner, batchCmd],
      )).rows[0];
      expect(cmdRow).toEqual({ state: 'done', undo_command_id: null });

      const stickyId = factId(stableId('sticky-note'));
      const stickyCmd = commandId(stableId('sticky-cmd'));
      await handle({
        learner, id: stickyCmd, type: 'test.createNote', actor: 'learner', purpose: 'storage',
        input: { id: stickyId, text: 'mine', sticky: true },
      });
      await expect(undoCommand(db, {
        learner, commandId: stickyCmd, requestId: 'companion-undo-sticky', actor: 'companion',
      })).rejects.toThrow(/Companion cannot undo sticky fact/);

      const propCmd = commandId(stableId('prop-cmd'));
      await handle({
        learner, id: propCmd, type: 'test.proposeNote', actor: 'companion', purpose: 'storage',
        input: { id: factId(stableId('prop-note')), text: 'draft' },
      });
      await expect(undoCommand(db, {
        learner, commandId: propCmd, requestId: 'undo-proposed', actor: 'learner',
      })).rejects.toSatisfy((err: unknown) => classifyKernelError(err).kind === 'command_not_undoable');

      await expect(undoCommand(db, {
        learner, commandId: commandId(stableId('missing-cmd')), requestId: 'undo-missing', actor: 'learner',
      })).rejects.toSatisfy((err: unknown) => classifyKernelError(err).kind === 'command_not_found');
    }, { postgres: false });
  });
});
