import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import { mock } from 'node:test';
import { cpus, totalmem } from 'node:os';
import { backfillCatalog } from '../../../kernel/src/projections/catalog.ts';
import { createPgDb } from '../../../kernel/src/db/pg.ts';
import { ensureLearningRetrieval } from '../../../kernel/src/retrieval-learning.ts';
import { applyKernelSchema } from '../../../kernel/src/schema.ts';
import { loadStudioTestModules } from '../../../runtime/host/companion/test/modules.ts';
import { openStudioTestConfig } from '../../../runtime/host/companion/test/fixtures/studio-config.ts';
import { asOf, inventory, scope, seed, seedProfile } from './profile.mjs';
import { remoteBoundary } from './scenarios.mjs';
import { cloneRestore, ledger } from './copy.mjs';
import { assemble } from './assembly.mjs';
import { background } from './load.mjs';
import { paths, pythonMeter } from './paths.mjs';
import { instrument, measure, percentiles, explain } from './meter.mjs';

const pg = createRequire(new URL('../../../kernel/package.json', import.meta.url))('pg');
const real = process.env.P0_REAL;
const tail = process.env.P0_TAIL ?? 'mixed';
assert(['checks', 'pages', 'notes', 'mixed'].includes(tail));
const replay = process.argv.includes('--reference');
const full = process.argv.includes('--standard');
const samples = full ? 200 : Number(process.env.P0_SAMPLES ?? 5);
const warm = full ? 20 : 1;
const rounds = full ? 3 : 1;
const sizes = real ? [0] : (process.env.P0_SIZES ?? '10000,50000,200000').split(',').map(Number);
const mode = process.env.P0_LOAD ?? (full && !real ? 'background' : 'idle');
const selected = process.env.P0_PATHS?.split(',');
assert(!selected || !full);
assert(!replay || !full && !selected && mode === 'idle');
assert(['idle', 'background', 'race'].includes(mode));
assert(!real || mode === 'idle' && !replay);
assert(real !== '');
assert(process.argv.slice(2).every(arg => ['--standard', '--reference'].includes(arg)));
const print = data => process.stdout.write(JSON.stringify(data) + '\n');
function connection() {
  try {
    return {
      url: new URL(process.env.P0_DATABASE_URL),
      anchors: real ? JSON.parse(process.env.P0_ANCHORS) : null,
    };
  } catch {
    throw Error('Invalid benchmark configuration');
  }
}
const { url, anchors } = connection();
assert(['127.0.0.1', '[::1]'].includes(url.hostname) && !url.search && !url.hash);
assert(['postgres:', 'postgresql:'].includes(url.protocol));
assert(Number.isSafeInteger(samples) && samples > 0);
assert.equal(process.env.TZ, 'Asia/Tokyo');
if (real) {
  assert(['D212', 'D219', 'synthetic-copy'].includes(real) && process.env.P0_APPROVED_COPY === 'yes');
  assert(!process.env.P0_DEBUG && process.env.P0_SCHEMA && url.pathname === '/p0_copy');
  for (const key of ['concept', 'paper', 'deck']) assert(/^[0-9A-HJKMNP-TV-Z]{26}$/.test(anchors[key]));
} else assert.equal(url.pathname, '/p0_synthetic');
const poolSize = 4;
let pool;
let copy;
const modules = await loadStudioTestModules('activity', 'content', 'plan', 'capture', 'companion', 'learner');
const config = openStudioTestConfig('p0-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' }, { intake: true });

async function measurePath(db, name, invoke, cpu) {
  let index = 0;
  let failures = 0;
  let timeouts = 0;
  async function run(diagnostic = false) {
    const result = await measure(() => invoke(index++), cpu, diagnostic);
    if (result.stats.error) failures++;
    if (result.stats.timeout) timeouts++;
    return result;
  }
  const cold = (await run()).stats;
  const series = [];
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < warm; i++) await run();
    const start = await db.query('SELECT pg_current_wal_insert_lsn() AS lsn');
    const rows = [];
    for (let i = 0; i < samples; i++) rows.push((await run()).stats);
    const delta = await db.query('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1) AS bytes', [start.rows[0].lsn]);
    series.push({ ...percentiles(rows), walBytes: Number(delta.rows[0].bytes) });
  }
  async function diagnose() {
    const result = await run(true);
    const plans = real ? [] : await explain(db, scope, result.samples);
    return { diagnostic: result.stats, plans };
  }
  // The first toggle grants teaching. Always diagnose both directions, ending storage-only.
  let grant;
  if (name === 'setTeaching') {
    if (index % 2 === 1) await run();
    grant = await diagnose();
  }
  const last = await diagnose();
  const worstP95 = Math.max(...series.map(round => round.ms[1]));
  const errorRate = failures / index;
  return { coldMs: Math.round(cold.ms), failures, timeouts, errorRate, series, worstP95, grant, ...last };
}

