import type { CrossModuleWrites } from '../../../kernel/src/commands/contracts.ts';
import {
  commandId, createCommandReadContext, factId, isFactUnavailable, LifecycleError,
  type CommandHooks, type Db, type DbTransaction, type FactId, type FactSnapshot, type LearnerHost, type ReadTransaction, type Tick,
} from '../../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned, deletionState, eraseOriginal } from '../../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { cancelWork, finishWork, readReadyWork, requestCatalogedWork, type WorkRef } from '../../../kernel/src/work/index.ts';
import { isExpectedCloudCompletion, parseIntakeErasureRequest, planIntakeErasureTarget } from '../../../modules/capture/intake-operations.ts';
import { intakeDocument, intakeFactType, intakePurpose, materialType, type IntakeExtraction, type IntakeRequestedExtraction } from '../../../modules/capture/views/intake-document.ts';
import { RequestError } from '../../../modules/capture/views/request.ts';
import { captureSourceType } from '../../../modules/capture/source.ts';
import { planIntakeBankErasure } from '../../../modules/content/views/intake-answer-reference.ts';
import { memorizeErasurePlan } from '../../../modules/learner/memorize-erasure.ts';
import { intakeIdFor, stableId, studioHost, studioLearner } from './identity.ts';
import { teachingErasure } from './teaching-erasure.ts';
import { purgeTtsCache } from '../knowledge/tts-route.ts';

export const intakeCaptureId = (requestId: string) => commandId(stableId('intake-capture', requestId));
export { intakeIdFor };
type IntakeWorkPair = { readonly document: FactSnapshot; readonly material: FactSnapshot };
export class StoppedIntakeWork extends Error {}

const plainFactErasureTypes = new Set([
  'activity.studyTurn', 'content.textbookPage', 'activity.workbookPaper', 'activity.workbookAttempt', 'activity.organizerNote',
]);
const allowsLearning = (p: readonly string[]) => p.includes('teaching') || p.includes('all');

export const enqueueIntakeWork = (tx: DbTransaction, tick: Tick, slotType: string, deriver: string, intakeId: string) =>
  requestCatalogedWork(tx, tick, { slotType, slotKey: intakeId, deriver }, '{}', { reuseSlot: true, pendingState: 'routed_pending' });

export async function readPendingIntakeWork(
  tx: ReadTransaction, ref: WorkRef, slotType: string, deriver: string, requested: IntakeRequestedExtraction, acceptMedia?: (mediaType: string) => boolean,
) {
  const work = await readReadyWork(tx, ref);
  if (!work || work.slotType !== slotType || work.deriver !== deriver) return null;
  const read = createCommandReadContext(tx, intakePurpose);
  const document = await read.fact(factId(work.slotKey), { mode: 'following' });
  if (document.type !== intakeFactType || !allowsLearning(document.purpose)) return null;
  const value = intakeDocument(document.value);
  if (intakeIdFor(value.materialId) !== document.ref.id || value.requestedExtraction !== requested ||
      value.extraction.status !== 'pending' || (acceptMedia && !acceptMedia(value.original.mediaType))) return null;
  const material = await read.fact(value.materialId, { mode: 'following' });
  return material.type === materialType && allowsLearning(material.purpose) ? { document, material, value } : null;
}

export const sameIntakeWorkSnapshot = (now: IntakeWorkPair | null, frozen: IntakeWorkPair, checkEpoch = false): boolean => Boolean(
  now && now.document.ref.id === frozen.document.ref.id && now.material.ref.id === frozen.material.ref.id &&
  now.document.ref.rev === frozen.document.ref.rev && now.material.ref.rev === frozen.material.ref.rev &&
  (!checkEpoch || (now.document.accessEpoch === frozen.document.accessEpoch && now.material.accessEpoch === frozen.material.accessEpoch)),
);

export async function runPendingIntakeWork<T>(
  db: Db, ref: WorkRef, load: (tx: ReadTransaction) => Promise<T | null>,
  isStopped: (error: unknown) => boolean, run: (ctx: { frozen: T; host: LearnerHost; finish: () => Promise<unknown> }) => Promise<void>,
) {
  if (ref.learner !== studioLearner) throw new Error('Invalid intake learner');
  const host = studioHost(db);
  try {
    const frozen = await host.snapshot(load);
    if (!frozen) {
      await finishWork(db, ref);
      return;
    }
    await run({ frozen, host, finish: () => finishWork(db, ref) });
  } catch (error) {
    if (error instanceof StoppedIntakeWork || isFactUnavailable(error) || isStopped(error)) await cancelWork(db, ref);
    else throw error;
  }
}

