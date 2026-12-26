import pg from 'pg';

async function dropPooledSchemas(pool: pg.Pool) {
  await pool.query(
    `DO $$ DECLARE r record; BEGIN
      FOR r IN SELECT nspname FROM pg_namespace WHERE nspname LIKE 'test_pool_%' LOOP
        EXECUTE 'DROP SCHEMA IF EXISTS ' || quote_ident(r.nspname) || ' CASCADE';
      END LOOP;
    END $$;`,
  ).catch(() => {});
}

export default async function setup() {
  const connectionString = process.env.MANGEKYO_TEST_DATABASE_URL;
  if (!connectionString?.trim()) {
    throw new Error('Set MANGEKYO_TEST_DATABASE_URL to a disposable PostgreSQL 18 database before running PG tests.');
  }
  const pool = new pg.Pool({ connectionString, max: 1, options: '-c synchronous_commit=off' });
  try {
    await dropPooledSchemas(pool);
    // Retrieval functions in every worker reference these extensions by schema.
    // Install once before a disposable worker schema becomes the search path.
    for (const name of ['vector', 'pg_trgm']) {
      await pool.query(`CREATE EXTENSION IF NOT EXISTS ${name} WITH SCHEMA public`).catch(() => {});
    }
  } finally {
    await pool.end();
  }
  return async () => {
    const cleanup = new pg.Pool({ connectionString, max: 1, options: '-c synchronous_commit=off' });
    try {
      await dropPooledSchemas(cleanup);
    } finally {
      await cleanup.end();
    }
  };
}