async function benchmark(size) {
  const schema = real ? process.env.P0_SCHEMA : 'p0_' + randomBytes(8).toString('hex');
  const db = createPgDb(instrument(pool), { schema });
  const python = pythonMeter();
  let stop;
  let host;
  let remote;
  let source;
  let before;
  if (!real) await pool.query('CREATE SCHEMA ' + schema);
  try {
    const started = performance.now();
    if (real) before = await ledger(db);
    else {
      await applyKernelSchema(db);
      await ensureLearningRetrieval(db);
      await db.query('INSERT INTO learners (id) VALUES ($1)', [scope.learner]);
      if (replay) {
        const { reference } = await import('./reference.mjs');
        print({ reference: await reference(db, modules) });
        return;
      }
      source = await seedProfile(db, modules, size, tail);
      const coverage = await backfillCatalog(db, scope);
      print({ coverage });
    }
    remote = remoteBoundary(db, modules[3], source);
    if (real) {
      const result = await db.query(`SELECT f.id FROM facts f JOIN fact_revs r
        ON (f.learner_id,f.id,f.current_rev)=(r.learner_id,r.fact_id,r.rev)
        WHERE f.learner_id=$1 AND f.type='capture.source' AND f.retracted_rev IS NULL
          AND r.data ? 'sourceSelectionId' AND 'storage'=ANY(f.purpose)
        ORDER BY f.id LIMIT 1`, [scope.learner]);
      source = result.rows[0]?.id;
    }
    if (source) print({ boundary: await remote.verify(source) });
    const profile = await inventory(db);
    if (!real) {
      assert.equal(profile.facts, size);
      assert.equal(profile.mistakes, size === 9401 ? 1504 : 1459);
      assert(profile.max_rev >= 20 && profile.held && profile.external_sources && profile.corrections);
      assert(profile.max_fanout >= 64 && profile.workbook_events >= 2 && profile.epoch_changed);
    }
    if (real) {
      assert(profile.tick != null && profile.facts > 0);
      const { rows } = await db.query(`SELECT id,type FROM facts
        WHERE learner_id=$1 AND id=ANY($2) AND retracted_rev IS NULL`, [scope.learner, Object.values(anchors)]);
      const types = new Map(rows.map(row => [row.id, row.type]));
      assert(types.get(anchors.paper) === 'activity.workbookPaper');
      assert(types.get(anchors.deck) === 'content.vocabDeck');
      assert(['content.asset', 'activity.workspaceEntry'].includes(types.get(anchors.concept)));
    }
    const label = real || size;
    print({ label, profile, setupMs: Math.round(performance.now() - started) });
    host = assemble(db, modules, python.host);
    const routes = paths(db, modules, python.host, anchors, host);
    if (!real && process.env.P0_DIFF === '1') routes['workbook/list'] = () => host.workbook.list();
    if (selected) {
      assert(selected.every(key => Object.hasOwn(routes, key)));
      if (selected.includes('reconcile') && !selected.includes('pocket-cheatsheet')) await routes['pocket-cheatsheet']();
    }
    if (mode !== 'idle') stop = background(db, modules, mode, routes['learner-context'], host.hooks);
    for (const [name, invoke] of Object.entries(routes)) {
      if (selected && !selected.includes(name)) continue;
      if (!real && process.env.P0_DIFF === '1') {
        const readOnly = ['iqdb/questions', 'textbooks?shelf=1', 'pre-submit-pitfalls', 'memory/overview', 'workbook/list', 'neighborhood'];
        assert(readOnly.includes(name));
        const bytes = JSON.stringify(await invoke());
        print({ path: name, digest: createHash('sha256').update(bytes).digest('hex'), bytes: Buffer.byteLength(bytes) });
      }
      const result = await measurePath(db, name, invoke, python.cpu);
      if (result.failures || result.timeouts) process.exitCode = 1;
      print({ label, name, ...result });
    }
  } finally {
    if (stop) {
      const load = await stop();
      print({ label: size, load });
      if (!load.completed || load.failures) process.exitCode = 1;
    }
    host?.stop();
    remote?.stop();
    await python.host.close();
    if (before) {
      assert.deepEqual(await ledger(db), before);
      print({ ledgerUnchanged: true });
    }
    if (!real) await pool.query('DROP SCHEMA ' + schema + ' CASCADE');
  }
}

try {
  mock.timers.enable({ apis: ['Date'], now: Date.parse(asOf) });
  globalThis.fetch = async () => { throw Error('offline'); };
  if (real) copy = await cloneRestore(pg, url);
  pool = new pg.Pool({
    connectionString: (copy?.url ?? url).href, max: poolSize, connectionTimeoutMillis: 120000,
    statement_timeout: 120000, options: '-c jit=off -c timezone=Asia/Tokyo',
  });
  const { rows: [pgInfo] } = await pool.query(`SELECT current_setting('server_version_num') AS pg,
    current_setting('shared_buffers') AS buffers, current_setting('jit') AS jit`);
  assert.equal(Math.floor(Number(pgInfo.pg) / 10000), 18);
  if (!real) {
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
    await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  }
  if (!replay) print({ seed, asOf, tail, mode, warm, samples, rounds, poolSize, node: process.version, pgInfo,
    cpu: cpus()[0].model, cores: cpus().length, memory: totalmem() });
  for (const size of replay ? [10000] : sizes) {
    assert(real || [9108, 9401, 10000, 50000, 200000].includes(size));
    await benchmark(size);
  }
} catch (error) {
  if (!real && process.env.P0_DEBUG) console.error(error);
  console.error('P0 setup or measurement failed');
  process.exitCode = 1;
} finally {
  mock.timers.reset();
  config.close();
  try {
    await pool?.end();
  } finally {
    await copy?.close();
  }
}
