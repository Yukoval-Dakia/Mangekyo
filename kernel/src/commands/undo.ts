import { lockLearner } from '../db/learner.ts';
import type { Db } from '../db/types.ts';
import { commandId, learnerId, type CommandId, type FactId, type LearnerId } from '../declarations/ids.ts';
import { stableId } from '../declarations/random.ts';
import type { CommandReceipt, Json, JsonObject } from '../declarations/types.ts';
import { assertDeletionWatermark, assertUnburned } from '../lifecycle.ts';
import { canonicalJsonString } from './canonical.ts';
import type { Actor, CommandHooks, FactChange } from './contracts.ts';
import { appendDirectFactRevision } from './writes.ts';

export const UNDO_COMMAND_TYPE = 'kernel.undoCommand';
export type UndoCommandInput = {
  readonly learner?: LearnerId; readonly commandId: CommandId; readonly requestId: string;
  readonly actor: Actor; readonly reason?: string; readonly deletionWatermark?: string; readonly hooks?: CommandHooks;
};
export type UndoCommandReceipt = CommandReceipt & {
  readonly undoneCommandId: CommandId; readonly undoCommandId: CommandId; readonly replayed: boolean; readonly reason?: string;
};
type UndoRevRow = {
  readonly fact_id: FactId; readonly rev: number; readonly kind: 'value' | 'retraction';
  readonly fact_type: string; readonly current_rev: number; readonly sticky: boolean; readonly purpose: readonly string[];
  readonly prior_kind: 'value' | 'retraction' | null; readonly prior_data: unknown;
  readonly prior_purpose: readonly string[] | null; readonly prior_sticky: boolean | null;
};

