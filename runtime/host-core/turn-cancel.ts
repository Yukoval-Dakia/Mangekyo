import { storeSettledValue } from '../../kernel/src/derivations/settled-value.ts';
import {
  derivationId, parseManifest, stableId, turnOnlyPurpose,
  type Db, type Json, type LearnerId,
} from '../../kernel/src/host-api.ts';
import { finishWork } from '../../kernel/src/work/index.ts';
import { completeTurnStreamState } from './stream-kit.ts';

const activeTurnControllers = new Map<string, AbortController>();
const cancelledTurnIds = new Set<string>();

export function registerActiveTurn(turnId: string): AbortController {
  const controller = new AbortController();
  if (cancelledTurnIds.has(turnId)) {
    controller.abort(new Error('user_cancelled'));
    return controller;
  }
  activeTurnControllers.set(turnId, controller);
  return controller;
}

export function releaseActiveTurn(turnId: string, controller: AbortController): void {
  if (activeTurnControllers.get(turnId) === controller) activeTurnControllers.delete(turnId);
}

export function cancelActiveTurn(turnId: string): boolean {
  cancelledTurnIds.add(turnId);
  if (cancelledTurnIds.size > 256) {
    const oldest = cancelledTurnIds.values().next().value;
    if (oldest) cancelledTurnIds.delete(oldest);
  }
  const controller = activeTurnControllers.get(turnId);
  if (!controller) return false;
  controller.abort(new Error('user_cancelled'));
  return true;
}

export function isTurnCancelled(turnId: string): boolean {
  return cancelledTurnIds.has(turnId);
}

/**
 * Explicitly cancels a pending turn work row in PG18 while preserving partial streamed text.
 * Returns true ONLY when an active ready work row was actually settled by this cancel call.
 */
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
  cancelActiveTurn(turnId);
  const { rows: [workRow] } = await db.query<{ workId: string; generation: string; deriver: string }>(
    `SELECT id AS "workId", generation::text AS generation, deriver
       FROM work WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3 AND state='ready'
       ORDER BY generation DESC LIMIT 1`,
    [learner, slotType, turnId],
  );
  if (!workRow) return false;
  return finishWork(
    db,
    { learner, workId: workRow.workId, generation: workRow.generation },
    async (tx, tick) => {
      const { rows: [streamRow] } = await tx.query<{ message: string | null; manifest: unknown }>(
        `SELECT message, manifest FROM studio_turn_stream WHERE learner_id=$1 AND turn_id=$2`,
        [tx.learner, turnId],
      );
      const partial = typeof streamRow?.message === 'string' ? streamRow.message.trim() : '';
      const message = partial ? `${partial}\n\n*（已停止生成）*` : '已停止生成。你可以修改问题或继续追问。';
      const manifest = streamRow?.manifest
        ? parseManifest(streamRow.manifest)
        : parseManifest({
            version: 1,
            learner,
            purpose: turnOnly ? turnOnlyPurpose(turnId) : purpose,
            gatherTick: tick,
            inputs: [],
          });
      await storeSettledValue(
        tx,
        tick,
        {
          slotType,
          key: turnId,
          id: derivationId(stableId('feedback-cancelled', learner, workRow.workId, workRow.generation)),
          deriver: workRow.deriver,
          scope: {},
          value: {
            action: 'companion_reply',
            rationale: '已按你的要求停止生成。',
            message,
            reads: [],
            evidenceIds: [],
            model,
          } as Json,
          manifest,
          kind: 'carry',
        },
        { async onSlotChanged() {} },
      );
      await completeTurnStreamState(tx, turnId);
    },
  );
}
