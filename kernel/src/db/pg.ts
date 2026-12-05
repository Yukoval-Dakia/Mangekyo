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
    async schemaTransaction<Result>(run: (tx: DbQuery) => Promise<Result>) {
      const client = await connect();
      const { query } = createClientRunner(client);
      let broken = false;
      try {
        await query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const result = await run({ query });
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
    },
    async snapshot<Result>(scope: LearnerScope, read: (tx: ReadTransaction) => Promise<Result>,
      {lockLearner: locked = false}: SnapshotOptions = {}) {
      for (let attempt = 1; ; attempt++) {
        const client = await connect();
        const { query } = createClientRunner(client);
        let broken = false;
        try {
          // PostgreSQL needs a writable transaction to acquire the row lock.
          await query('BEGIN ISOLATION LEVEL REPEATABLE READ' + (locked ? '' : ' READ ONLY'));
          const tx: ReadTransaction = { ...scope, query };
          if (locked) await lockLearner(tx, scope.learner);
          const result = await read(tx);
          await query('COMMIT');
          return result;
        } catch (error) {
          try {
            await query('ROLLBACK');
          } catch {
            broken = true;
          }
          // Waiting behind a writer can invalidate the snapshot used to acquire the lock.
          if (!(locked && attempt < 5 && error instanceof pg.DatabaseError && error.code === '40001')) throw error;
        } finally {
          client.release(broken);
        }
      }
    },
    async tx<Result>(scope: LearnerScope, run: (tx: DbTransaction) => Promise<Result>) {
      const client = await connect();
      const { query } = createClientRunner(client);
      let broken = false;
      try {
        await query('BEGIN');
        const tx: DbTransaction = {
          ...scope,
          query,
          insert: (table, values, options) => scopedInsert(tx, table, values, options),
          async withLearnerWrite<Result>(write: (tick: Tick) => Promise<Result>) {
            await lockLearner(tx, scope.learner);
            const tick = await nextTick(tx, scope.learner);
            return write(tick);
          },
        };
        const result = await run(tx);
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
    },
    close: () => pool.end(),
  };
}
