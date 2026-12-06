import {
  blockWorkForSlot,
  derivationId,
  factId,
  markSlotFailed,
  parseManifest,
  readFactCommandBirth,
  readRecordedCommand,
  recordCompletedEffect,
  stableId,
  storeSettledValue,
  turnOnlyPurpose,
  type CommandId,
  type Db,
  type DbTransaction,
  type Json,
  type LearnerId,
  type ReadTransaction,
  type Tick,
} from '../../../kernel/src/host-api.ts';
import { finishWork } from '../../../kernel/src/work/index.ts';
import { completeTurnStreamState } from './stream-kit.ts';

const activeTurnControllers = new Map<string, AbortController>();
const cancelledTurnIds = new Set<string>();

export function registerActiveTurn(turnId: string): AbortController {
  const controller = new AbortController();
  if (cancelledTurnIds.has(turnId)) controller.abort(new Error('user_cancelled'));
  else activeTurnControllers.set(turnId, controller);
  return controller;
}

export function releaseActiveTurn(turnId: string, controller: AbortController): void {
  if (activeTurnControllers.get(turnId) === controller) activeTurnControllers.delete(turnId);
}

export const isTurnCancelled = (turnId: string): boolean => cancelledTurnIds.has(turnId);

export async function cancelPendingTurnWork(params: {
  readonly db: Db;
  readonly learner: LearnerId;
  readonly slotType: string;
  readonly purpose: string;
  readonly turnId: string;
  readonly model: string;
  readonly turnOnly?: boolean | undefined;
}): Promise<boolean> {
  const { db, learner, slotType, purpose, turnId, model, turnOnly } = params;
  cancelledTurnIds.add(turnId);
  if (cancelledTurnIds.size > 256) cancelledTurnIds.delete(cancelledTurnIds.values().next().value!);
  activeTurnControllers.get(turnId)?.abort(new Error('user_cancelled'));
  const {
    rows: [workRow],
  } = await db.query<{ workId: string; generation: string; deriver: string }>(
    `SELECT id AS "workId", generation::text AS generation, deriver FROM work
     WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3 AND state='ready' ORDER BY generation DESC LIMIT 1`,
    [learner, slotType, turnId],
  );
  if (!workRow) return false;
  return finishWork(db, { learner, workId: workRow.workId, generation: workRow.generation }, async (tx, tick) => {
    const {
      rows: [streamRow],
    } = await tx.query<{ message: string | null; manifest: unknown }>(
      `SELECT message, manifest FROM studio_turn_stream WHERE learner_id=$1 AND turn_id=$2`,
      [tx.learner, turnId],
    );
    const partial = typeof streamRow?.message === 'string' ? streamRow.message.trim() : '';
    const message = partial ? `${partial}\n\n*（已停止生成）*` : '已停止生成。你可以修改问题或继续追问。';
    const manifest = parseManifest(
      streamRow?.manifest ?? {
        version: 1,
        learner,
        purpose: turnOnly ? turnOnlyPurpose(turnId) : purpose,
        gatherTick: tick,
        inputs: [],
      },
    );
    await storeSettledValue(
      tx,
      tick,
      {
        slotType,
        key: turnId,
        id: derivationId(stableId('feedback-cancelled', learner, workRow.workId, workRow.generation)),
        deriver: workRow.deriver,
        scope: {},
        manifest,
        kind: 'carry',
        value: { action: 'companion_reply', rationale: '已按你的要求停止生成。', message, reads: [], evidenceIds: [], model } as Json,
      },
      { async onSlotChanged() {} },
    );
    await completeTurnStreamState(tx, turnId);
  });
}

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
    await tx.withLearnerWrite(tick => blockWorkForSlot(tx, tick, slotType, ids, { status: 'failed', message: confirmMessage }));
  });
}

export function bindStudioSessionEffectWriter(tx: DbTransaction, ownerId: string) {
  const asJson = (value: unknown): Json => JSON.parse(JSON.stringify(value, (_key, entry) => entry ?? null));
  return (stepKey: string, label: string, input: unknown, result: unknown) =>
    tx.withLearnerWrite(tick =>
      recordCompletedEffect(tx, tick, {
        ownerKind: 'session',
        ownerId,
        stepKey,
        label,
        input: asJson(input),
        result: asJson(result),
      }),
    );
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

export async function readSubmittedTurnReplay(store: Db, learner: LearnerId, command: CommandId) {
  return store.snapshot({ learner }, async tx => {
    const cmd = await readRecordedCommand(tx, command);
    if (cmd?.type !== 'activity.submitTurn' || cmd.state !== 'done') return undefined;
    const wrote = (cmd.receipt as { wrote?: readonly { id?: string }[] } | null)?.wrote;
    for (const ref of wrote ?? []) {
      if (typeof ref?.id !== 'string') continue;
      const birth = await readFactCommandBirth(tx, factId(ref.id), {
        rev: 1,
        factType: 'activity.studyTurn',
        commandId: command,
        commandTypes: ['activity.submitTurn'],
      });
      if (birth) return { data: birth.data };
    }
    return undefined;
  });
}
