import { appendMisconception, contributions, evidenceTypes } from '@mangekyo/module-learner/views/misconception';
import { createPropagationHooks } from '@mangekyo/kernel/host-api';
import {
  commandId, createAuthorizedFactReader, createCommandHandler, createCommandReadContext, lockLearner,
  readAvailable, readLearnerClock, stableId, withinLearnerTransaction, withLearnerLock,
  type CommandHandler, type CommandHooks, type CommandId, type CommandReceipt, type CommandRequest,
  type CommandRuntimeOptions, type DbTransaction, type FactId, type FactReadOptions, type FactSnapshot,
  type Json, type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel';
import type { Db, LoadedModule, SnapshotOptions } from '@mangekyo/kernel/host-api';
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
          if (options.learnerModule) for (const { factType, kind, ref } of changes) {
            if (!evidenceTypes.has(factType) || kind === 'retract') continue;
            if (kind === 'set_purpose' && factType !== 'activity.workbookAttempt') continue;
            const source = await readAvailable(() => createCommandReadContext(tx, 'storage').fact(ref.id, { mode: 'following' }));
            if (!source || source.ref.rev !== ref.rev) continue;
            let turnUses: string[] | undefined;
            if (factType === 'activity.studyTurn') {
              turnUses = await extra?.verifyTurnUses?.(tx, source);
              if (!turnUses?.length) continue;
            } else if (factType !== 'activity.workbookCorrection' && !contributions(source).length) continue;
            const modules = [await options.learnerModule()];
            const handle = createCommandHandler(boundDb(tx), { modules, hooks: createPropagationHooks([]) });
            const receipt = await handle({
              learner, actor: 'companion', purpose: 'storage', type: appendMisconception,
              id: commandId(stableId(appendMisconception, ref.id, String(ref.rev), source.accessEpoch)),
              input: { id: ref.id, rev: ref.rev, accessEpoch: source.accessEpoch, ...(turnUses && { turnUses }) },
            });
            const read = createCommandReadContext(tx, 'storage');
            for (const written of receipt.wrote) {
              const fact = await readAvailable(() => read.fact(written.id, { mode: 'following' }));
              if (!fact || fact.type !== 'learner.misconceptionPattern') continue;
              await handle({
                learner, actor: 'companion', purpose: 'storage', type: 'learner.alignMisconceptionPatternPurpose',
                id: commandId(stableId('learner.alignMisconceptionPatternPurpose', written.id, String(written.rev), source.accessEpoch)),
                input: { id: written.id },
              });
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
    startLockedEffect, runCommand, read, readOrNull, trackingReader, lockLearner, clock: readLearnerClock,
  };
}
export type LearnerHost = ReturnType<typeof createLearnerHost>;
