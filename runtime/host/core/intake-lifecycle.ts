import { refreshCatalog } from './catalog-recovery.ts';
import { join } from 'node:path';
import { openOwnedOriginalFiles, resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { learningPythonReadLabel } from '@mangekyo/teaching/question-read-receipts';
import type { CrossModuleWrites } from '@mangekyo/kernel/host-api';
import {
  commandId, createCommandReadContext, deleteSessionEffects, factId, hasTurnStreamTable, isFactUnavailable, learnerId,
  LifecycleError, listErasureRequestsRows, listFactsStatus, readFactRevHistory, readFactsWithRevs,
  readObjectCatalog, readTurnStreamEvents,
  type CommandHooks, type Db, type DbTransaction, type FactId, type FactSnapshot, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import type { LearnerHost } from './learner-host.ts';
import { assertDeletionWatermark, assertUnburned, deletionState, eraseOriginal } from '@mangekyo/kernel/host-api';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { workerStorage } from '@mangekyo/kernel/host-api';
import { cancelWork, finishWork, readReadyWork, requestCatalogedWork, type WorkRef } from '@mangekyo/kernel/host-api';
import type { SessionErasure } from '@mangekyo/kernel/host-api';
import {
  isExpectedCloudCompletion,
  parseIntakeErasureRequest,
  planIntakeErasureTarget,
} from '@mangekyo/module-capture/views/intake-operations';
import {
  intakeDocument,
  intakeFactType,
  intakeFileLimit,
  intakeOriginal,
  intakePurpose,
  isPendingLearningIntake,
  materialType,
  type IntakeExtraction,
  type IntakeRequestedExtraction,
} from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { calcArtifactFactType } from '@mangekyo/module-content/views/calc-artifact-binding';
import { planIntakeBankErasure } from '@mangekyo/module-content/views/intake-answer-reference';
import { readingPositionId, readingPositionType } from '@mangekyo/module-content/views/reading-position';
import { memorizeErasurePlan } from '@mangekyo/module-learner/views/memorize-erasure';
import { intakeIdFor, RequestError, slotType, stableId, studioHost, studioLearner } from './identity.ts';
import { readIntakeValue } from './intake-http.ts';
import { grantsPurpose } from './read-support.ts';
import { completeTurnStreamState } from './stream-kit.ts';
import { purgeTtsCache } from './tts-cache.ts';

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
        try {
          await assertUnburned(tx, 'fact', [id]);
        } catch (error) {
          if (error instanceof LifecycleError) return;
          throw error;
        }
        await undo();
      }),
  });
}

const recObj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
type ErasureData = ReturnType<typeof recObj>;
const linked = (value: unknown, ids: ReadonlySet<string>) => ids.has(str(value) ?? '');
const referencesSource = (d: ErasureData, erased: ReadonlySet<string>) =>
  linked(d?.sourceId, erased) || (Array.isArray(d?.basis) && d.basis.some(w => linked(recObj(w)?.id, erased)));
const referencesInput = (d: ErasureData, erased: ReadonlySet<string>) => {
  const inputs = recObj(d?.manifest)?.inputs;
  return Array.isArray(inputs) && inputs.some(input => recObj(input)?.kind === 'fact' && linked(recObj(input)?.id, erased));
};

