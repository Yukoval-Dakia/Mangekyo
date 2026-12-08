import { join } from 'node:path';
import { openOwnedOriginalFiles, resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { learningPythonReadLabel } from '../../../executors/teaching/question-read-receipts.ts';
import type { CrossModuleWrites } from '../../../kernel/src/commands/contracts.ts';
import {
  commandId, createCommandReadContext, deleteSessionEffects, factId, hasTurnStreamTable, isFactUnavailable, learnerId,
  LifecycleError, listErasureRequestsRows, listFactsStatus, readFactRevHistory, readFactsWithRevs, readTurnStreamEvents,
  type CommandHooks, type Db, type DbTransaction, type FactId, type FactSnapshot, type LearnerHost, type ReadTransaction, type Tick,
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
import { calcArtifactFactType } from '../../../modules/content/views/calc-artifact-binding.ts';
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

const recObj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const hasBasisHit = (list: unknown, targets: ReadonlySet<string>) =>
  Array.isArray(list) && list.some(w => targets.has(str(recObj(w)?.id) ?? ''));

export const teachingErasure: SessionErasure = {
  slotType,
  readLabels: [
    'local:open_learning', 'local:read_workspace', 'local:search_workspace', 'local:read_learner_radar',
    'local:python_attempts', learningPythonReadLabel, 'local:learning-memory', 'local:first-turn-jit',
  ],
  async open(tx, learner, roots) {
    const rootSet = new Set(roots);
    const [allTurns, streamRows] = await Promise.all([
      rootSet.size
        ? readFactsWithRevs(tx, { learnerId: learner, types: ['activity.studyTurn'], includeRetracted: true, includeTombstoned: true })
        : Promise.resolve([]),
      readTurnStreamEvents(tx, { learnerId: learner, ifTableMissing: 'empty' }),
    ]);
    const sessionIds = [...new Set(allTurns.map(t => str(recObj(t.data)?.sessionId)).filter((s): s is string => Boolean(s)))];
    const originRevs = sessionIds.length ? await readFactRevHistory(tx, { learnerId: learner, factIds: sessionIds, rev: 1 }) : [];
    const matched = new Set(
      originRevs.filter(o => rootSet.has(str(recObj(recObj(o.data)?.attachment)?.id) ?? '')).map(o => o.factId as string),
    );
    const turns = allTurns.filter(t => matched.has(str(recObj(t.data)?.sessionId) ?? '')).map(t => t.id as string);
    return { turns, drafts: streamRows.map(r => ({ turn: r.turnId, manifest: r.manifest })) };
  },
  async clearDrafts(tx, learner, turns) {
    if (await hasTurnStreamTable(tx)) {
      for (const turn of turns) await completeTurnStreamState({ ...tx, learner: learnerId(learner) }, turn);
    }
  },
  async dependents(tx, learner, _roots, erased, owners) {
    await deleteSessionEffects(tx, { learner, label: 'bus-passage-annotation', sourceIds: erased });
    const ownerAndErasedSet = new Set([...erased, ...owners]);
    const erasedSet = new Set(erased);
    const currentTypes = [...new Set(['activity.studyTurn', calcArtifactFactType, 'content.calcArtifact'])];
    const [currentRows, rev1Rows] = await Promise.all([
      readFactsWithRevs(tx, { learnerId: learner, types: currentTypes, includeRetracted: true, includeTombstoned: true }),
      readFactRevHistory(tx, {
        learnerId: learner, types: ['content.mountedArtifact', 'activity.shadowObservation', 'activity.passageAnnotation'], rev: 1,
      }),
    ]);
    const affectedTurns = new Set<string>(ownerAndErasedSet);
    for (const row of currentRows) {
      if (row.type !== 'activity.studyTurn') continue;
      const d = recObj(row.data);
      if (erasedSet.has(str(recObj(d?.attachment)?.id) ?? '') || ownerAndErasedSet.has(str(d?.sessionId) ?? '')) affectedTurns.add(row.id);
    }
    const mounts = new Set<string>();
    const mountCalcArtifacts = new Set<string>();
    const addMount = (id: string, d: Record<string, unknown> | null) => {
      if (mounts.has(id)) return false;
      mounts.add(id);
      if (Array.isArray(d?.calcBindings)) {
        for (const cb of d.calcBindings) if (typeof recObj(cb)?.artifactId === 'string') mountCalcArtifacts.add(recObj(cb)!.artifactId as string);
      }
      return true;
    };
    for (const r of rev1Rows) {
      if (r.factType !== 'content.mountedArtifact') continue;
      const d = recObj(r.data);
      const inputs = recObj(d?.manifest)?.inputs;
      const hitInput = Array.isArray(inputs) && inputs.some(i => recObj(i)?.kind === 'fact' && erasedSet.has(str(recObj(i)?.id) ?? ''));
      if (affectedTurns.has(str(d?.turnId) ?? '') || hitInput) addMount(r.factId, d);
    }
    for (let grew = true; grew; ) {
      grew = false;
      for (const r of rev1Rows) {
        if (r.factType !== 'activity.shadowObservation') continue;
        const d = recObj(r.data);
        if (mounts.has(str(d?.mountId) ?? '') && addMount(r.factId, d)) grew = true;
      }
    }
    const result = new Set<string>(mounts);
    for (const id of affectedTurns) if (!ownerAndErasedSet.has(id)) result.add(id);
    for (const r of rev1Rows) {
      if (r.factType !== 'activity.passageAnnotation') continue;
      const d = recObj(r.data);
      if (erasedSet.has(str(d?.sourceId) ?? '') || hasBasisHit(d?.basis, erasedSet)) result.add(r.factId);
    }
    for (const row of currentRows) {
      if (row.type !== calcArtifactFactType && row.type !== 'content.calcArtifact') continue;
      const d = recObj(row.data);
      const hitSrcIds = Array.isArray(d?.sourceIds) && d.sourceIds.some(s => typeof s === 'string' && erasedSet.has(s));
      if (
        affectedTurns.has(str(d?.turnId) ?? '') || erasedSet.has(str(d?.sourceId) ?? '') ||
        hitSrcIds || hasBasisHit(d?.basis, erasedSet) || mountCalcArtifacts.has(row.id)
      ) result.add(row.id);
    }
    return [...result];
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
  const rows = await db.snapshot({ learner: studioLearner }, tx => listErasureRequestsRows(tx, { limit: 100 }));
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
    erase: async (id: string, input: Record<string, unknown>) => {
      const { root, rev, requestKey } = parseIntakeErasureRequest(id, input);
      const receipt = await eraseOriginal(
        db, host.scope,
        { actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-intake', requestKey)), root, expectedRev: rev },
        async tx => {
          const read = host.read(tx, intakePurpose);
          const material = await read.fact(root, { mode: 'following' });
          const doc = material.type === captureSourceType
            ? undefined : await read.fact(intakeIdFor(root), { mode: 'following' }).catch(() => undefined);
          if (plainFactErasureTypes.has(material.type) || (material.type === materialType && !doc)) {
            if (material.ref.rev !== rev) throw new LifecycleError(409, '记录已更新，请刷新后重试擦除。');
            return { ids: [root], commandTypes: [], hasObject: false };
          }
          const sourcePlan = planIntakeErasureTarget(
            root, rev, { type: material.type, rev: material.ref.rev, value: material.value },
            doc && { id: doc.ref.id, type: doc.type, rev: doc.ref.rev, value: doc.value },
          );
          if (sourcePlan.kind === 'conflict') throw new LifecycleError(409, sourcePlan.message);
          const [bankPlan, memorizePlan] = await Promise.all([planIntakeBankErasure(tx, root, sourcePlan), memorizeErasurePlan(tx, root)]);
          return { ids: [...bankPlan.ids, ...memorizePlan.ids], commandTypes: [...bankPlan.commandTypes, ...memorizePlan.commandTypes] };
        },
        () => removeObject(root).catch(err => { if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err; }),
        teachingErasure,
      );
      await purgeTtsCache();
      return receipt;
    },
  };
}
