import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createPgliteDb } from '../src/db/pglite.ts';
import { createPgDb } from '../src/db/pg.ts';
import type { Db } from '../src/db/types.ts';
import { ensureLearningRetrieval } from '../src/retrieval-learning.ts';
import { applyKernelSchema } from '../src/schema.ts';

export const testDatabaseUrl = process.env.MANGEKYO_TEST_DATABASE_URL;

type PooledSchema = { readonly schema: string; readonly resetSql: string };
const KEEP_SEEDED_TABLES = new Set(['kernel_schema_migrations', 'kernel_runtime_identity']);
const workerPools = new Map<string, pg.Pool>();
const idleSchemas = new Map<string, PooledSchema[]>();

function sharedPool(connectionString: string, max: number): pg.Pool {
  const key = `${connectionString}::${max}`;
  let pool = workerPools.get(key);
  if (!pool) {
    pool = new pg.Pool({ connectionString, max, options: '-c synchronous_commit=off' });
    workerPools.set(key, pool);
    process.once('beforeExit', () => { void pool?.end().catch(() => {}); });
  }
  return pool;
}

async function acquirePooledSchema(pool: pg.Pool, connectionString: string): Promise<PooledSchema> {
  const bucket = idleSchemas.get(connectionString);
  while (bucket?.length) {
    const reused = bucket.pop()!;
    try {
      await pool.query(reused.resetSql);
      return reused;
    } catch {
      // Discard pooled schema if concurrent extension/catalog DDL invalidated its relcache/opclass.
      await pool.query(`DROP SCHEMA IF EXISTS ${reused.schema} CASCADE`).catch(() => {});
    }
  }
  const schema = 'test_pool_' + randomBytes(6).toString('hex');
  const db = createPgDb(pool, { schema });
  await db.query('CREATE SCHEMA ' + schema);
  const lockClient = await pool.connect();
  try {
    await lockClient.query("SELECT pg_advisory_lock(hashtext('mangekyo_test_schema_init'))");
    await applyKernelSchema(db);
    await ensureLearningRetrieval(db);
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock(hashtext('mangekyo_test_schema_init'))").catch(() => {});
    lockClient.release();
  }
  const { rows } = await pool.query<{ tablename: string }>(
    'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
    [schema],
  );
  const tables = rows
    .map(r => r.tablename)
    .filter(t => !KEEP_SEEDED_TABLES.has(t))
    .map(t => `${schema}."${t.replace(/"/g, '""')}"`);
  const resetSql = [
    tables.length ? `TRUNCATE TABLE ${tables.join(', ')} RESTART IDENTITY CASCADE;` : '',
    `DROP TRIGGER IF EXISTS studio_confirmed_teaching ON ${schema}.fact_revs;`,
    `DROP TRIGGER IF EXISTS stop_effect_publication ON ${schema}.effects;`,
    `DROP TABLE IF EXISTS ${schema}.handoff;`,
  ].join(' ');
  return { schema, resetSql };
}

export async function withLearnerDatabase(learner: string, run: (db: Db) => Promise<void>,
  { postgres = true, initialize = applyKernelSchema, max = 4, connectionString = testDatabaseUrl } = {}) {
  if (postgres && !connectionString) throw new Error('Missing PostgreSQL test URL');
  if (postgres && initialize === applyKernelSchema) {
    const pool = sharedPool(connectionString!, Math.max(max, 4));
    const entry = await acquirePooledSchema(pool, connectionString!);
    const db = createPgDb(pool, { schema: entry.schema });
    const scopedDb: Db = { ...db, async close() {} };
    let healthy = true;
    try {
      await scopedDb.query('INSERT INTO learners (id) VALUES ($1)', [learner]);
      await run(scopedDb);
    } catch (error) {
      healthy = false;
      throw error;
    } finally {
      if (healthy) {
        const bucket = idleSchemas.get(connectionString!) ?? [];
        bucket.push(entry);
        idleSchemas.set(connectionString!, bucket);
      } else {
        await pool.query('DROP SCHEMA IF EXISTS ' + entry.schema + ' CASCADE').catch(() => {});
      }
    }
    return;
  }
  const schema = 'test_' + randomBytes(8).toString('hex');
  const db = postgres
    ? createPgDb(new pg.Pool({ connectionString, max, options: '-c synchronous_commit=off' }), { schema })
    : createPgliteDb(new (await import('@electric-sql/pglite')).PGlite());
  try {
    if (postgres) await db.query('CREATE SCHEMA ' + schema);
    try {
      await initialize(db);
      if (initialize === applyKernelSchema) await ensureLearningRetrieval(db);
      await db.query('INSERT INTO learners (id) VALUES ($1)', [learner]);
      await run(db);
    } finally {
      if (postgres) await db.query('DROP SCHEMA ' + schema + ' CASCADE');
    }
  } finally {
    await db.close();
  }
}

/** A separate pool pointing at the same disposable schema, for process handoff tests. */
export async function independentPgConnection(db: Db) {
  const { rows } = await db.query<{ schema: string }>('SELECT current_schema() AS schema');
  return createPgDb(new pg.Pool({ connectionString: testDatabaseUrl, max: 1 }), { schema: rows[0]!.schema });
}
