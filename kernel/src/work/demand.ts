import { canonicalJsonString } from '../commands/canonical.ts';
import type { DbTransaction, ReadTransaction } from '../db/types.ts';
import type { Tick } from '../declarations/ids.ts';
import type { JsonObject } from '../declarations/types.ts';
import { newUlid } from './identity.ts';

export const todoSlot = 'working.todo';

export type WorkRef = { readonly learner: string; readonly workId: string; readonly generation: string };
export type OutboxPendingState = 'pending' | 'capability_pending' | 'routed_pending';
export type WorkRequest = { readonly slotType: string; readonly slotKey: string; readonly deriver: string };
type PendingWorkTarget = { readonly id: string; readonly slotType: string; readonly slotKey: string };
type CurrentWork = { id: string; generation: string; deriver: string; state: string; requested_tick: string };

/** Ensure a slot_state row exists without disturbing an existing slot; returns true if inserted. */
export async function ensureSlotStateRow(
  tx: DbTransaction,
  tick: Tick,
  slotType: string,
  slotKey: string,
  scopeKeys: JsonObject | string = {},
): Promise<boolean> {
  const encoded = typeof scopeKeys === 'string' ? scopeKeys : canonicalJsonString(scopeKeys);
  const { rowCount } = await tx.insert('slot_state', {
    learner_id: tx.learner, slot_type: slotType, slot_key: slotKey, scope_keys: encoded, changed_tick: tick,
  }, { ignoreConflict: ['learner_id', 'slot_type', 'slot_key'] });
  return rowCount > 0;
}

/** Block ready work for one or more slot keys and record the terminal slot error. */
export async function blockWorkForSlot(
  tx: DbTransaction,
  tick: Tick,
  slotType: string,
  slotKey: string | readonly string[],
  lastError: JsonObject,
): Promise<number> {
  const keys = Array.isArray(slotKey) ? slotKey : [slotKey];
  if (!keys.length) return 0;
  const blocked = await tx.query(
    `UPDATE work SET state='blocked', execution_ref=NULL
     WHERE learner_id=$1 AND slot_type=$2 AND slot_key=ANY($3::text[]) AND state='ready'`,
    [tx.learner, slotType, keys],
  );
  await tx.query(
    `UPDATE slot_state SET pending='none', changed_tick=$4, last_error=$5
     WHERE learner_id=$1 AND slot_type=$2 AND slot_key=ANY($3::text[])`,
    [tx.learner, slotType, keys, tick, JSON.stringify(lastError)],
  );
  return blocked.rowCount;
}

/** Register demand with the caller's existing learner write lock and tick. */
export async function requestWork(
  tx: DbTransaction,
  tick: Tick,
  request: WorkRequest,
  pendingState?: OutboxPendingState,
): Promise<WorkRef> {
  const { slotType, slotKey, deriver } = request;
  if (slotType === todoSlot) throw new Error('Register working.todo through emitTodo');
  const { rows: [current] } = await tx.query<CurrentWork>(
    `SELECT id, generation::text, deriver, state, requested_tick::text FROM work
     WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`,
    [tx.learner, slotType, slotKey],
  );
  if (current?.state === 'ready' && current.requested_tick === tick && current.deriver === deriver) {
    return { learner: tx.learner, workId: current.id, generation: current.generation };
  }
  return writeReadyGeneration(tx, tick, request, current, pendingState);
}

/** Create the catalog entry and enqueue demand in the caller's learner write. */
export async function requestCatalogedWork(
  tx: DbTransaction,
  tick: Tick,
  request: WorkRequest,
  scope: string,
  options: { reuseSlot?: true; pendingState?: OutboxPendingState } = {},
): Promise<void> {
  const inserted = await ensureSlotStateRow(tx, tick, request.slotType, request.slotKey, scope);
  if (inserted || options.reuseSlot) await requestWork(tx, tick, request, options.pendingState);
}

