import {
  blockWorkForSlot, derivationId, factId, listWorkRows, markSlotFailed, parseManifest, readFactCommandBirth,
  readFactsWithRevs, readRecordedCommand, readTurnStreamEvents, recordCompletedEffect, stableId, storeSettledValue,
  turnOnlyPurpose, type CommandId, type Db, type DbTransaction, type Json, type LearnerId, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { finishWork, upsertTurnStreamState, type Manifest } from '@mangekyo/kernel/host-api';
import { completeTurnStreamState } from './stream-kit.ts';

export type PendingTurnEndReason = 'user_cancel' | 'interaction_ended';

const activeTurnControllers = new Map<string, AbortController>();
const cancelledTurnIds = new Map<string, PendingTurnEndReason>();
const abortErrorFor = (reason: PendingTurnEndReason) =>
  new Error(reason === 'user_cancel' ? 'user_cancelled' : 'interaction_ended');

export function registerActiveTurn(turnId: string): AbortController {
  const controller = new AbortController();
  const reason = cancelledTurnIds.get(turnId);
  if (reason) controller.abort(abortErrorFor(reason));
  else activeTurnControllers.set(turnId, controller);
  return controller;
}

export function releaseActiveTurn(turnId: string, controller: AbortController): void {
  if (activeTurnControllers.get(turnId) === controller) activeTurnControllers.delete(turnId);
}

export const isTurnCancelled = (turnId: string): boolean => cancelledTurnIds.has(turnId);

export const LEGACY_CANCEL_RATIONALE = '已按你的要求停止生成。';
export const LEGACY_CANCEL_MESSAGE = '已停止生成。你可以修改问题或继续追问。';
export const LEGACY_CANCEL_SUFFIX = '\n\n*（已停止生成）*';
export const AUTO_END_RATIONALE = '本次互动已结束，未作答。';
export const AUTO_END_MESSAGE = '本次互动已结束，未作答。你可以继续提问。';
export const AUTO_END_SUFFIX = '\n\n*（本次互动已结束，未作答）*';

export async function cancelPendingTurnWork(params: {
  readonly db: Db;
  readonly learner: LearnerId;
  readonly slotType: string;
  readonly purpose: string;
  readonly turnId: string;
  readonly model: string;
  readonly turnOnly?: boolean | undefined;
  readonly reason?: PendingTurnEndReason | undefined;
}): Promise<boolean> {
  const { db, learner, slotType, purpose, turnId, model, turnOnly, reason = 'interaction_ended' } = params;
  const userCancel = reason === 'user_cancel';
  if (!cancelledTurnIds.has(turnId)) cancelledTurnIds.set(turnId, reason);
  if (cancelledTurnIds.size > 256) cancelledTurnIds.delete(cancelledTurnIds.keys().next().value!);
  activeTurnControllers.get(turnId)?.abort(abortErrorFor(cancelledTurnIds.get(turnId) ?? reason));
  const [workRow] = await listWorkRows(db, {
    learnerId: learner, slotTypes: [slotType], slotKey: turnId, states: ['ready'], order: 'generation_desc', limit: 1,
  });
  if (!workRow) return false;
  return finishWork(db, { learner, workId: workRow.id, generation: workRow.generation }, async (tx, tick) => {
    const [streamRow] = await readTurnStreamEvents(tx, { turnId });
    const partial = typeof streamRow?.message === 'string' ? streamRow.message.trim() : '';
    const message = userCancel
      ? (partial ? `${partial}${LEGACY_CANCEL_SUFFIX}` : LEGACY_CANCEL_MESSAGE)
      : (partial ? `${partial}${AUTO_END_SUFFIX}` : AUTO_END_MESSAGE);
    const rationale = userCancel ? LEGACY_CANCEL_RATIONALE : AUTO_END_RATIONALE;
    const fallbackInputs = streamRow?.manifest
      ? []
      : (await readFactsWithRevs(tx, { ids: [turnId], types: ['activity.studyTurn'] }))
        .filter(row => !row.retractedRev && !row.tombstoned)
        .map(row => ({
          kind: 'fact' as const, id: row.id, rev: row.currentRev, accessEpoch: row.accessEpoch,
          mode: 'following' as const,
        }));
    const manifest = parseManifest(
      streamRow?.manifest ?? {
        version: 1,
        learner,
        purpose: turnOnly ? turnOnlyPurpose(turnId) : purpose,
        gatherTick: tick,
        inputs: fallbackInputs,
      },
    );
    const seed = userCancel ? 'feedback-cancelled' : 'feedback-interaction-ended';
    await storeSettledValue(
      tx,
      tick,
      {
        slotType,
        key: turnId,
        id: derivationId(stableId(seed, learner, workRow.id, workRow.generation)),
        deriver: workRow.deriver,
        scope: {},
        manifest,
        kind: 'carry',
        value: {
          action: 'companion_reply', rationale, message, reads: [], evidenceIds: [], model, endReason: reason,
        } as Json,
      },
      { async onSlotChanged() {} },
    );
    await completeTurnStreamState(tx, turnId);
  });
}

const hasAccountGuardKey = (d: Record<string, unknown> | null) =>
  Boolean(d && ('attachment' in d || 'jitContextVersion' in d || 'accountRevision' in d));

export async function blockUnconfirmedTeachingWork(
  lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>,
  slotType: string,
  confirmMessage: string,
) {
  await lockedTx(async tx => {
    const ready = await listWorkRows(tx, { slotTypes: [slotType], states: ['ready'] });
    if (!ready.length) return;
    const turns = await readFactsWithRevs(tx, {
      types: ['activity.studyTurn'], ids: [...new Set(ready.map(w => w.slotKey))], includeRetracted: true, includeTombstoned: true,
    });
    const sessionIds = [
      ...new Set(turns.map(t => (t.data as { sessionId?: unknown } | null)?.sessionId).filter((s): s is string => typeof s === 'string')),
    ];
    if (!sessionIds.length) return;
    const origins = new Map(
      (await readFactsWithRevs(tx, { ids: sessionIds, includeRetracted: true, includeTombstoned: true }))
        .map(o => [o.id as string, o.data as Record<string, unknown> | null]),
    );
    const turnById = new Map(turns.map(t => [t.id as string, t.data as Record<string, unknown> | null]));
    const ids = ready
      .filter(w => {
        const d = turnById.get(w.slotKey);
        if (!d || typeof d.sessionId !== 'string' || !origins.has(d.sessionId)) return false;
        const unconfirmed = d.accountConfirmation == null || String(d.accountConfirmation) !== '1' || d.accountRevision == null;
        return unconfirmed && (hasAccountGuardKey(d) || hasAccountGuardKey(origins.get(d.sessionId) ?? null));
      })
      .map(w => w.slotKey);
    if (ids.length) await tx.withLearnerWrite(tick => blockWorkForSlot(tx, tick, slotType, ids, { status: 'failed', message: confirmMessage }));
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
  error: { status: 'failed' | 'unknown'; message: string; code?: string },
  draft?: { text: string; validate: (tx: ReadTransaction) => Promise<Manifest> },
) {
  await failWork(ref, async (tx, tick) => {
    const manifest = draft && await draft.validate(tx);
    await markSlotFailed(tx, job.slotType, job.slotKey, error, tick);
    await completeTurnStream(tx, job.slotKey);
    // Keep only the validated public stream, never an effective reply or a raw provider result.
    if (draft && manifest) await upsertTurnStreamState(tx, {
      turnId: job.slotKey, phase: 'replying', message: draft.text, manifestJson: JSON.stringify(manifest),
    });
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
