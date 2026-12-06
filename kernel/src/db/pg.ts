import pg from 'pg';
import { scopedInsert } from './insert.ts';
import { lockLearner, nextTick } from './learner.ts';
import type { Db, DbQuery, DbTransaction, LearnerScope, ReadTransaction, SnapshotOptions, SqlValue, Tick } from './types.ts';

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

export function createPgDb(
  pool: pg.Pool,
  options: { readonly schema?: string } = {},
): Db {
  if (options.schema !== undefined && !/^[a-z][a-z0-9_]{0,62}$/.test(options.schema)) {
    throw new Error('Invalid PostgreSQL schema');
  }
  const initialize = async (client: pg.PoolClient) => {
    if (options.schema && clientSearchPath.get(client) !== options.schema) {
      await client.query(`SET search_path TO ${options.schema}`);
      clientSearchPath.set(client, options.schema);
    }
  };
  const connect = async () => {
    const client = await pool.connect();
    try {
      await initialize(client);
      return client;
    } catch (error) {
      client.release(true);
      throw error;
    }
  };
  async function runInTransaction<Result>(
    beginSql: string,
    body: (query: DbQuery['query']) => Promise<Result>,
  ): Promise<Result> {
    const client = await connect();
    const { query } = createClientRunner(client);
    let broken = false;
    try {
      await query(beginSql);
      const result = await body(query);
      await query('COMMIT');
      return result;
    } catch (error) {
      try {
        await query('ROLLBACK');
      } catch {
        broken = true;
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }
  return {
    async query<Row>(sql: string, params: readonly SqlValue[] = []) {
      const client = await connect();
      let broken = false;
      try {
        const result = await client.query(sql, [...params]);
        return { rows: result.rows as Row[], rowCount: result.rowCount ?? result.rows.length };
      } catch (error) {
        if (!(error instanceof pg.DatabaseError)) broken = true;
        throw error;
      } finally {
        client.release(broken);
      }
    },
    schemaTransaction: <Result>(run: (tx: DbQuery) => Promise<Result>) =>
      runInTransaction('BEGIN ISOLATION LEVEL READ COMMITTED', query => run({ query })),
    async snapshot<Result>(scope: LearnerScope, read: (tx: ReadTransaction) => Promise<Result>,
      {lockLearner: locked = false}: SnapshotOptions = {}) {
      // PostgreSQL needs a writable transaction to acquire the row lock.
      const beginSql = 'BEGIN ISOLATION LEVEL REPEATABLE READ' + (locked ? '' : ' READ ONLY');
      for (let attempt = 1; ; attempt++) {
        try {
          return await runInTransaction(beginSql, async query => {
            const tx: ReadTransaction = { ...scope, query };
            if (locked) await lockLearner(tx, scope.learner);
            return read(tx);
          });
        } catch (error) {
          // Waiting behind a writer can invalidate the snapshot used to acquire the lock.
          if (!(locked && attempt < 5 && error instanceof pg.DatabaseError && error.code === '40001')) throw error;
        }
      }
    },
    tx: <Result>(scope: LearnerScope, run: (tx: DbTransaction) => Promise<Result>) =>
      runInTransaction('BEGIN', query => {
        const tx: DbTransaction = {
          ...scope,
          query,
          insert: (table, values, options) => scopedInsert(tx, table, values, options),
          async withLearnerWrite<WriteResult>(write: (tick: Tick) => Promise<WriteResult>) {
            await lockLearner(tx, scope.learner);
            const tick = await nextTick(tx, scope.learner);
            return write(tick);
          },
        };
        return run(tx);
      }),
    close: () => pool.end(),
  };
}