function dependentMounts(
  revisions: Awaited<ReturnType<typeof readFactRevHistory>>, turns: ReadonlySet<string>, erased: ReadonlySet<string>,
) {
  const mounts = new Set<string>();
  const boundArtifacts = new Set<string>();
  const annotations: string[] = [];
  let shadows: { id: string; data: ErasureData }[] = [];
  const addMount = (id: string, data: ErasureData) => {
    if (mounts.has(id)) return;
    mounts.add(id);
    if (!Array.isArray(data?.calcBindings)) return;
    for (const binding of data.calcBindings) {
      const artifact = str(recObj(binding)?.artifactId);
      if (artifact !== undefined) boundArtifacts.add(artifact);
    }
  };
  for (const { factType, factId, data } of revisions) {
    const d = recObj(data);
    if (factType === 'activity.shadowObservation') shadows.push({ id: factId, data: d });
    if (factType === 'activity.passageAnnotation' && referencesSource(d, erased)) annotations.push(factId);
    if (factType === 'content.mountedArtifact' && (linked(d?.turnId, turns) || referencesInput(d, erased))) addMount(factId, d);
  }
  // 原顺序逐轮展开，前置的子观察要等下一轮才能跟随其父挂载。
  let previous: number;
  do {
    previous = shadows.length;
    shadows = shadows.filter(({ id, data }) => {
      if (!linked(data?.mountId, mounts)) return true;
      addMount(id, data);
      return false;
    });
  } while (shadows.length && shadows.length < previous);
  return { mounts, boundArtifacts, annotations };
}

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
      originRevs.filter(o => linked(recObj(recObj(o.data)?.attachment)?.id, rootSet)).map(o => o.factId as string),
    );
    const turns = allTurns.filter(t => linked(recObj(t.data)?.sessionId, matched)).map(t => t.id as string);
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
    const currentTypes = ['activity.studyTurn', 'activity.interactiveCheck', calcArtifactFactType, 'content.calcArtifact'];
    const [currentRows, rev1Rows] = await Promise.all([
      readFactsWithRevs(tx, { learnerId: learner, types: currentTypes, includeRetracted: true, includeTombstoned: true }),
      readFactRevHistory(tx, {
        learnerId: learner, types: ['content.mountedArtifact', 'activity.shadowObservation', 'activity.passageAnnotation'], rev: 1,
      }),
    ]);
    const affectedTurns = new Set(ownerAndErasedSet);
    const artifacts = [];
    for (const row of currentRows) {
      const d = recObj(row.data);
      if (row.type === 'activity.studyTurn') {
        if (linked(recObj(d?.attachment)?.id, erasedSet) || linked(d?.sessionId, ownerAndErasedSet)) affectedTurns.add(row.id);
      } else {
        artifacts.push({ id: row.id, data: d });
      }
    }
    const { mounts, boundArtifacts, annotations } = dependentMounts(rev1Rows, affectedTurns, erasedSet);
    const turns = [...affectedTurns].filter(id => !ownerAndErasedSet.has(id));
    const result = new Set([...mounts, ...turns, ...annotations]);
    for (const { id, data } of artifacts) {
      const hit = Array.isArray(data?.sourceIds) && data.sourceIds.some(s => typeof s === 'string' && erasedSet.has(s));
      if (linked(data?.turnId, affectedTurns) || referencesSource(data, erasedSet) || hit || boundArtifacts.has(id)) result.add(id);
    }
    return [...result];
  },
};

export const intakeCaptureId = (requestId: string) => commandId(stableId('intake-capture', requestId));
export { intakeIdFor };
type IntakeWorkPair = { readonly document: FactSnapshot; readonly material: FactSnapshot };
export class StoppedIntakeWork extends Error {}

const plainFactErasureTypes = new Set([
  'activity.interactiveCheck',
  'activity.studyTurn',
  'content.textbookPage',
  'activity.workbookPaper',
  'activity.workbookAttempt',
  'activity.organizerNote',
]);

async function readingPositionErasureIds(tx: ReadTransaction, sourceId: FactId) {
  const id = readingPositionId(sourceId);
  const [status] = await listFactsStatus(tx, [id]);
  return status?.type === readingPositionType ? [id] : [];
}

export const enqueueIntakeWork = (tx: DbTransaction, tick: Tick, slotType: string, deriver: string, intakeId: string) =>
  requestCatalogedWork(tx, tick, { slotType, slotKey: intakeId, deriver }, '{}', { reuseSlot: true, pendingState: 'routed_pending' });

