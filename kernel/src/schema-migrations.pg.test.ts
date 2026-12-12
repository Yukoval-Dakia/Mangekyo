import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { kernelMigrationCount } from '../../scripts/release/migration-count.mjs';
import { testDatabaseUrl } from '../test/learner-database.ts';
import { createPgDb } from './db/pg.ts';
import type { Db } from './db/types.ts';
import { applyKernelSchema, kernelSchemaStatements } from './schema.ts';

const suite = testDatabaseUrl ? describe : describe.skip;
const schemaSource = readFileSync(fileURLToPath(new URL('./schema.ts', import.meta.url)), 'utf8');

async function scratchSchema(pool: pg.Pool, label: string) {
  const schema = `${label}_${randomBytes(5).toString('hex')}`;
  const db = createPgDb(pool, { schema });
  await db.query(`CREATE SCHEMA ${schema}`);
  return { schema, db };
}

async function catalog(db: Db, schema: string) {
  const rows = async (sql: string) => (await db.query<Record<string, unknown>>(sql, [schema])).rows;
  const normalize = <T>(value: T): T => JSON.parse(JSON.stringify(value).split(schema).join('<schema>')) as T;

  const tables = await rows(`
    SELECT c.relname AS table_name, c.relkind::text AS kind, a.attnum, a.attname,
           format_type(a.atttypid, a.atttypmod) AS data_type, a.attnotnull,
           pg_get_expr(d.adbin, d.adrelid) AS default_expr
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY c.relname, a.attnum`);
  const constraints = await rows(`
    SELECT c.relname AS table_name, con.conname, con.contype::text AS kind,
           pg_get_constraintdef(con.oid) AS definition
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1
    ORDER BY c.relname, con.conname`);
  const indexes = await rows(`
    SELECT tablename AS table_name, indexname, indexdef AS definition
    FROM pg_indexes WHERE schemaname = $1 ORDER BY tablename, indexname`);
  const triggers = await rows(`
    SELECT c.relname AS table_name, t.tgname, pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND NOT t.tgisinternal
    ORDER BY c.relname, t.tgname`);
  const functions = await rows(`
    SELECT p.proname, pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = $1
    ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)`);
  const views = await rows(`
    SELECT c.relname AS view_name, c.relkind::text AS kind, pg_get_viewdef(c.oid, true) AS definition
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relkind IN ('v', 'm')
    ORDER BY c.relname`);
  const enums = await rows(`
    SELECT t.typname, e.enumlabel, e.enumsortorder
    FROM pg_type t
    JOIN pg_enum e ON e.enumtypid = t.oid
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = $1
    ORDER BY t.typname, e.enumsortorder`);
  const sequences = await rows(`
    SELECT sequencename, start_value, min_value, max_value, increment_by, cycle, cache_size
    FROM pg_sequences WHERE schemaname = $1 ORDER BY sequencename`);

  return normalize({ tables, constraints, indexes, triggers, functions, views, enums, sequences });
}

suite('kernel schema migrations', () => {
  const pool = new pg.Pool({ connectionString: testDatabaseUrl, max: 2 });
  const schemas: string[] = [];

  afterAll(async () => {
    for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await pool.end().catch(() => {});
  });

  it('keeps installed retrieval extensions outside disposable test schemas', async () => {
    const { schema, db } = await scratchSchema(pool, 'schema_extensions');
    schemas.push(schema);
    await applyKernelSchema(db);
    const temporary = await db.query(
      `SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
        WHERE e.extname IN ('pg_trgm', 'vector') AND (n.nspname = $1 OR n.nspname LIKE 'test_pool_%')`,
      [schema],
    );
    expect(temporary.rows).toEqual([]);
  });

  it('records contiguous migration versions and the release counter matches them', async () => {
    const { schema, db } = await scratchSchema(pool, 'schema_count');
    schemas.push(schema);
    await applyKernelSchema(db);
    const versions = await db.query<{ version: number; ordinal: number }>(
      'SELECT version, row_number() OVER (ORDER BY version)::int AS ordinal FROM kernel_schema_migrations ORDER BY version',
    );
    const expected = kernelMigrationCount(schemaSource);
    expect(expected).toBeGreaterThan(0);
    expect(versions.rows).toEqual(Array.from({ length: expected }, (_, index) => ({ version: index + 1, ordinal: index + 1 })));
  }, 120_000);

  it('upgrades a pre-migration v1 database to the exact schema of a fresh database', async () => {
    const fresh = await scratchSchema(pool, 'schema_fresh');
    schemas.push(fresh.schema);
    const legacy = await scratchSchema(pool, 'schema_legacy');
    schemas.push(legacy.schema);

    for (const statement of kernelSchemaStatements) await legacy.db.query(statement);
    await Promise.all([applyKernelSchema(fresh.db), applyKernelSchema(legacy.db)]);

    const [freshCatalog, upgradedCatalog] = await Promise.all([catalog(fresh.db, fresh.schema), catalog(legacy.db, legacy.schema)]);
    expect(upgradedCatalog).toEqual(freshCatalog);

    // Data-only migration bookkeeping should land on the same version in both paths.
    const versions = async (db: Db) =>
      (
        await db.query<{ max: number; count: number }>(
          'SELECT max(version)::int AS max, count(*)::int AS count FROM kernel_schema_migrations',
        )
      ).rows;
    expect(await versions(legacy.db)).toEqual(await versions(fresh.db));
  }, 180_000);
});