export async function completeIntakeWorkCommand(
  db: Db, runtime: { modules: LoadedModule[]; crossModuleWrites: CrossModuleWrites }, hooks: CommandHooks,
  ref: WorkRef, { document, material }: IntakeWorkPair, extraction: IntakeExtraction,
  opts: { slotType: string; commandType: string; stableTag: string; authorize?: (tx: DbTransaction) => Promise<void>; afterChanged?: (tx: DbTransaction, tick: Tick) => Promise<void> },
) {
  const host = studioHost(db);
  const commit = (bound?: DbTransaction) => host.boundHandler(runtime.modules, {
    ...hooks,
    async onFactsChanged(tx, tick, changes) {
      if (!isExpectedCloudCompletion(await readReadyWork(tx, ref), opts.slotType, document.ref, material.ref, changes)) throw new RequestError(409, '交入工作已更改。');
      await hooks.onFactsChanged(tx, tick, changes);
      await opts.afterChanged?.(tx, tick);
    },
  }, bound, { crossModuleWrites: runtime.crossModuleWrites })({
    purpose: intakePurpose, type: opts.commandType, id: commandId(stableId(opts.stableTag, ref.workId, ref.generation)),
    input: { intakeId: document.ref.id, expectedRev: document.ref.rev, expectedMaterialRev: material.ref.rev, extraction },
  });
  if (opts.authorize) {
    await host.lockedTx(async tx => {
      await opts.authorize!(tx);
      await commit(tx);
    });
  } else await commit();
}

export async function listErasureRequests(db: Db) {
  const { rows } = await db.snapshot({ learner: studioLearner }, tx => tx.query<{
    requestId: string; rootId: string; expectedRev: number; generation: string; objectRemoved: boolean;
  }>(`SELECT request_id AS "requestId", root_id AS "rootId", expected_rev AS "expectedRev", generation::text AS generation, object_removed AS "objectRemoved" FROM erasure_requests WHERE learner_id=$1 ORDER BY generation DESC LIMIT 100`, [studioLearner]));
  return { items: rows.map(r => ({ ...r, objectRemoved: Boolean(r.objectRemoved), status: (r.objectRemoved ? 'completed' : 'removing_object') as 'completed' | 'removing_object' })) };
}

export function openIntakeLifecycle(db: Db, removeObject: (id: FactId) => Promise<void>) {
  const host = studioHost(db);
  return {
    state: () => host.snapshot(deletionState),
    checkCapture: async (tx: ReadTransaction, id: FactId, watermark: string) => {
      await assertUnburned(tx, 'fact', [id]);
      await assertDeletionWatermark(tx, watermark);
    },
    erase: (id: string, input: Record<string, unknown>) => {
      const { root, rev, requestKey } = parseIntakeErasureRequest(id, input);
      return eraseOriginal(db, host.scope, { actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-intake', requestKey)), root, expectedRev: rev }, async tx => {
        const read = host.read(tx, intakePurpose);
        const material = await read.fact(root, { mode: 'following' });
        const doc = material.type === captureSourceType ? undefined : await read.fact(intakeIdFor(root), { mode: 'following' }).catch(() => undefined);
        if (plainFactErasureTypes.has(material.type) || (material.type === materialType && !doc)) {
          if (material.ref.rev !== rev) throw new LifecycleError(409, '记录已更新，请刷新后重试擦除。');
          return { ids: [root], commandTypes: [] };
        }
        const sourcePlan = planIntakeErasureTarget(root, rev, { type: material.type, rev: material.ref.rev, value: material.value },
          doc && { id: doc.ref.id, type: doc.type, rev: doc.ref.rev, value: doc.value });
        if (sourcePlan.kind === 'conflict') throw new LifecycleError(409, sourcePlan.message);
        const [bankPlan, memorizePlan] = await Promise.all([planIntakeBankErasure(tx, root, sourcePlan), memorizeErasurePlan(tx, root)]);
        return { ids: [...bankPlan.ids, ...memorizePlan.ids], commandTypes: [...bankPlan.commandTypes, ...memorizePlan.commandTypes] };
      }, async () => {
        await removeObject(root);
        await purgeTtsCache();
      }, teachingErasure);
    },
  };
}