/** Pending OCR/extraction documents are not stable reading basis until their completed revision lands. */
export async function pendingIntakeOcrIds(tx: ReadTransaction) {
  const ids = new Set<string>();
  for (const row of await readObjectCatalog(tx, { types: [intakeFactType], purpose: 'teaching' })) {
    try {
      const document = intakeDocument(row.data);
      if (!isPendingLearningIntake(document)) continue;
      ids.add(row.id);
      ids.add(document.materialId);
    } catch { /* legacy or malformed document */ }
  }
  return ids;
}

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
  if (document.type !== intakeFactType || !grantsPurpose(document.purpose, 'teaching')) return null;
  const value = intakeDocument(document.value);
  if (
    intakeIdFor(value.materialId) !== document.ref.id ||
    value.requestedExtraction !== requested ||
    value.extraction.status !== 'pending' ||
    (acceptMedia && !acceptMedia(value.original.mediaType))
  )
    return null;
  const material = await read.fact(value.materialId, { mode: 'following' });
  return material.type === materialType && grantsPurpose(material.purpose, 'teaching') ? { document, material, value } : null;
}

export function sameIntakeWorkSnapshot(now: IntakeWorkPair | null, frozen: IntakeWorkPair, checkEpoch = false): boolean {
  if (!now) return false;
  const matches = (current: FactSnapshot, prior: FactSnapshot) =>
    current.ref.id === prior.ref.id && current.ref.rev === prior.ref.rev && (!checkEpoch || current.accessEpoch === prior.accessEpoch);
  return matches(now.document, frozen.document) && matches(now.material, frozen.material);
}

export async function runPendingIntakeWork<T>(
  db: Db,
  ref: WorkRef,
  load: (tx: ReadTransaction) => Promise<T | null>,
  isStopped: (error: unknown) => boolean,
  run: (ctx: { frozen: T; host: LearnerHost; finish: () => Promise<unknown> }) => Promise<void>,
) {
  if (ref.learner !== studioLearner) throw new Error('Invalid intake learner');
  const host = studioHost(db);
  const finish = () => finishWork(db, ref);
  try {
    const frozen = await host.snapshot(load);
    if (frozen) await run({ frozen, host, finish });
    else await finish();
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
      const { root, rev, requestKey } = readIntakeValue(() => parseIntakeErasureRequest(id, input));
      const receipt = await eraseOriginal(
        db, host.scope,
        { actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-intake', requestKey)), root, expectedRev: rev },
        async tx => {
          const read = host.read(tx, intakePurpose);
          const material = await read.fact(root, { mode: 'following' });
          const doc = material.type === captureSourceType
            ? undefined : await read.fact(intakeIdFor(root), { mode: 'following' }).catch(() => undefined);
          const plain = plainFactErasureTypes.has(material.type) || (material.type === materialType && !doc);
          if (plain) {
            if (material.ref.rev !== rev) throw new LifecycleError(409, '记录已更新，请刷新后重试擦除。');
            const bookmarks = material.type === materialType ? await readingPositionErasureIds(tx, root) : [];
            return { ids: [root, ...bookmarks], commandTypes: [], hasObject: false };
          }
          const sourcePlan = readIntakeValue(() => planIntakeErasureTarget(
            root, rev, { type: material.type, rev: material.ref.rev, value: material.value },
            doc && { id: doc.ref.id, type: doc.type, rev: doc.ref.rev, value: doc.value },
          ));
          if (sourcePlan.kind === 'conflict') throw new LifecycleError(409, sourcePlan.message);
          const [bankPlan, memorizePlan, bookmarks] = await Promise.all([
            planIntakeBankErasure(tx, root, sourcePlan), memorizeErasurePlan(tx, root), readingPositionErasureIds(tx, root),
          ]);
          return {
            ids: [...bankPlan.ids, ...memorizePlan.ids, ...bookmarks],
            commandTypes: [...bankPlan.commandTypes, ...memorizePlan.commandTypes],
          };
        },
        () => removeObject(root).catch(err => { if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err; }),
        teachingErasure,
      );
      refreshCatalog(db, host.scope);
      await purgeTtsCache();
      return receipt;
    },
  };
}
