import { queryOne, queryRows } from '../db/insert.ts';
import { lockLearner } from '../db/learner.ts';
import type { Db } from '../db/types.ts';
import { commandId, learnerId, type CommandId, type FactId, type LearnerId, type Revision } from '../declarations/ids.ts';
import { stableId } from '../declarations/random.ts';
import type { CommandReceipt, Json, JsonObject } from '../declarations/types.ts';
import { assertDeletionWatermark, assertUnburned } from '../lifecycle.ts';
import { canonicalJsonString } from './canonical.ts';
import type { Actor, CommandHooks, FactChange } from './contracts.ts';
import { KernelCommandError } from './errors.ts';
import { applyFactWrites } from './writes.ts';

export const UNDO_COMMAND_TYPE = 'kernel.undoCommand';
export type UndoCommandInput = Readonly<{
  learner?: LearnerId; commandId: CommandId; requestId: string; actor: Actor;
  reason?: string; deletionWatermark?: string; hooks?: CommandHooks;
}>;
export type UndoCommandReceipt = CommandReceipt & Readonly<{
  undoneCommandId: CommandId; undoCommandId: CommandId; replayed: boolean; reason?: string;
}>;
type UndoRevRow = Readonly<{
  fact_id: FactId; rev: number; kind: 'value' | 'retraction'; fact_type: string; current_rev: number; sticky: boolean;
  author: string; purpose: readonly string[]; prior_kind: 'value' | 'retraction' | null; prior_data: Json;
  prior_purpose: readonly string[] | null; prior_sticky: boolean | null;
}>;
export async function undoCommand(db: Db, input: UndoCommandInput): Promise<UndoCommandReceipt> {
  const targetId = commandId(input.commandId), requestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
  if (!requestId) throw new Error('Undo request ID must be a non-empty string');
  if (input.actor !== 'learner' && input.actor !== 'companion') throw new Error('Undo actor must be learner or companion');
  if (input.reason !== undefined && typeof input.reason !== 'string') throw new Error('Undo reason must be a string');
  const learner = input.learner !== undefined ? learnerId(input.learner) : await (async () => {
    const rows = await queryRows<{ learner_id: string }>(db, 'SELECT learner_id FROM commands WHERE id=$1 LIMIT 2', [targetId]);
    if (rows.length !== 1) {
      throw rows.length
        ? new Error(`Learner ID is required to undo command: ${targetId}`)
        : new KernelCommandError('command_not_found', `Command not found: ${targetId}`);
    }
    return learnerId(rows[0]!.learner_id);
  })();
  const undoId = commandId(stableId(UNDO_COMMAND_TYPE, requestId));
  const reasonPart = input.reason === undefined ? {} : { reason: input.reason };
  const envelope: JsonObject = { actor: input.actor, purpose: 'storage', input: { commandId: targetId, ...reasonPart } };
  const canonicalEnvelope = canonicalJsonString(envelope);
  return db.tx({ learner }, async tx => {
    await lockLearner(tx, learner);
    await assertUnburned(tx, 'command', [undoId, targetId]);
    if (input.deletionWatermark !== undefined) await assertDeletionWatermark(tx, input.deletionWatermark);
    const existing = await queryOne<{ type: string; input: unknown; receipt: unknown }>(
      tx, 'SELECT type, input, receipt FROM commands WHERE learner_id=$1 AND id=$2', [learner, undoId],
    );
    if (existing) {
      if (existing.type !== UNDO_COMMAND_TYPE || canonicalJsonString(existing.input) !== canonicalEnvelope) {
        throw new KernelCommandError('duplicate_command', 'Command ID already used with a different command identity');
      }
      return { ...(existing.receipt as CommandReceipt), undoneCommandId: targetId, undoCommandId: undoId, replayed: true, ...reasonPart };
    }
    const target = await queryOne<{ type: string; state: string; receipt: unknown; undo_command_id: string | null }>(
      tx, 'SELECT type, state, receipt, undo_command_id FROM commands WHERE learner_id=$1 AND id=$2', [learner, targetId],
    );
    if (!target) throw new KernelCommandError('command_not_found', `Command not found: ${targetId}`);
    if (target.type === UNDO_COMMAND_TYPE) {
      throw new KernelCommandError('command_not_undoable', `Cannot undo an undo command: ${targetId}`);
    }
    if (target.state === 'undone' || target.undo_command_id !== null) {
      throw new KernelCommandError('command_already_undone', `Command already undone: ${targetId}`);
    }
    if (target.state !== 'done') {
      throw new KernelCommandError(
        'command_not_undoable', `Command is not undoable in state ${target.state}: ${targetId}`,
      );
    }
    const rawWrote = (target.receipt as { wrote?: readonly { id?: unknown }[] } | null)?.wrote;
    const receiptIds = Array.isArray(rawWrote) ? rawWrote.map(e => e?.id).filter((v): v is string => typeof v === 'string') : [];
    const written = await queryRows<UndoRevRow>(
      tx,
      `SELECT r.fact_id, r.rev, r.kind, r.author, f.type AS fact_type, f.current_rev, f.sticky, f.purpose,
              p.kind AS prior_kind, p.data AS prior_data, p.purpose AS prior_purpose, p.sticky AS prior_sticky
       FROM fact_revs r JOIN facts f ON (f.learner_id, f.id)=(r.learner_id, r.fact_id)
       LEFT JOIN fact_revs p ON (p.learner_id, p.fact_id, p.rev)=
         (r.learner_id, r.fact_id, CASE WHEN r.rev > 1 THEN COALESCE(r.corrects_rev, r.rev - 1) END)
       WHERE r.learner_id=$1 AND r.command_id=$2 ORDER BY r.fact_id, r.rev DESC`,
      [learner, targetId],
    );
    await assertUnburned(tx, 'fact', [...new Set([...receiptIds, ...written.map(row => row.fact_id)])]);
    const writtenIds = new Set<string>(written.map(row => row.fact_id));
    const missingId = receiptIds.find(id => !writtenIds.has(id));
    if (missingId) throw new KernelCommandError('not_found', `Fact does not exist: ${missingId}`);
    const grouped = new Map<FactId, { hi: UndoRevRow; lo: UndoRevRow }>();
    for (const row of written) {
      if (input.actor === 'companion') {
        if (row.sticky) {
          throw new KernelCommandError('protected_draft', `Companion cannot undo sticky fact: ${row.fact_id}`);
        }
        if (row.author !== 'companion') {
          throw new KernelCommandError(
            'protected_draft', `Companion cannot undo another author's revision: ${row.fact_id}`,
          );
        }
      }
      const entry = grouped.get(row.fact_id);
      if (entry) entry.lo = row;
      else grouped.set(row.fact_id, { hi: row, lo: row });
    }
    const plans = [...grouped.entries()].map(([id, { hi, lo }]) => {
      if (hi.current_rev !== hi.rev) throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
      const base = { id, factType: hi.fact_type, expectedRev: hi.current_rev };
      if (lo.rev === 1) {
        return {
          ...base, kind: 'retraction' as const, data: null as Json, purpose: hi.purpose, sticky: hi.sticky,
          changeKind: 'retract' as const,
        };
      }
      if (!lo.prior_kind || !lo.prior_purpose || lo.prior_sticky === null) throw new Error(`Prior fact revision missing: ${id}`);
      const changeKind: FactChange['kind'] = lo.prior_kind === 'retraction' ? 'retract' : hi.kind === 'retraction' ? 'create' : 'correct';
      return {
        ...base, kind: lo.prior_kind, data: lo.prior_data,
        purpose: lo.prior_purpose, sticky: lo.prior_sticky, changeKind,
      };
    });
    return tx.withLearnerWrite(async tick => {
      const changes: FactChange[] = [];
      const target = (type: string) => ({ type, schema: { parse: (value: unknown) => value } });
      for (const plan of plans) {
        const write = plan.kind === 'retraction'
          ? { kind: 'retract' as const, id: plan.id, expectedRev: plan.expectedRev as Revision }
          : { kind: 'restore' as const, id: plan.id, expectedRev: plan.expectedRev as Revision, data: plan.data, purpose: plan.purpose, sticky: plan.sticky };
        const [change] = await applyFactWrites(tx, tick, [write], {
          actor: input.actor, purpose: plan.purpose[0] ?? 'storage', commandId: undoId,
        }, target);
        if (!change) throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${plan.id}`);
        changes.push({ ...change, kind: plan.changeKind });
      }
      const receipt: CommandReceipt = {
        commandId: undoId, state: 'done', wrote: changes.map(c => c.ref), proposals: [],
        output: { undoneCommandId: targetId, ...reasonPart },
      };
      await tx.insert('commands', {
        learner_id: learner, id: undoId, type: UNDO_COMMAND_TYPE,
        input: canonicalEnvelope, state: 'done', receipt: JSON.stringify(receipt), tick,
      });
      const updated = await tx.query(
        "UPDATE commands SET state='undone', undo_command_id=$3 WHERE learner_id=$1 AND id=$2 AND state='done' AND undo_command_id IS NULL",
        [learner, targetId, undoId],
      );
      if (updated.rowCount !== 1) {
        throw new KernelCommandError('command_already_undone', `Command already undone: ${targetId}`);
      }
      await input.hooks?.onFactsChanged(tx, tick, changes);
      return { ...receipt, undoneCommandId: targetId, undoCommandId: undoId, replayed: false, ...reasonPart };
    });
  });
}
