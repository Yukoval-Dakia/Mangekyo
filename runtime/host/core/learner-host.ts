import { appendMisconception, contributions, evidenceTypes } from '@mangekyo/module-learner/views/misconception';
import { misconceptionPatternType, parseMisconceptionPattern } from '@mangekyo/module-learner/views/misconception-pattern';
import { misconceptionParentRef } from '@mangekyo/module-content/views/misconception-source';
import { compactSupersededDerivations, createPropagationHooks } from '@mangekyo/kernel/host-api';
import {
  commandId, createAuthorizedFactReader, createCommandHandler, createCommandReadContext, factId,
  listLiveFactRows, lockLearner, readAvailable, readFactOrigin, readLearnerClock,
  stableId, withinLearnerTransaction, withLearnerLock,
  type CommandHandler, type CommandHooks, type CommandId, type CommandReceipt, type CommandRequest,
  type CommandRuntimeOptions, type DbTransaction, type FactId, type FactReadOptions, type FactSnapshot,
  type Json, type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel';
import { isUneditedCompanionDraft, type Db, type LoadedModule, type SnapshotOptions } from '@mangekyo/kernel/host-api';
import { syncMisconceptionStates } from './misconception-state.ts';

export type HostCommandInput = Pick<CommandRequest, 'type' | 'input' | 'purpose' | 'deletionWatermark'> & Readonly<{
  requestId?: string; id?: CommandId; actor?: CommandRequest['actor'];
}>;
type Dispatch = (command: HostCommandInput | CommandRequest) => Promise<CommandReceipt>;
type BoundHandler = Dispatch & { propose?: Dispatch };
type CommandExtraOptions = Pick<CommandRuntimeOptions, 'bindCommandRead' | 'crossModuleWrites'> & {
  verifyTurnUses?: (tx: ReadTransaction, source: FactSnapshot) => Promise<string[]>;
};
export function createLearnerHost(db: Db, learner: LearnerId, options: {
  actor?: CommandRequest['actor']; learnerModule?: () => Promise<LoadedModule>;
} = {}) {
  const scope = { learner } as const, actor = options.actor ?? 'learner';
  const snapshot = <T>(read: (tx: ReadTransaction) => Promise<T>, opts?: SnapshotOptions) => db.snapshot(scope, read, opts);
  const tx = <T>(run: (tx: DbTransaction) => Promise<T>) => db.tx(scope, run);
  const lockedTx = <T>(run: (tx: DbTransaction) => Promise<T>) => withLearnerLock(db, scope, run);
  const boundDb = (boundTx: DbTransaction) => withinLearnerTransaction(db, boundTx);
  const commandHandler = (modules: readonly LoadedModule[], hooks: CommandHooks, boundTx?: DbTransaction, extra?: CommandExtraOptions) =>
    createCommandHandler(boundTx ? boundDb(boundTx) : db, {
      modules, ...extra, hooks: {
        ...hooks,
        async onFactsChanged(tx, tick, changes) {
          await hooks.onFactsChanged(tx, tick, changes);
          if (options.learnerModule) {
            const learnerModules = async () => [await options.learnerModule!()];
            let internalHandle: CommandHandler | undefined;
            const internal = async () => {
              internalHandle ??= createCommandHandler(boundDb(tx), {
                modules: await learnerModules(), hooks: createPropagationHooks([]),
              });
              return internalHandle;
            };
            const runInternal = async (
              actor: 'learner' | 'companion', type: string, key: string, input: Json,
            ) => (await internal())({
              learner, actor, purpose: 'storage', type,
              id: commandId(key), input,
            });
            const alignPattern = async (
              patternId: string, key: string, originActor: 'learner' | 'companion',
            ) => {
              if (originActor === 'companion' &&
                  !await isUneditedCompanionDraft(tx, factId(patternId))) return;
              await runInternal(
                originActor, 'learner.alignMisconceptionPatternPurpose', key, { id: patternId },
              );
            };
            const alignReferencing = async (
              targetId: string, kind: 'concept' | 'source', key: string, originActor: 'learner' | 'companion',
            ) => {
              const rows = await listLiveFactRows(tx, {
                types: [misconceptionPatternType], order: 'changed_desc', limit: 512,
              });
              const parentCache = new Map<string, string | undefined>();
              for (const row of rows) {
                let pattern;
                try { pattern = parseMisconceptionPattern(row.data); } catch { continue; }
                if (pattern.withdrawn || pattern.mergedIntoId !== null) continue;
                let matches = kind === 'concept'
                  ? pattern.conceptId === targetId
                  : pattern.sourceRefs.some(entry => entry.id === targetId);
                if (!matches && kind === 'source') {
                  for (const entry of pattern.sourceRefs) {
                    if (!parentCache.has(entry.id)) {
                      const source = await readAvailable(() =>
                        createCommandReadContext(tx, 'storage').fact(factId(entry.id), { mode: 'following' }));
                      parentCache.set(
                        entry.id,
                        source ? misconceptionParentRef(entry.origin, source.value)?.id : undefined,
                      );
                    }
                    if (parentCache.get(entry.id) === targetId) { matches = true; break; }
                  }
                }
                if (matches) {
                  await alignPattern(
                    row.id, stableId('learner.alignMisconceptionPatternPurpose', row.id, key), originActor,
                  );
                }
              }
            };
            for (const { factType, kind, ref } of changes) {
              const origin = await readFactOrigin(tx, ref.id, ref.rev);
              const originActor = origin?.author === 'learner' ? 'learner' : 'companion';
              if (factType === misconceptionPatternType) {
                if (kind !== 'set_purpose' && kind !== 'retract') {
                  await alignPattern(
                    ref.id,
                    stableId('learner.alignMisconceptionPatternPurpose', ref.id, kind, String(ref.rev)),
                    originActor,
                  );
                }
                continue;
              }
              if (factType === 'companion.memoryHold') {
                const hold = await readAvailable(() =>
                  createCommandReadContext(tx, 'storage').fact(ref.id, { mode: 'following' }));
                const value = hold?.value && typeof hold.value === 'object'
                  ? hold.value as Record<string, unknown> : {};
                const target = typeof value.target === 'string' ? value.target : '';
                if (target) {
                  const key = stableId('hold', ref.id, kind, String(ref.rev), target);
                  let livePattern = false;
                  try {
                    const rows = await listLiveFactRows(tx, {
                      types: [misconceptionPatternType], ids: [factId(target)], limit: 1,
                    });
                    if (rows[0]) {
                      const pattern = parseMisconceptionPattern(rows[0].data);
                      livePattern = !pattern.withdrawn && pattern.mergedIntoId === null;
                    }
                  } catch {
                    livePattern = false;
                  }
                  if (livePattern) {
                    await alignPattern(
                      target, stableId('hold-pattern', ref.id, kind, String(ref.rev), target), originActor,
                    );
                  }
                  await alignReferencing(target, 'concept', key, originActor);
                  await alignReferencing(target, 'source', key, originActor);
                }
                continue;
              }
              if (kind === 'set_purpose' || kind === 'retract') {
                if (factType === 'content.asset') {
                  await alignReferencing(
                    ref.id, 'concept',
                    stableId('concept', ref.id, kind, String(ref.rev)), originActor,
                  );
                } else if (evidenceTypes.has(factType)) {
                  await alignReferencing(
                    ref.id, 'source',
                    stableId('source', ref.id, kind, String(ref.rev)), originActor,
                  );
                }
                continue;
              }
              if (!evidenceTypes.has(factType)) continue;
              const source = await readAvailable(() =>
                createCommandReadContext(tx, 'storage').fact(ref.id, { mode: 'following' }));
              if (!source || source.ref.rev !== ref.rev) continue;
              let turnUses: string[] | undefined;
              if (factType === 'activity.studyTurn') {
                turnUses = await extra?.verifyTurnUses?.(tx, source);
                if (!turnUses?.length) continue;
              } else if (factType !== 'activity.workbookCorrection' && !contributions(source).length) continue;
              const receipt = await runInternal(
                'companion', appendMisconception,
                stableId(appendMisconception, ref.id, String(ref.rev), source.accessEpoch),
                { id: ref.id, rev: ref.rev, accessEpoch: source.accessEpoch, ...(turnUses && { turnUses }) },
              );
              const read = createCommandReadContext(tx, 'storage');
              for (const written of receipt.wrote) {
                const fact = await readAvailable(() => read.fact(written.id, { mode: 'following' }));
                if (!fact || fact.type !== misconceptionPatternType) continue;
                await alignPattern(
                  written.id,
                  stableId('learner.alignMisconceptionPatternPurpose', written.id, ref.id, String(ref.rev), source.accessEpoch),
                  originActor,
                );
              }
            }
          }
          await syncMisconceptionStates(tx, tick, changes);
        },
      },
    });
  const runCommand = (handle: (request: CommandRequest) => Promise<CommandReceipt>, command: HostCommandInput) => handle({
    learner, actor: command.actor ?? actor, purpose: command.purpose, type: command.type,
    input: command.input as Json, id: command.id ?? commandId(stableId(command.type, command.requestId ?? '')),
    ...(command.deletionWatermark === undefined ? {} : { deletionWatermark: command.deletionWatermark }),
  });
  const boundHandler = (
    modules: readonly LoadedModule[], hooks: CommandHooks, boundTx?: DbTransaction, extra?: CommandExtraOptions,
  ): BoundHandler => {
    const handle = commandHandler(modules, hooks, boundTx, extra);
    const bind = (dispatch: typeof handle.propose): Dispatch => command => {
      const { learner: _l, ...rest } = command as CommandRequest & HostCommandInput;
      return runCommand(dispatch, rest);
    };
    return Object.assign(bind(handle), { propose: bind(handle.propose) });
  };
  const lockedCommand = <T>(
    modules: readonly LoadedModule[], hooks: CommandHooks,
    run: (tx: DbTransaction, handle: CommandHandler) => Promise<T>, extra?: CommandExtraOptions,
  ) => lockedTx(boundTx => run(boundTx, commandHandler(modules, hooks, boundTx, extra)));
  const startLockedEffect = <T, R>(start: (boundTx: DbTransaction) => Promise<T>, awaitResult: (started: T) => Promise<R>) =>
    lockedTx(async boundTx => ({ result: await start(boundTx) })).then(({ result }) => awaitResult(result));
  const read = (boundTx: ReadTransaction, purpose: string) => createCommandReadContext(boundTx, purpose);
  const readOrNull = (boundTx: ReadTransaction, purpose: string, id: FactId, readOptions: FactReadOptions) =>
    readAvailable(() => read(boundTx, purpose).fact(id, readOptions));
  const trackingReader = (
    boundTx: ReadTransaction, purpose: string, maySend: (fact: FactSnapshot) => boolean,
    track?: (fact: FactSnapshot, mode?: FactReadOptions['mode']) => void,
  ) => {
    const reader = createAuthorizedFactReader(boundTx, purpose, maySend);
    return {
      ...reader,
      async fact(id: FactId, o: FactReadOptions) {
        const fact = await reader.fact(id, o);
        track?.(fact, o.mode);
        return fact;
      },
    };
  };
  return {
    learner, scope, snapshot, tx, lockedTx, boundDb, commandHandler, boundHandler, lockedCommand,
    compactSupersededDerivations: (policy?: Omit<Parameters<typeof compactSupersededDerivations>[1], 'learnerId'>) =>
      compactSupersededDerivations(db, { ...policy, learnerId: learner }),
    startLockedEffect, runCommand, read, readOrNull, trackingReader, lockLearner, clock: readLearnerClock,
  };
}
export type LearnerHost = ReturnType<typeof createLearnerHost>;
