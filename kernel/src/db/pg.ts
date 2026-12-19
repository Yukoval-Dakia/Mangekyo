import pg from 'pg';
import { createLearnerTx, createSnapshotTx, lockLearner, readStillAuthorized } from './learner.ts';
import { liveReadCheck } from './types.ts';
import type { Db, DbQuery, LearnerScope, ReadTransaction, SnapshotOptions, SqlValue } from './types.ts';

function createClientRunner(client: pg.PoolClient) {
  let tail: Promise<unknown> = Promise.resolve();
  const query = <Row>(sql: string, params: readonly SqlValue[] = []) => {
    const run = tail.then(async () => {
      const result = await client.query(sql, [...params]);
      return { rows: result.rows as Row[], rowCount: result.rowCount ?? result.rows.length };
    });
    tail = run.catch(() => {});
    return run;
  };
  return { query };
}
const clientSearchPath = new WeakMap<pg.PoolClient, string>();
export function createPgDb(pool: pg.Pool, options: Readonly<{ schema?: string }> = {}): Db {
  if (options.schema !== undefined && !/^[a-z][a-z0-9_]{0,62}$/.test(options.schema)) throw new Error('Invalid PostgreSQL schema');
  const connect = async () => {
    const client = await pool.connect();
    try {
      if (options.schema && clientSearchPath.get(client) !== options.schema) {
        await client.query(`SET search_path TO ${options.schema}`);
        clientSearchPath.set(client, options.schema);
      }
      return client;
    } catch (error) {
      client.release(true);
      throw error;
    }
  };
  async function runInTransaction<Result>(beginSql: string, body: (query: DbQuery['query']) => Promise<Result>): Promise<Result> {
    const client = await connect(), { query } = createClientRunner(client);
    let broken = false;
    try {
      await query(beginSql);
      const result = await body(query);
      await query('COMMIT');
      return result;
    } catch (error) {
      try { await query('ROLLBACK'); } catch { broken = true; }
      throw error;
    } finally { client.release(broken); }
  }
  const db: Db = {
    async query<Row>(sql: string, params: readonly SqlValue[] = []) {
      const client = await connect();
      let broken = false;
      try {
        const result = await client.query(sql, [...params]);
        return { rows: result.rows as Row[], rowCount: result.rowCount ?? result.rows.length };
      } catch (error) {
        if (!(error instanceof pg.DatabaseError)) broken = true;
        throw error;
      } finally { client.release(broken); }
    },
    schemaTransaction: run => runInTransaction('BEGIN ISOLATION LEVEL READ COMMITTED', query => run({ query })),
    async snapshot<Result>(
      scope: LearnerScope, read: (tx: ReadTransaction) => Promise<Result>, { lockLearner: locked = false }: SnapshotOptions = {},
    ) {
      const beginSql = 'BEGIN ISOLATION LEVEL REPEATABLE READ' + (locked ? '' : ' READ ONLY');
      for (let attempt = 1; ; attempt++) {
        try {
          return await runInTransaction(beginSql, async query => {
            const tx = createSnapshotTx(scope, query, locked);
            if (locked) {
              await lockLearner(tx, scope.learner);
              return read(tx);
            }
            // REPEATABLE READ cannot see a revoke committed after this snapshot.
            // Never queue a second checkout behind readers that hold the entire pool.
            return read({
              ...tx,
              [liveReadCheck]: (epoch, head) => {
                if (pool.totalCount >= pool.options.max && pool.idleCount <= pool.waitingCount) {
                  return Promise.resolve(false);
                }
                return readStillAuthorized(db, scope.learner, epoch, head);
              },
            });
          });
        } catch (error) {
          if (!(locked && attempt < 5 && error instanceof pg.DatabaseError && error.code === '40001')) throw error;
        }
      }
    },
    tx: (scope, run) => runInTransaction('BEGIN', query => run(createLearnerTx(scope, query))),
    close: () => pool.end(),
  };
  return db;
}
