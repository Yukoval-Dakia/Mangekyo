import { markSlotFailed } from '../../kernel/src/commands/fact-queries.ts';
import type { Db, DbTransaction, ReadTransaction } from '../../kernel/src/db/types.ts';
import type { CommandId, LearnerId, Tick } from '../../kernel/src/declarations/ids.ts';
import type { Json } from '../../kernel/src/declarations/types.ts';
import { recordCompletedEffect } from '../../kernel/src/work/effects.ts';

export async function blockUnconfirmedTeachingWork(
  lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>,
  slotType: string,
  confirmMessage: string,
) {
  await lockedTx(async tx => {
    const { rows } = await tx.query<{ id: string }>(
      `SELECT w.slot_key AS id FROM work w
       JOIN facts f ON (f.learner_id,f.id)=(w.learner_id,w.slot_key) AND f.type='activity.studyTurn'
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       JOIN facts origin ON (origin.learner_id,origin.id)=(f.learner_id,r.data->>'sessionId')
       JOIN fact_revs root ON (root.learner_id,root.fact_id,root.rev)=(origin.learner_id,origin.id,origin.current_rev)
       WHERE w.learner_id=$1 AND w.slot_type=$2 AND w.state='ready' AND (r.data->>'accountConfirmation' IS DISTINCT FROM '1' OR r.data->>'accountRevision' IS NULL)
         AND (r.data ?| ARRAY['attachment','jitContextVersion','accountRevision']
           OR root.data ?| ARRAY['attachment','jitContextVersion','accountRevision'])`,
      [tx.learner, slotType],
    );
    const ids = rows.map(row => row.id);
    if (!ids.length) return;
    await tx.withLearnerWrite(async tick => {
      await tx.query(
        `UPDATE work SET state='blocked',execution_ref=NULL WHERE learner_id=$1 AND slot_type=$2
         AND slot_key=ANY($3::text[]) AND state='ready'`,
        [tx.learner, slotType, ids],
      );
      await tx.query(
        `UPDATE slot_state SET pending='none',changed_tick=$4,last_error=$5
         WHERE learner_id=$1 AND slot_type=$2 AND slot_key=ANY($3::text[])`,
        [tx.learner, slotType, ids, tick, JSON.stringify({ status: 'failed', message: confirmMessage })],
      );
    });
  });
}

export function bindStudioSessionEffectWriter(tx: DbTransaction, ownerId: string) {
  // Existing Studio receipts encode absent values as null.
  const asJson = (value: unknown): Json => JSON.parse(JSON.stringify(value, (_key, entry) => entry ?? null));
  return (stepKey: string, label: string, input: unknown, result: unknown) =>
    tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId, stepKey, label, input: asJson(input), result: asJson(result),
    }));
}

export async function failTeachingWorkHost<RefT>(
  failWork: (ref: RefT, onFail: (tx: DbTransaction, tick: Tick) => Promise<void>) => Promise<boolean>,
  completeTurnStream: (tx: ReadTransaction, turnId: string) => Promise<void>,
  ref: RefT,
  job: { slotType: string; slotKey: string },
  error: { status: 'failed' | 'unknown'; message: string },
) {
  await failWork(ref, async (tx, tick) => {
    await markSlotFailed(tx, job.slotType, job.slotKey, error, tick);
    await completeTurnStream(tx, job.slotKey);
  });
}

/** Load only the recorded turn for this learner's completed submission. */
export async function readSubmittedTurnReplay(store: Db, learner: LearnerId, command: CommandId) {
  const { rows: [row] } = await store.query<{ data: unknown }>(
    `SELECT r.data FROM fact_revs r
      JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
      JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
      WHERE r.learner_id=$1 AND r.command_id=$2 AND r.rev=1 AND r.kind='value'
        AND c.type='activity.submitTurn' AND c.state='done' AND f.type='activity.studyTurn'`,
    [learner, command],
  );
  return row;
}