/** Enqueue a new execution after the caller has fenced the prior generation under the learner lock. */
export async function writeReadyGeneration(
  tx: DbTransaction,
  tick: Tick,
  request: WorkRequest,
  current: Pick<CurrentWork, 'id' | 'generation'> | undefined,
  pendingState?: OutboxPendingState,
): Promise<WorkRef> {
  const { slotType, slotKey, deriver } = request;
  const workId = current?.id ?? newUlid();
  const generation = current ? (BigInt(current.generation) + 1n).toString() : '1';
  const executionRef = newUlid();
  if (current) {
    await tx.query(
      `UPDATE work SET deriver=$3, state='ready', generation=$4, requested_tick=$5,
         execution_ref=$6, gather=NULL, gather_manifest=NULL
       WHERE learner_id=$1 AND id=$2`,
      [tx.learner, workId, deriver, generation, tick, executionRef],
    );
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
  tx: DbTransaction,
  slot: Pick<WorkRequest, 'slotType' | 'slotKey'>,
  ref: WorkRef,
  executionRef: string,
  pendingState: OutboxPendingState = 'pending',
) {
  await tx.query(
    `UPDATE slot_state SET pending='queued',
       last_error=CASE WHEN last_error->>'status'='blocked' THEN NULL ELSE last_error END
     WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`,
    [tx.learner, slot.slotType, slot.slotKey],
  );
  await tx.insert('work_outbox', {
    learner_id: tx.learner, intent_id: executionRef, work_id: ref.workId, generation: ref.generation, state: pendingState,
  });
  await tx.query(
    `SELECT pg_notify('work_outbox_ready_' || lower(store_id), $1) FROM kernel_runtime_identity WHERE singleton`,
    [JSON.stringify({ kind: 'work', state: pendingState, executionRef })],
  );
  return ref;
}

export const clearWaits = (tx: DbTransaction, workId: string) =>
  tx.query('DELETE FROM work_waits WHERE learner_id=$1 AND work_id=$2', [tx.learner, workId]);

/** Cancel selected open work, with opt-in cancellation of blocked work in named slot types. */
export async function cancelPendingWork(
  tx: DbTransaction,
  tick: Tick,
  rows: readonly PendingWorkTarget[],
  reason: string,
  options: { readonly includeBlockedSlotTypes?: readonly string[] } = {},
): Promise<void> {
  const error = JSON.stringify({ reason });
  const blockedSlotTypes = options.includeBlockedSlotTypes ?? [];
  for (const row of rows) {
    const updated = await tx.query(
      `UPDATE work SET state='cancelled', revision=revision + CASE WHEN slot_type=$3 THEN 1 ELSE 0 END,
         gather=NULL, gather_manifest=NULL
       WHERE learner_id=$1 AND id=$2
         AND (state IN ('ready','waiting') OR (slot_type=ANY($4::text[]) AND state='blocked'))`,
      [tx.learner, row.id, todoSlot, blockedSlotTypes],
    );
    if (!updated.rowCount) continue;
    await clearWaits(tx, row.id);
    await tx.query(
      `UPDATE slot_state SET pending='none', changed_tick=$4, last_error=$5
       WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`,
      [tx.learner, row.slotType, row.slotKey, tick, error],
    );
  }
}

export const setPending = (
  tx: DbTransaction,
  slot: Pick<WorkRequest, 'slotType' | 'slotKey'>,
  pending: 'queued' | 'waiting' | 'none',
  changedTick: Tick | null = null,
) => tx.query(
  `UPDATE slot_state SET pending=$4, changed_tick=COALESCE($5::bigint, changed_tick)
   WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`,
  [tx.learner, slot.slotType, slot.slotKey, pending, changedTick],
);

export async function readCurrentWork(
  tx: ReadTransaction,
  ref: WorkRef,
  states: readonly ('ready' | 'waiting')[],
): Promise<WorkRequest | null> {
  if (tx.learner !== ref.learner) return null;
  const { rows: [row] } = await tx.query<WorkRequest>(
    `SELECT slot_type AS "slotType", slot_key AS "slotKey", deriver
     FROM work WHERE learner_id=$1 AND id=$2 AND generation=$3 AND state=ANY($4::text[])`,
    [tx.learner, ref.workId, ref.generation, states],
  );
  return row ?? null;
}

/** Check execution eligibility within the caller's transaction. */
export const readReadyWork = (tx: ReadTransaction, ref: WorkRef): Promise<WorkRequest | null> =>
  readCurrentWork(tx, ref, ['ready']);