export async function undoCommand(db: Db, input: UndoCommandInput): Promise<UndoCommandReceipt> {
  const targetId = commandId(input.commandId);
  const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
  if (!requestId) throw new Error('Undo request ID must be a non-empty string');
  if (input.actor !== 'learner' && input.actor !== 'companion') throw new Error('Undo actor must be learner or companion');
  if (input.reason !== undefined && typeof input.reason !== 'string') throw new Error('Undo reason must be a string');
  const learner = input.learner !== undefined ? learnerId(input.learner) : await (async () => {
    const { rows } = await db.query<{ learner_id: string }>('SELECT learner_id FROM commands WHERE id=$1 LIMIT 2', [targetId]);
    if (rows.length !== 1) {
      throw new Error(rows.length ? `Learner ID is required to undo command: ${targetId}` : `Command not found: ${targetId}`);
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
    const existing = (await tx.query<{ type: string; input: unknown; receipt: unknown }>(
      'SELECT type, input, receipt FROM commands WHERE learner_id=$1 AND id=$2', [learner, undoId],
    )).rows[0];
    if (existing) {
      if (existing.type !== UNDO_COMMAND_TYPE || canonicalJsonString(existing.input) !== canonicalEnvelope) {
        throw new Error('Command ID already used with a different command identity');
      }
      return { ...(existing.receipt as CommandReceipt), undoneCommandId: targetId, undoCommandId: undoId, replayed: true, ...reasonPart };
    }
    const target = (await tx.query<{ type: string; state: string; receipt: unknown; undo_command_id: string | null }>(
      'SELECT type, state, receipt, undo_command_id FROM commands WHERE learner_id=$1 AND id=$2', [learner, targetId],
    )).rows[0];
    if (!target) throw new Error(`Command not found: ${targetId}`);
    if (target.type === UNDO_COMMAND_TYPE) throw new Error(`Cannot undo an undo command: ${targetId}`);
    if (target.state === 'undone' || target.undo_command_id !== null) throw new Error(`Command already undone: ${targetId}`);
    if (target.state !== 'done') throw new Error(`Command is not undoable in state ${target.state}: ${targetId}`);

    const rawWrote = (target.receipt as { wrote?: readonly { id?: unknown }[] } | null)?.wrote;
    const receiptIds = Array.isArray(rawWrote) ? rawWrote.map(e => e?.id).filter((v): v is string => typeof v === 'string') : [];
    const { rows: written } = await tx.query<UndoRevRow>(
      `SELECT r.fact_id, r.rev, r.kind, f.type AS fact_type, f.current_rev, f.sticky, f.purpose,
              p.kind AS prior_kind, p.data AS prior_data, p.purpose AS prior_purpose, p.sticky AS prior_sticky
       FROM fact_revs r JOIN facts f ON (f.learner_id, f.id) = (r.learner_id, r.fact_id)
       LEFT JOIN fact_revs p ON (p.learner_id, p.fact_id, p.rev) =
         (r.learner_id, r.fact_id, CASE WHEN r.rev > 1 THEN COALESCE(r.corrects_rev, r.rev - 1) END)
       WHERE r.learner_id=$1 AND r.command_id=$2 ORDER BY r.fact_id, r.rev DESC`,
      [learner, targetId],
    );
    await assertUnburned(tx, 'fact', [...new Set([...receiptIds, ...written.map(row => row.fact_id)])]);
    const writtenIds = new Set<string>(written.map(row => row.fact_id));
    const missingId = receiptIds.find(id => !writtenIds.has(id));
    if (missingId) throw new Error(`Fact does not exist: ${missingId}`);
    const grouped = new Map<FactId, { hi: UndoRevRow; lo: UndoRevRow }>();
    for (const row of written) {
      const entry = grouped.get(row.fact_id);
      if (entry) entry.lo = row;
      else grouped.set(row.fact_id, { hi: row, lo: row });
    }
    const plans = [...grouped.entries()].map(([id, { hi, lo }]) => {
      if (hi.current_rev !== hi.rev) throw new Error(`Fact revision conflict: ${id}`);
      if (input.actor === 'companion' && hi.sticky) throw new Error(`Companion cannot undo sticky fact: ${id}`);
      const base = { id, factType: hi.fact_type, expectedRev: hi.current_rev };
      if (lo.rev === 1) {
        return { ...base, kind: 'retraction' as const, data: null as Json, purpose: hi.purpose, sticky: hi.sticky, changeKind: 'retract' as const };
      }
      if (!lo.prior_kind || !lo.prior_purpose || lo.prior_sticky === null) throw new Error(`Prior fact revision missing: ${id}`);
      const raw = typeof lo.prior_data === 'string' ? JSON.parse(lo.prior_data) : lo.prior_data;
      const changeKind: FactChange['kind'] = lo.prior_kind === 'retraction' ? 'retract' : hi.kind === 'retraction' ? 'create' : 'correct';
      return {
        ...base, kind: lo.prior_kind, data: lo.prior_kind === 'retraction' ? null : (raw as Json),
        purpose: lo.prior_purpose, sticky: lo.prior_sticky, changeKind,
      };
    });
    return tx.withLearnerWrite(async tick => {
      const changes: FactChange[] = [];
      for (const plan of plans) {
        const rev = await appendDirectFactRevision(tx, tick, {
          id: plan.id, expectedRev: plan.expectedRev, kind: plan.kind, data: plan.data,
          purpose: plan.purpose, sticky: plan.sticky, commandId: undoId, author: input.actor,
        });
        if (rev === null) throw new Error(`Fact revision conflict: ${plan.id}`);
        changes.push({ ref: { learner, id: plan.id, rev }, factType: plan.factType, kind: plan.changeKind });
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
        `UPDATE commands SET state='undone', undo_command_id=$3
         WHERE learner_id=$1 AND id=$2 AND state='done' AND undo_command_id IS NULL`,
        [learner, targetId, undoId],
      );
      if (updated.rowCount !== 1) throw new Error(`Command already undone: ${targetId}`);
      await input.hooks?.onFactsChanged(tx, tick, changes);
      return { ...receipt, undoneCommandId: targetId, undoCommandId: undoId, replayed: false, ...reasonPart };
    });
  });
}
