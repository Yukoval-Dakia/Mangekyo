import { PGlite } from '@electric-sql/pglite';
import { createLearnerTx, createSnapshotTx, lockLearner } from './learner.ts';
import type { Db, DbQuery, LearnerScope, ReadTransaction, SnapshotOptions, SqlValue } from './types.ts';

type PgliteRunner = { query<Row>(sql: string, params?: unknown[]): Promise<{ rows: Row[]; affectedRows?: number }> };
const wrapQuery = (target: PgliteRunner): DbQuery['query'] =>
  async <Row>(sql: string, params: readonly SqlValue[] = []) => {
    const result = await target.query<Row>(sql, [...params]);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };

export function createPgliteDb(database: PGlite): Db {
  return {
    query: wrapQuery(database),
    schemaTransaction: run => database.transaction(tx => run({ query: wrapQuery(tx) })),
    snapshot<Result>(scope: LearnerScope, read: (tx: ReadTransaction) => Promise<Result>, { lockLearner: locked = false }: SnapshotOptions = {}) {
      return database.transaction(async transaction => {
        await transaction.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ' + (locked ? '' : ' READ ONLY'));
        const tx = createSnapshotTx(scope, wrapQuery(transaction), locked);
        if (locked) await lockLearner(tx, scope.learner);
        return read(tx);
      });
    },
    tx: (scope, run) => database.transaction(transaction => run(createLearnerTx(scope, wrapQuery(transaction)))),
    close: () => database.close(),
  };
}
