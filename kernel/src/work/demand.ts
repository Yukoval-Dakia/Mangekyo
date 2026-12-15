import { canonicalJsonString } from '../commands/canonical.ts';
import { queryOne } from '../db/insert.ts';
import type { DbTransaction, ReadTransaction } from '../db/types.ts';
import type { Tick } from '../declarations/ids.ts';
import type { JsonObject } from '../declarations/types.ts';
import { newUlid } from './identity.ts';
import { sendPgNotify } from './work-queries.ts';

export const todoSlot = 'working.todo';
export type WorkRef = Readonly<{ learner: string; workId: string; generation: string; executionRef?: string }>;
export type OutboxPendingState = 'pending' | 'capability_pending' | 'routed_pending';
export type WorkRequest = Readonly<{ slotType: string; slotKey: string; deriver: string }>;
type PendingWorkTarget = Readonly<{ id: string; slotType: string; slotKey: string }>;
type CurrentWork = { id: string; generation: string; deriver: string; state: string; requested_tick: string };
const BY_SLOT = 'learner_id=$1 AND slot_type=$2 AND slot_key=$3';

export async function ensureSlotStateRow(
  tx: DbTransaction, tick: Tick, slotType: string, slotKey: string, scopeKeys: JsonObject | string = {},
): Promise<boolean> {
  const encoded = typeof scopeKeys === 'string' ? scopeKeys : canonicalJsonString(scopeKeys);
  const { rowCount } = await tx.insert('slot_state', {
    learner_id: tx.learner, slot_type: slotType, slot_key: slotKey, scope_keys: encoded, changed_tick: tick,
  }, { ignoreConflict: ['learner_id', 'slot_type', 'slot_key'] });
  return rowCount > 0;
}
export async function blockWorkForSlot(
  tx: DbTransaction, tick: Tick, slotType: string, slotKey: string | readonly string[], lastError: JsonObject,
): Promise<number> {
  const keys = Array.isArray(slotKey) ? slotKey : [slotKey];
  if (!keys.length) return 0;
  const blocked = await tx.query(`UPDATE work SET state='blocked', execution_ref=NULL
    WHERE learner_id=$1 AND slot_type=$2 AND slot_key=ANY($3::text[]) AND state='ready'`, [tx.learner, slotType, keys]);
  await tx.query(`UPDATE slot_state SET pending='none', changed_tick=$4, last_error=$5
    WHERE learner_id=$1 AND slot_type=$2 AND slot_key=ANY($3::text[])`, [tx.learner, slotType, keys, tick, JSON.stringify(lastError)]);
  return blocked.rowCount;
}
export async function requestWork(
  tx: DbTransaction, tick: Tick, request: WorkRequest, pendingState?: OutboxPendingState,
): Promise<WorkRef> {
  const { slotType, slotKey, deriver } = request;
  if (slotType === todoSlot) throw new Error('Register working.todo through emitTodo');
  const current = await queryOne<CurrentWork>(tx, `SELECT id, generation::text, deriver, state, requested_tick::text
    FROM work WHERE ${BY_SLOT}`, [tx.learner, slotType, slotKey]);
  if (current?.state === 'ready' && current.requested_tick === tick && current.deriver === deriver) {
    return { learner: tx.learner, workId: current.id, generation: current.generation };
  }
  return writeReadyGeneration(tx, tick, request, current, pendingState);
}
export async function requestCatalogedWork(
  tx: DbTransaction, tick: Tick, request: WorkRequest, scope: string,
  options: { reuseSlot?: true | 'renewScope'; pendingState?: OutboxPendingState } = {},
): Promise<void> {
  const created = await ensureSlotStateRow(tx, tick, request.slotType, request.slotKey, scope);
  if (!created && !options.reuseSlot) return;
  if (!created && options.reuseSlot === 'renewScope') {
    const renewed = await tx.query(`UPDATE slot_state SET scope_keys=$4, changed_tick=$5 WHERE ${BY_SLOT} AND pending='none'`,
      [tx.learner, request.slotType, request.slotKey, scope, tick]);
    if (!renewed.rowCount) throw new Error('Cannot replace the scope of pending work');
  }
  await requestWork(tx, tick, request, options.pendingState);
}
export async function writeReadyGeneration(
  tx: DbTransaction, tick: Tick, request: WorkRequest,
  current: Pick<CurrentWork, 'id' | 'generation'> | undefined, pendingState?: OutboxPendingState,
): Promise<WorkRef> {
  const { slotType, slotKey, deriver } = request, workId = current?.id ?? newUlid(), executionRef = newUlid();
  const generation = current ? (BigInt(current.generation) + 1n).toString() : '1';
  if (current) {
    await tx.query(`UPDATE work SET deriver=$3, state='ready', generation=$4, requested_tick=$5, execution_ref=$6,
      gather=NULL, gather_manifest=NULL WHERE learner_id=$1 AND id=$2`, [tx.learner, workId, deriver, generation, tick, executionRef]);
    await clearWaits(tx, workId);
  } else {
    await tx.insert('work', {
      learner_id: tx.learner, id: workId, slot_type: slotType, slot_key: slotKey,
      deriver, state: 'ready', generation, requested_tick: tick, execution_ref: executionRef,
    });
  }
  return enqueueGeneration(tx, request, { learner: tx.learner, workId, generation }, executionRef, pendingState);
}
export async function enqueueGeneration(
  tx: DbTransaction, slot: Pick<WorkRequest, 'slotType' | 'slotKey'>,
  ref: WorkRef, executionRef: string, pendingState: OutboxPendingState = 'pending',
) {
  await tx.query(`UPDATE slot_state SET pending='queued',
    last_error=CASE WHEN last_error->>'status'='blocked' THEN NULL ELSE last_error END WHERE ${BY_SLOT}`,
  [tx.learner, slot.slotType, slot.slotKey]);
  await tx.insert('work_outbox', {
    learner_id: tx.learner, intent_id: executionRef, work_id: ref.workId, generation: ref.generation, state: pendingState,
  });
  const payload = JSON.stringify({ kind: 'work', state: pendingState, executionRef });
  await sendPgNotify(tx, 'work_outbox_ready_', payload, { scopedToStore: true });
  return ref;
}
// An explicit retry may resume a blocked delivery without invalidating settled effects.
export async function resumeBlockedWork(tx: DbTransaction, ref: WorkRef & { executionRef: string }, failureCode: string) {
  if (!ref.executionRef || tx.learner !== ref.learner) return false;
  return tx.withLearnerWrite(async () => {
    const keys = [tx.learner, ref.workId, ref.generation, ref.executionRef, failureCode] as const;
    const job = await queryOne<Pick<WorkRequest, 'slotType' | 'slotKey'> & { lane: string }>(tx, `
      SELECT w.slot_type AS "slotType", w.slot_key AS "slotKey", o.state AS lane
      FROM work w JOIN slot_state s USING (learner_id,slot_type,slot_key)
      JOIN work_outbox o ON (o.learner_id,o.work_id,o.generation,o.intent_id)=(w.learner_id,w.id,w.generation,w.execution_ref)
      WHERE w.learner_id=$1 AND w.id=$2 AND w.generation=$3 AND w.execution_ref=$4 AND w.state='blocked'
        AND o.state IN ('delivered','routed_delivered') AND s.last_error->>'status'='blocked' AND s.last_error->>'code'=$5
      FOR UPDATE OF w`, keys);
    if (!job) return false;
    const next = newUlid();
    await tx.query("UPDATE work SET execution_ref=$3,state='ready' WHERE learner_id=$1 AND id=$2", [tx.learner, ref.workId, next]);
    await tx.query('DELETE FROM work_outbox WHERE learner_id=$1 AND intent_id=$2', [tx.learner, ref.executionRef]);
    await enqueueGeneration(tx, job, ref, next, job.lane === 'routed_delivered' ? 'routed_pending' : 'pending');
    return true;
  });
}

