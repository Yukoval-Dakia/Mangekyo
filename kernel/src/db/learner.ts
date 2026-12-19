import { AsyncLocalStorage } from 'node:async_hooks';
import { queryOne, scopedInsert } from './insert.ts';
import type { ReadHead } from './types.ts';
import { snapshotClock, type Db, type DbQuery, type DbTransaction, type LearnerId, type LearnerScope, type ReadTransaction, type Tick } from './types.ts';

const learnerLocked = Symbol.for('@mangekyo.kernel.db.learnerLocked');
type LearnerLockState = { [learnerLocked]?: string };

export const markLearnerLocked = (tx: DbQuery, learner: LearnerId): void => {
  (tx as LearnerLockState)[learnerLocked] = learner;
};
export async function lockLearner(tx: DbQuery, learner: LearnerId): Promise<void> {
  if ((tx as LearnerLockState)[learnerLocked] === learner) return;
  const { rows } = await tx.query<{ id: string }>('SELECT id FROM learners WHERE id = $1 FOR UPDATE', [learner]);
  if (rows.length !== 1) throw new Error('Learner does not exist');
  markLearnerLocked(tx, learner);
}
export const withLearnerLock = <T>(db: Db, scope: LearnerScope, run: (tx: DbTransaction) => Promise<T>): Promise<T> =>
  db.tx(scope, async tx => {
    await lockLearner(tx, tx.learner);
    return run(tx);
  });
export async function nextTick(tx: DbQuery, learner: LearnerId): Promise<Tick> {
  const row = await queryOne<{ clock: string | bigint | number }>(
    tx, 'UPDATE learners SET clock = clock + 1 WHERE id = $1 RETURNING clock', [learner],
  );
  if (!row) throw new Error('Learner does not exist');
  return row.clock.toString() as Tick;
}
export const readManifestClock = async (tx: ReadTransaction) =>
  (await queryOne<{ clock: Tick }>(tx, 'SELECT clock::text FROM learners WHERE id=$1', [tx.learner]))?.clock;
export async function readStillAuthorized(tx: DbQuery, learner: LearnerId, epoch: Tick, head?: ReadHead) {
  const result = await tx.query(
    `SELECT 1 FROM learners WHERE id=$1 AND auth_changed_tick=$2 AND ($3::text IS NULL OR EXISTS (
       SELECT 1 FROM facts WHERE learner_id=$1 AND id=$3 AND current_rev=$4 AND retracted_rev IS NULL
     ))`,
    [learner, epoch, head?.id ?? null, head?.rev ?? null],
  );
  return result.rows.length === 1;
}
export function createSnapshotTx(scope: LearnerScope, query: DbQuery['query'], locked: boolean): ReadTransaction {
  const tx = { learner: scope.learner, query };
  if (locked) return tx;
  let clock: ReturnType<typeof readManifestClock> | undefined;
  return { ...tx, [snapshotClock]: () => (clock ??= readManifestClock(tx)) };
}
type QueryBinding = { query?: DbQuery['query'] };

// A manager may retain the original Db for notifications. Only explicitly bound calls share the locked connection.
export function createLearnerQueries(
  query: DbQuery['query'],
  transact: <T>(run: (query: DbQuery['query']) => Promise<T>) => Promise<T>,
): Pick<Db, 'query' | 'tx'> {
  const binding = new AsyncLocalStorage<QueryBinding>();
  return {
    query: (sql, params) => (binding.getStore()?.query ?? query)(sql, params),
    tx: (scope, run) => transact(q => run(createLearnerTx(scope, q, binding))),
  };
}

function createLearnerTx(
  scope: LearnerScope, query: DbQuery['query'], binding: AsyncLocalStorage<QueryBinding>,
): DbTransaction {
  const tx: DbTransaction = {
    learner: scope.learner, query,
    insert: (table, values, options) => scopedInsert(tx, table, values, options),
    async withBoundQueries(run) {
      const current: QueryBinding = { query };
      try {
        return await binding.run(current, run);
      } finally {
        // Descendant tasks must never retain a connection after its owner releases it.
        delete current.query;
      }
    },
    async withLearnerWrite<Result>(write: (tick: Tick) => Promise<Result>) {
      await lockLearner(tx, scope.learner);
      return write(await nextTick(tx, scope.learner));
    },
  };
  return tx;
}
export function withinLearnerTransaction(db: Db, tx: DbTransaction): Db {
  const nested: Db['tx'] = async (scope, run) => {
    if (scope.learner !== tx.learner) throw new Error('Transaction learner mismatch');
    return run(tx);
  };
  return {
    ...db, query: tx.query, tx: nested,
    snapshot(scope, read, options) {
      if (options?.lockLearner) throw new Error('A locked snapshot requires a new transaction');
      return nested(scope, read);
    },
  };
}
