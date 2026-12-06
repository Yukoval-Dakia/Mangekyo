import { join } from 'node:path';
import { openOwnedOriginalFiles, resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { learningPythonReadLabel } from '../../../executors/teaching/question-read-receipts.ts';
import type { CrossModuleWrites } from '../../../kernel/src/commands/contracts.ts';
import type { DbQuery } from '../../../kernel/src/db/types.ts';
import {
  commandId,
  createCommandReadContext,
  deleteSessionEffects,
  factId,
  isFactUnavailable,
  learnerId,
  LifecycleError,
  listFactsStatus,
  type CommandHooks,
  type Db,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type LearnerHost,
  type ReadTransaction,
  type Tick,
} from '../../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned, deletionState, eraseOriginal } from '../../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { workerStorage } from '../../../kernel/src/schema.ts';
import { cancelWork, finishWork, readReadyWork, requestCatalogedWork, type WorkRef } from '../../../kernel/src/work/index.ts';
import type { SessionErasure } from '../../../kernel/src/work/session-erasure.ts';
import {
  isExpectedCloudCompletion,
  parseIntakeErasureRequest,
  planIntakeErasureTarget,
} from '../../../modules/capture/intake-operations.ts';
import {
  intakeDocument,
  intakeFactType,
  intakeFileLimit,
  intakeOriginal,
  intakePurpose,
  materialType,
  type IntakeExtraction,
  type IntakeRequestedExtraction,
} from '../../../modules/capture/views/intake-document.ts';
import { RequestError } from '../../../modules/capture/views/request.ts';
import { captureSourceType } from '../../../modules/capture/source.ts';
import { calcArtifactFactType } from '../../../modules/content/calc-artifact-binding.ts';
import { planIntakeBankErasure } from '../../../modules/content/views/intake-answer-reference.ts';
import { memorizeErasurePlan } from '../../../modules/learner/memorize-erasure.ts';
import { intakeIdFor, slotType, stableId, studioHost, studioLearner } from './identity.ts';
import { completeTurnStreamState } from './stream-kit.ts';
import { purgeTtsCache } from '../knowledge/tts-route.ts';

export { digest } from '@mangekyo/executor-document-extraction/original';

export function openIntakeObjects(
  db: Db,
  options?: { maximumPages?: number; decode?: (value: unknown) => { name: string; mediaType: string; size: number; sha256: string } },
) {
  const root = resolveIntakeDataDir();
  const host = studioHost(db);
  return openOwnedOriginalFiles(root, {
    ephemeral: true,
    decode: options?.decode ?? intakeOriginal,
    maximumSize: intakeFileLimit,
    ...(options?.maximumPages === undefined ? {} : { maximumPages: options.maximumPages }),
    unavailable: () => new RequestError(404, '原件暂不可读取。'),
    conflict: () => new RequestError(409, '原件的存储归属或内容不匹配。'),
    unavailableOwner: error => error instanceof RequestError,
    locations: async materialId => {
      const id = factId(materialId);
      const store = factId(await workerStorage(db));
      return { owner: `${store}:${id}`, scoped: join(root, `${store}.${id}`), legacy: join(root, id) };
    },
    whenUncommitted: (id, undo) =>
      host.lockedTx(async tx => {
        if ((await listFactsStatus(tx, [id])).length) return;
        if (
          !(await assertUnburned(tx, 'fact', [id]).then(
            () => false,
            e => (e instanceof LifecycleError ? true : Promise.reject(e)),
          ))
        )
          await undo();
      }),
  });
}

const hasStreamTable = async (tx: DbQuery) =>
  Boolean((await tx.query<{ present: boolean }>("SELECT to_regclass('studio_turn_stream') IS NOT NULL AS present")).rows[0]?.present);

export const teachingErasure: SessionErasure = {
  slotType,
  readLabels: [
    'local:open_learning',
    'local:read_workspace',
    'local:search_workspace',
    'local:read_learner_radar',
    'local:python_attempts',
    learningPythonReadLabel,
    'local:learning-memory',
    'local:first-turn-jit',
  ],
  async open(tx, learner, roots) {
    const { rows } = await tx.query<{ id: string }>(
      `
      SELECT DISTINCT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      JOIN fact_revs origin ON (origin.learner_id,origin.fact_id,origin.rev)=(r.learner_id,r.data->>'sessionId',1)
      WHERE f.learner_id=$1 AND f.type='activity.studyTurn' AND origin.data#>>'{attachment,id}'=ANY($2::text[])`,
      [learner, roots],
    );
    const drafts = (await hasStreamTable(tx))
      ? (
          await tx.query<{ turn: string; manifest: unknown }>(
            'SELECT turn_id AS turn,manifest FROM studio_turn_stream WHERE learner_id=$1',
            [learner],
          )
        ).rows
      : [];
    return { turns: rows.map(row => row.id), drafts };
  },
  async clearDrafts(tx, learner, turns) {
    if (await hasStreamTable(tx)) {
      for (const turn of turns) await completeTurnStreamState({ ...tx, learner: learnerId(learner) }, turn);
    }
  },
  async dependents(tx, learner, _roots, erased, owners) {
    await deleteSessionEffects(tx, { learner, label: 'bus-passage-annotation', sourceIds: erased });
    const ownerAndErased = [...new Set([...erased, ...owners])];
    const { rows } = await tx.query<{ id: string }>(
      `WITH RECURSIVE
      affected_turns(id) AS (
        SELECT unnest($2::text[])
        UNION
        SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type='activity.studyTurn'
          AND (r.data#>>'{attachment,id}'=ANY($3::text[]) OR r.data->>'sessionId'=ANY($2::text[]))
      ),
      mounts(id) AS (
        SELECT r.fact_id FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
        WHERE r.learner_id=$1 AND r.rev=1 AND f.type='content.mountedArtifact'
          AND (r.data->>'turnId' IN (SELECT id FROM affected_turns) OR EXISTS (
            SELECT FROM jsonb_array_elements(COALESCE(r.data#>'{manifest,inputs}','[]'::jsonb)) i
            WHERE i->>'kind'='fact' AND i->>'id'=ANY($3::text[])
          ))
        UNION
        SELECT r.fact_id FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
        JOIN mounts m ON r.data->>'mountId'=m.id
        WHERE r.learner_id=$1 AND f.type='activity.shadowObservation' AND r.rev=1
      )
      SELECT id FROM mounts
      UNION SELECT id FROM affected_turns WHERE id <> ALL($2::text[])
      UNION SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,1)
        WHERE f.learner_id=$1 AND f.type='activity.passageAnnotation'
          AND (r.data->>'sourceId'=ANY($3::text[]) OR EXISTS (SELECT 1 FROM jsonb_array_elements(r.data->'basis') w WHERE w->>'id'=ANY($3::text[])))
      UNION SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type IN ($4, 'content.calcArtifact') AND (
          r.data->>'turnId' IN (SELECT id FROM affected_turns) OR r.data->>'sourceId'=ANY($3::text[])
          OR (jsonb_typeof(r.data->'sourceIds')='array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(r.data->'sourceIds') s(id) WHERE s.id=ANY($3::text[])))
          OR (jsonb_typeof(r.data->'basis')='array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.data->'basis') w WHERE w->>'id'=ANY($3::text[])))
          OR EXISTS (SELECT 1 FROM mounts m JOIN fact_revs mr ON (mr.learner_id,mr.fact_id,mr.rev)=($1,m.id,1)
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(mr.data->'calcBindings','[]'::jsonb)) cb WHERE cb->>'artifactId'=f.id)
        )`,
      [learner, ownerAndErased, erased, calcArtifactFactType],
    );
    return rows.map(row => row.id);
  },
};

export const intakeCaptureId = (requestId: string) => commandId(stableId('intake-capture', requestId));
export { intakeIdFor };
type IntakeWorkPair = { readonly document: FactSnapshot; readonly material: FactSnapshot };
export class StoppedIntakeWork extends Error {}

const plainFactErasureTypes = new Set([
  'activity.studyTurn',
  'content.textbookPage',
  'activity.workbookPaper',
  'activity.workbookAttempt',
  'activity.organizerNote',
]);
const allowsLearning = (p: readonly string[]) => p.includes('teaching') || p.includes('all');

export const enqueueIntakeWork = (tx: DbTransaction, tick: Tick, slotType: string, deriver: string, intakeId: string) =>
  requestCatalogedWork(tx, tick, { slotType, slotKey: intakeId, deriver }, '{}', { reuseSlot: true, pendingState: 'routed_pending' });

export async function readPendingIntakeWork(
  tx: ReadTransaction,
  ref: WorkRef,
  slotType: string,
  deriver: string,
  requested: IntakeRequestedExtraction,
  acceptMedia?: (mediaType: string) => boolean,
) {
  const work = await readReadyWork(tx, ref);
  if (!work || work.slotType !== slotType || work.deriver !== deriver) return null;
  const read = createCommandReadContext(tx, intakePurpose);
  const document = await read.fact(factId(work.slotKey), { mode: 'following' });
  if (document.type !== intakeFactType || !allowsLearning(document.purpose)) return null;
  const value = intakeDocument(document.value);
  if (
    intakeIdFor(value.materialId) !== document.ref.id ||
    value.requestedExtraction !== requested ||
    value.extraction.status !== 'pending' ||
    (acceptMedia && !acceptMedia(value.original.mediaType))
  )
    return null;
  const material = await read.fact(value.materialId, { mode: 'following' });
  return material.type === materialType && allowsLearning(material.purpose) ? { document, material, value } : null;
}

export const sameIntakeWorkSnapshot = (now: IntakeWorkPair | null, frozen: IntakeWorkPair, checkEpoch = false): boolean =>
  Boolean(
    now &&
      now.document.ref.id === frozen.document.ref.id &&
      now.material.ref.id === frozen.material.ref.id &&
      now.document.ref.rev === frozen.document.ref.rev &&
      now.material.ref.rev === frozen.material.ref.rev &&
      (!checkEpoch ||
        (now.document.accessEpoch === frozen.document.accessEpoch && now.material.accessEpoch === frozen.material.accessEpoch)),
  );

export async function runPendingIntakeWork<T>(
  db: Db,
  ref: WorkRef,
  load: (tx: ReadTransaction) => Promise<T | null>,
  isStopped: (error: unknown) => boolean,
  run: (ctx: { frozen: T; host: LearnerHost; finish: () => Promise<unknown> }) => Promise<void>,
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
  db: Db,
  runtime: { modules: LoadedModule[]; crossModuleWrites: CrossModuleWrites },
  hooks: CommandHooks,
  ref: WorkRef,
  { document, material }: IntakeWorkPair,
  extraction: IntakeExtraction,
  opts: {
    slotType: string;
    commandType: string;
    stableTag: string;
    authorize?: (tx: DbTransaction) => Promise<void>;
    afterChanged?: (tx: DbTransaction, tick: Tick) => Promise<void>;
  },
) {
  const host = studioHost(db);
  const commit = (bound?: DbTransaction) =>
    host.boundHandler(
      runtime.modules,
      {
        ...hooks,
        async onFactsChanged(tx, tick, changes) {
          if (!isExpectedCloudCompletion(await readReadyWork(tx, ref), opts.slotType, document.ref, material.ref, changes))
            throw new RequestError(409, '交入工作已更改。');
          await hooks.onFactsChanged(tx, tick, changes);
          await opts.afterChanged?.(tx, tick);
        },
      },
      bound,
      { crossModuleWrites: runtime.crossModuleWrites },
    )({
      purpose: intakePurpose,
      type: opts.commandType,
      id: commandId(stableId(opts.stableTag, ref.workId, ref.generation)),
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
  const { rows } = await db.snapshot({ learner: studioLearner }, tx =>
    tx.query<{
      requestId: string;
      rootId: string;
      expectedRev: number;
      generation: string;
      objectRemoved: boolean;
    }>(
      `SELECT request_id AS "requestId", root_id AS "rootId", expected_rev AS "expectedRev", generation::text AS generation, object_removed AS "objectRemoved" FROM erasure_requests WHERE learner_id=$1 ORDER BY generation DESC LIMIT 100`,
      [studioLearner],
    ),
  );
  return {
    items: rows.map(r => ({
      ...r,
      objectRemoved: Boolean(r.objectRemoved),
      status: (r.objectRemoved ? 'completed' : 'removing_object') as 'completed' | 'removing_object',
    })),
  };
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
      return eraseOriginal(
        db,
        host.scope,
        { actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-intake', requestKey)), root, expectedRev: rev },
        async tx => {
          const read = host.read(tx, intakePurpose);
          const material = await read.fact(root, { mode: 'following' });
          const doc =
            material.type === captureSourceType
              ? undefined
              : await read.fact(intakeIdFor(root), { mode: 'following' }).catch(() => undefined);
          if (plainFactErasureTypes.has(material.type) || (material.type === materialType && !doc)) {
            if (material.ref.rev !== rev) throw new LifecycleError(409, '记录已更新，请刷新后重试擦除。');
            return { ids: [root], commandTypes: [] };
          }
          const sourcePlan = planIntakeErasureTarget(
            root,
            rev,
            { type: material.type, rev: material.ref.rev, value: material.value },
            doc && { id: doc.ref.id, type: doc.type, rev: doc.ref.rev, value: doc.value },
          );
          if (sourcePlan.kind === 'conflict') throw new LifecycleError(409, sourcePlan.message);
          const [bankPlan, memorizePlan] = await Promise.all([planIntakeBankErasure(tx, root, sourcePlan), memorizeErasurePlan(tx, root)]);
          return { ids: [...bankPlan.ids, ...memorizePlan.ids], commandTypes: [...bankPlan.commandTypes, ...memorizePlan.commandTypes] };
        },
        async () => {
          await removeObject(root);
          await purgeTtsCache();
        },
        teachingErasure,
      );
    },
  };
}