export const clearWaits = (tx: DbTransaction, workId: string) =>
  tx.query('DELETE FROM work_waits WHERE learner_id=$1 AND work_id=$2', [tx.learner, workId]);
export async function cancelPendingWork(
  tx: DbTransaction, tick: Tick, rows: readonly PendingWorkTarget[], reason: string,
  options: Readonly<{ includeBlockedSlotTypes?: readonly string[] }> = {},
): Promise<void> {
  const error = JSON.stringify({ reason }), blockedSlotTypes = options.includeBlockedSlotTypes ?? [];
  for (const row of rows) {
    const updated = await tx.query(`UPDATE work SET state='cancelled', revision=revision + CASE WHEN slot_type=$3 THEN 1 ELSE 0 END,
      gather=NULL, gather_manifest=NULL WHERE learner_id=$1 AND id=$2
        AND (state IN ('ready','waiting') OR (slot_type=ANY($4::text[]) AND state='blocked'))`,
    [tx.learner, row.id, todoSlot, blockedSlotTypes]);
    if (!updated.rowCount) continue;
    await clearWaits(tx, row.id);
    await tx.query(`UPDATE slot_state SET pending='none', changed_tick=$4, last_error=$5 WHERE ${BY_SLOT}`, [
      tx.learner, row.slotType, row.slotKey, tick, error,
    ]);
  }
}
export const setPending = (
  tx: DbTransaction, slot: Pick<WorkRequest, 'slotType' | 'slotKey'>,
  pending: 'queued' | 'waiting' | 'none', changedTick: Tick | null = null,
) => tx.query(`UPDATE slot_state SET pending=$4, changed_tick=COALESCE($5::bigint, changed_tick) WHERE ${BY_SLOT}`, [
  tx.learner, slot.slotType, slot.slotKey, pending, changedTick,
]);
export const readCurrentWork = async (
  tx: ReadTransaction, ref: WorkRef, states: readonly ('ready' | 'waiting')[],
): Promise<WorkRequest | null> => tx.learner !== ref.learner ? null : (await queryOne<WorkRequest>(tx, `SELECT
  slot_type AS "slotType", slot_key AS "slotKey", deriver FROM work
  WHERE learner_id=$1 AND id=$2 AND generation=$3 AND state=ANY($4::text[]) AND ($5::text IS NULL OR execution_ref=$5)`,
  [tx.learner, ref.workId, ref.generation, states, ref.executionRef ?? null])) ?? null;
export const readReadyWork = (tx: ReadTransaction, ref: WorkRef): Promise<WorkRequest | null> => readCurrentWork(tx, ref, ['ready']);
