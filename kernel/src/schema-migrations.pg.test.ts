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
import { backfillCatalog } from './projections/catalog.ts';
import { catalogEdges, catalogEvidence, catalogObjects, catalogParts, seedLegacyV24Catalog } from '../test/legacy-catalog-fixture.ts';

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

  it('preserves v24 data, fences unknown history and captures the next authorization transition', async () => {
    const { db, schema } = await scratchSchema(pool, 'schema_v24');
    schemas.push(schema);
    // Seed at the real v24 boundary without duplicating the old schema or exposing a partial migration API.
    await db.query('CREATE TABLE kernel_schema_migrations (version integer PRIMARY KEY CHECK (version > 0))');
    await db.query(`CREATE FUNCTION seed_v24() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO learners(id,clock) VALUES('legacy',4),('empty',0);
        INSERT INTO facts(learner_id,id,type,current_rev,access_epoch,created_tick,changed_tick)
          VALUES('legacy','old','note.entry',1,5,4,4);
        INSERT INTO fact_revs(learner_id,fact_id,rev,data,purpose,sticky,kind,author,command_id,tick)
          VALUES('legacy','old',1,'{"text":"original"}','{storage}',false,'value','learner','first',4);
        RETURN NULL;
      END $$`);
    await db.query(`CREATE TRIGGER seed_legacy AFTER INSERT ON kernel_schema_migrations
      FOR EACH ROW WHEN (NEW.version=24) EXECUTE FUNCTION seed_v24()`);
    await applyKernelSchema(db);
    expect((await db.query('SELECT learner_id,tick,change_kind FROM change_set')).rows).toEqual([
      { learner_id: 'legacy', tick: '4', change_kind: 'gap' },
    ]);
    await db.schemaTransaction(async tx => {
      await tx.query("UPDATE learners SET clock=5 WHERE id='legacy'");
      await tx.query("UPDATE facts SET current_rev=2,access_epoch=6,purpose='{teaching}',changed_tick=5 WHERE learner_id='legacy'");
      await tx.query(`INSERT INTO fact_revs(learner_id,fact_id,rev,data,purpose,sticky,kind,author,command_id,tick,write_kind)
        SELECT learner_id,fact_id,2,data,'{teaching}',sticky,kind,author,'second',5,'set_purpose' FROM fact_revs`);
    });
    await db.query("SELECT rebuild_shadow(learner_id,id,generation) FROM work WHERE family='projection'");
    const events = await db.query('SELECT change_kind,old_epoch,new_epoch FROM change_set WHERE build_id=2 ORDER BY tick,ordinal');
    expect(events.rows).toMatchObject([
      { change_kind: 'gap' }, { change_kind: 'revoke', old_epoch: '5', new_epoch: '6' }, { change_kind: 'grant' },
    ]);
    expect((await db.query('SELECT object_id,current_rev,access_epoch FROM object_head')).rows).toEqual([
      { object_id: 'old', current_rev: 2, access_epoch: '6' },
    ]);
  });

  it('upgrades a populated v25 database without advancing projection authority watermarks', async () => {
    const { db, schema } = await scratchSchema(pool, 'schema_v25');
    schemas.push(schema);
    await db.query('CREATE TABLE kernel_schema_migrations (version integer PRIMARY KEY CHECK (version > 0))');
    await db.query(`CREATE FUNCTION seed_v25() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO learners(id,clock,shadow_build,auth_changed_tick) VALUES('legacy',5,1,5);
        INSERT INTO tombstones(learner_id,id,kind,generation) VALUES('legacy','gone','fact',3);
        INSERT INTO facts(learner_id,id,type,current_rev,access_epoch,purpose,retracted_rev,created_tick,changed_tick)
          VALUES('legacy','old','note.entry',1,0,'{storage}',NULL,5,5),
            ('legacy','retired','note.entry',1,0,'{storage}',1,5,5);
        INSERT INTO fact_revs(learner_id,fact_id,rev,data,purpose,sticky,kind,author,command_id,tick,write_kind)
          VALUES('legacy','old',1,'{"text":"kept","basis":[{"id":"gone","rev":1,"epoch":"0"},{"id":"kept","rev":1,"epoch":"0"}]}','{storage}',false,'value','learner','first',5,'create'),
            ('legacy','retired',1,'{"text":"retired","basis":[{"id":"kept","rev":1,"epoch":"0"}]}','{storage}',false,'value','learner','first',5,'create');
        INSERT INTO derivations(learner_id,id,slot_type,slot_key,deriver,scope_keys,value,lifecycle,freshness,
          gather_tick,effective_tick,manifest,is_shadow)
          VALUES('legacy','derived','note.entry','k','note/v1','{}'::jsonb,'{"kind":"value","value":1}','effective',
            'current',5,5,'{"version":1,"learner":"legacy","purpose":"storage","gatherTick":5,"inputs":[{"kind":"fact","id":"old","rev":1,"accessEpoch":"0","mode":"following"}]}'::jsonb,false);
        INSERT INTO slot_state(learner_id,slot_type,slot_key,current_id,changed_tick,scope_keys,evidence_eligible)
          VALUES('legacy','note.entry','k','derived',5,'{}'::jsonb,true);
        RETURN NULL;
      END $$`);
    await db.query(`CREATE TRIGGER seed_legacy AFTER INSERT ON kernel_schema_migrations
      FOR EACH ROW WHEN (NEW.version=25) EXECUTE FUNCTION seed_v25()`);
    await applyKernelSchema(db);
    expect((await db.query(`SELECT output_kind, input_kind, input_key, role FROM dependency
      WHERE learner_id='legacy' AND output_key='derived' ORDER BY role`)).rows).toEqual([
      { output_kind: 'derivation', input_kind: 'fact', input_key: 'old', role: 'access' },
      { output_kind: 'derivation', input_kind: 'fact', input_key: 'old', role: 'evidence' },
    ]);
    expect((await db.query(`SELECT lifecycle, freshness, validated_auth_tick::text FROM projection_head
      WHERE learner_id='legacy' AND derivation_id='derived'`)).rows).toEqual([
      { lifecycle: 'effective', freshness: 'current', validated_auth_tick: '0' },
    ]);
    expect((await db.query(`SELECT output_key, input_key FROM dependency
      WHERE learner_id='legacy' AND output_kind='fact'`)).rows).toEqual([{ output_key: 'old', input_key: 'kept' }]);
    expect((await db.query(`SELECT count(*)::int AS n FROM dependency
      WHERE learner_id='legacy' AND (input_key IN ('gone','retired') OR output_key IN ('gone','retired'))`)).rows)
      .toEqual([{ n: 0 }]);
    expect((await db.query(`SELECT count(*)::int AS n FROM kernel_schema_migrations`)).rows).toEqual([{ n: 26 }]);
  });

  it('reconstructs legacy catalog epochs and skips erased edges without hiding live hosts', async () => {
    const { db, schema } = await scratchSchema(pool, 'schema_v24_catalog');
    schemas.push(schema);
    const ids = await seedLegacyV24Catalog(db);
    const coverage = await backfillCatalog(db, { learner: ids.legacy });
    expect(coverage?.filter(row => ['activity.workbookAttempt', 'activity.workbookPaper'].includes(row.type))).toEqual([{ type: 'activity.workbookAttempt', total: 2, gaps: 0 }, { type: 'activity.workbookPaper', total: 2, gaps: 0 }]);
    expect(await catalogObjects(db, ids.legacy, 'content.textbookPage')).toMatchObject({ items: [], catalog: { coverage: 'pending' } });
    expect(await catalogObjects(db, ids.legacy, 'activity.workbookAttempt')).toMatchObject({ items: [{}, {}], catalog: { coverage: 'complete' } });
    expect((await catalogEvidence(db, ids.legacy, 'activity.workbookAttempt', ids.live)).catalog).toMatchObject({ coverage: 'complete', entries: expect.arrayContaining([expect.objectContaining({ event: expect.objectContaining({ itemId: 'q2', conceptId: ids.live }) })]) });
    expect((await catalogEdges(db, ids.legacy, 'activity.workbookPaper', ids.paperErased)).catalog?.entries.map(entry => entry.edge?.to.id)).toEqual([ids.live]);
    expect((await catalogParts(db, ids.legacy, 'content.asset', ids.edited, 1)).catalog?.entries.map(entry => entry.part?.id)).toEqual(['old']);
    expect((await catalogParts(db, ids.legacy, 'content.asset', ids.restricted, 1)).catalog).toMatchObject({ coverage: 'complete', entries: [] });
    expect((await catalogParts(db, ids.legacy, 'content.asset', ids.ambiguous, 1)).catalog?.coverage).toBe('pending');
    expect(await catalogObjects(db, ids.legacy, 'content.knowledgeEdge')).toMatchObject({ items: [], catalog: { coverage: 'pending' } });
    expect((await db.query(`SELECT object_rev,access_epoch::text FROM object_part WHERE learner_id=$1 AND object_id=$2 ORDER BY object_rev`, [ids.legacy, ids.restricted])).rows).toEqual([{ object_rev: 1, access_epoch: '0' }, { object_rev: 2, access_epoch: '1' }, { object_rev: 3, access_epoch: '2' }]);
    for (const table of ['object_edge', 'evidence_event']) expect(JSON.stringify((await db.query(`SELECT * FROM ${table} WHERE learner_id=$1`, [ids.legacy])).rows)).not.toContain(ids.erased);
  });

  it('upgrades a pre-migration v1 database to the exact schema of a fresh database', async () => {
    const fresh = await scratchSchema(pool, 'schema_fresh');
    schemas.push(fresh.schema);
    const legacy = await scratchSchema(pool, 'schema_legacy');
    schemas.push(legacy.schema);

    for (const statement of kernelSchemaStatements) await legacy.db.query(statement);
    await Promise.all([applyKernelSchema(fresh.db), applyKernelSchema(legacy.db)]);

    const [freshCatalog, upgradedCatalog] = await Promise.all([catalog(fresh.db, fresh.schema), catalog(legacy.db, legacy.schema)]);
    expect(upgradedCatalog).toEqual(freshCatalog);

    // Neither path may install extensions into a disposable schema.
    const temporary = await fresh.db.query(
      `SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
        WHERE e.extname IN ('pg_trgm', 'vector') AND (n.nspname IN ($1, $2) OR n.nspname LIKE 'test_pool_%')`,
      [fresh.schema, legacy.schema],
    );
    expect(temporary.rows).toEqual([]);

    const count = kernelMigrationCount(schemaSource);
    expect(count).toBeGreaterThan(0);
    const expected = Array.from({ length: count }, (_, index) => index + 1);
    for (const { db } of [fresh, legacy]) {
      const versions = await db.query<{ version: number }>('SELECT version FROM kernel_schema_migrations ORDER BY version');
      expect(versions.rows.map(row => row.version)).toEqual(expected);
    }
  }, 180_000);
});
