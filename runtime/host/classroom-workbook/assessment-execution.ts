import { markSlotFailed, readSlotStatus } from '../../../kernel/src/commands/fact-queries.ts';
import { lockLearner } from '../../../kernel/src/db/learner.ts';
import type { Db, DbTransaction, ReadTransaction } from '../../../kernel/src/db/types.ts';
import { learnerId, type DerivationId } from '../../../kernel/src/declarations/ids.ts';
import { failWork, readReadyWork, readWork, runEffect, type EffectRequest, type WorkRef } from '../../../kernel/src/work/index.ts';
import { sealCandidate, submitCandidate, type CandidateHooks, type CandidatePolicy } from '../../../kernel/src/derivations/candidate.ts';
import { gatherSnapshot } from '../../../kernel/src/derivations/gather.ts';
import type { Manifest } from '../../../kernel/src/derivations/manifest.ts';

export function bindAssessmentExecution<Scope>(
  store: Db, ref: WorkRef, hooks: CandidateHooks, slotType: string,
) {
  const learner = learnerId(ref.learner);
  const scope = { learner };
  const snapshot = <T>(read: (tx: ReadTransaction) => Promise<T>) => store.snapshot(scope, read);
  return {
    learner,
    readWork: () => readWork(store, ref),
    ready: (tx: ReadTransaction) => readReadyWork(tx, ref),
    readScope: (key: string) => snapshot(async tx => (await readSlotStatus<Scope>(tx, slotType, key))?.scopeKeys),
    snapshot,
    lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => store.tx(scope, async tx => {
      await lockLearner(tx, learner);
      return run(tx);
    }),
    runEffect: (
      request: Omit<EffectRequest, 'learner'>, invoke: Parameters<typeof runEffect>[2],
      authorize: (tx: ReadTransaction) => Promise<void>, manifest?: Manifest,
    ) => runEffect(store, { ...request, learner }, invoke, authorize, manifest ? { manifest, work: ref } : undefined),
    fail: (key: string, reason: string) =>
      failWork(store, ref, tx => markSlotFailed(tx, slotType, key, { status: 'blocked', reason })),
    candidate: (authorize?: (tx: ReadTransaction) => Promise<void>) => {
      const checked: Db = authorize ? {
        ...store,
        snapshot: (scope, read, options) => store.snapshot(scope, async tx => {
          await authorize(tx);
          return read(tx);
        }, options),
        tx: (scope, run) => store.tx(scope, async tx => {
          await lockLearner(tx, tx.learner);
          await authorize(tx);
          return run(tx);
        }),
      } : store;
      return {
        snapshot: <T>(read: (tx: ReadTransaction) => Promise<T>) => checked.snapshot(scope, read),
        gatherAndSeal: async (policy: CandidatePolicy, gather: Parameters<typeof gatherSnapshot>[2]) =>
          sealCandidate(checked, ref, policy, await gatherSnapshot(checked, { learner, purpose: policy.purpose }, gather)),
        submit: (policy: CandidatePolicy, id: DerivationId, value: unknown) => submitCandidate(checked, ref, policy, id, value, hooks),
      };
    },
  };
}
