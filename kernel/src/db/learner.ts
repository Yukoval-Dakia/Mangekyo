import { scopedInsert } from './insert.ts';
import type { Db, DbQuery, DbTransaction, LearnerId, LearnerScope, Tick } from './types.ts';

export async function lockLearner(tx: DbQuery, learner: LearnerId): Promise<void> {
  const { rows } = await tx.query<{ id: string }>('SELECT id FROM learners WHERE id = $1 FOR UPDATE', [learner]);
  if (rows.length !== 1) throw new Error('Learner does not exist');
}

export function withLearnerLock<T>(db: Db, scope: LearnerScope, run: (tx: DbTransaction) => Promise<T>): Promise<T> {
  return db.tx(scope, async tx => {
    await lockLearner(tx, tx.learner);
    return run(tx);
  });
}

export async function nextTick(tx: DbQuery, learner: LearnerId): Promise<Tick> {
  const { rows: [row] } = await tx.query<{ clock: string | bigint | number }>(
    'UPDATE learners SET clock = clock + 1 WHERE id = $1 RETURNING clock', [learner],
  );
  if (!row) throw new Error('Learner does not exist');
  return row.clock.toString() as Tick;
}

export function createLearnerTx(scope: LearnerScope, query: DbQuery['query']): DbTransaction {
  const tx: DbTransaction = {
    ...scope,
    query,
    insert: (table, values, options) => scopedInsert(tx, table, values, options),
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
    ...db,
    query: tx.query,
    tx: nested,
    snapshot(scope, read, options) {
      if (options?.lockLearner) throw new Error('A locked snapshot requires a new transaction');
      return nested(scope, read);
    },
  };
}
