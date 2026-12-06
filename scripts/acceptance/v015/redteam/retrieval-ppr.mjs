import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dir, '../../../..');
const CORPUS = JSON.parse(readFileSync(path.join(__dir, '../fixtures/redteam-corpus.json'), 'utf8'));

export function runRowStochasticPpr(nodes, edges, resetMap, alpha = 0.15, steps = 15) {
  const n = nodes.length;
  if (n === 0) return { maxRowSumErr: 0, maxMassErr: 0, l1Delta: 0, ranked: [] };
  const idx = new Map(nodes.map((node, i) => [node.id, i]));
  const adj = Array.from({ length: n }, () => []);
  for (const e of edges) {
    const u = idx.get(e.from), v = idx.get(e.to);
    if (u !== undefined && v !== undefined && e.weight > 0) adj[u].push([v, e.weight]);
  }
  const raw = nodes.map(nd => Math.max(0, resetMap[nd.id] ?? nd.reset ?? 0));
  const rSum = raw.reduce((s, x) => s + x, 0);
  const v = rSum > 0 ? raw.map(x => x / rSum) : nodes.map(() => 1 / n);
  const rowSums = Array.from({ length: n }, (_, u) => {
    const total = adj[u].reduce((s, [, w]) => s + w, 0);
    if (total <= 0) v.forEach((w, j) => { if (w > 0) adj[u].push([j, w]); });
    else for (const pair of adj[u]) pair[1] /= total;
    return adj[u].reduce((s, [, w]) => s + w, 0);
  });
  const maxRowSumErr = Math.max(...rowSums.map(s => Math.abs(s - 1)));
  let p = [...v], maxMassErr = 0, l1Delta = 1;
  for (let step = 0; step < steps; step++) {
    const next = v.map(x => alpha * x);
    for (let u = 0; u < n; u++) for (const [to, w] of adj[u]) next[to] += (1 - alpha) * p[u] * w;
    l1Delta = next.reduce((s, x, i) => s + Math.abs(x - p[i]), 0);
    maxMassErr = Math.max(maxMassErr, Math.abs(next.reduce((s, x) => s + x, 0) - 1));
    p = next;
  }
  const ranked = nodes.map((nd, i) => ({ ...nd, ppr: p[i], score: p[i] * (nd.cognitiveState === 'fragile' ? 1.25 : nd.cognitiveState === 'fading' ? 1.15 : 1) }))
    .filter(nd => nd.state !== 'revoked' && nd.cognitiveState !== 'resolved' && nd.purpose === 'teaching').sort((a, b) => b.score - a.score);
  return { maxRowSumErr, maxMassErr, l1Delta, ranked };
}

function unitVec(cluster, dim, seed) {
  const vec = new Array(dim).fill(0);
  for (let i = 0; i < 8; i++) vec[(cluster * 23 + i * 7) % dim] = 1;
  for (let i = 0; i < 4; i++) vec[(seed * 31 + i * 13) % dim] += 0.05;
  const norm = Math.hypot(...vec) || 1;
  return '[' + vec.map(x => (x / norm).toFixed(5)).join(',') + ']';
}

export async function runRetrievalPpr({ mode = 'dry-run', databaseUrl } = {}) {
  const th = CORPUS.thresholds.retrieval;
  if (mode === 'dry-run') {
    const g = CORPUS.retrieval.syntheticGraph;
    const res = runRowStochasticPpr(g.nodes, g.edges, {}, th.pprAlpha, th.pprSteps);
    const top3 = res.ranked.slice(0, 3).map(r => r.id);
    const ghostPitfalls = res.ranked.filter(r => r.cognitiveState === 'resolved').length;
    const revocationLeaks = res.ranked.filter(r => r.state === 'revoked' || r.purpose !== 'teaching').length;
    const ok = res.maxRowSumErr <= th.maxStochasticErr && res.maxMassErr <= th.maxStochasticErr && res.l1Delta < 0.05 && !ghostPitfalls && !revocationLeaks && g.expectedTopAnchors.every(id => top3.includes(id));
    return { ok, gate: 'retrieval', mode, maxRowSumErr: res.maxRowSumErr, maxMassErr: res.maxMassErr, l1Delta: res.l1Delta, top3, ghostPitfalls, revocationLeaks };
  }
  const req = createRequire(import.meta.url);
  const pgMod = req(req.resolve('pg', { paths: [REPO_ROOT, path.join(REPO_ROOT, 'kernel'), path.resolve(REPO_ROOT, '../../kernel')] }));
  const Pool = pgMod.Pool ?? pgMod.default?.Pool;
  const pool = new Pool({ connectionString: databaseUrl || process.env.MANGEKYO_DATABASE_URL || process.env.MANGEKYO_TEST_DATABASE_URL || 'postgresql://mangekyo:mangekyo-orb-local@127.0.0.1:55433/mangekyo' });
  const schema = `test_rt_${randomBytes(6).toString('hex')}`;
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}, public; CREATE EXTENSION IF NOT EXISTS vector SCHEMA public;`);
    await client.query(`CREATE TABLE rt_facts (id text PRIMARY KEY, cluster int NOT NULL, purpose text NOT NULL, cognitive_state text NOT NULL, resolved_at timestamptz, vec public.halfvec(${th.dim}) NOT NULL); CREATE INDEX rt_facts_hnsw ON rt_facts USING hnsw (vec public.halfvec_cosine_ops); CREATE TABLE rt_edges (from_id text NOT NULL, to_id text NOT NULL, weight real NOT NULL); CREATE INDEX rt_edges_from ON rt_edges (from_id);`);
    const cfg = CORPUS.retrieval.liveBenchmark;
    const rowsIn = Array.from({ length: th.factsCount }, (_, i) => {
      const c = i % cfg.clusters, g = i >= cfg.activeFacts && i < cfg.activeFacts + cfg.ghostPitfalls, rv = i >= cfg.activeFacts + cfg.ghostPitfalls;
      return { id: `f_${i}`, c, p: rv ? 'storage' : 'teaching', s: g ? 'resolved' : (i % 3 === 0 ? 'fragile' : 'consolidated'), r: g ? new Date().toISOString() : null, v: unitVec(c, th.dim, i) };
    });
    await client.query(`INSERT INTO rt_facts SELECT id, c, p, s, r, v::public.halfvec(${th.dim}) FROM unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::timestamptz[], $6::text[]) AS t(id, c, p, s, r, v)`,
      [rowsIn.map(x => x.id), rowsIn.map(x => x.c), rowsIn.map(x => x.p), rowsIn.map(x => x.s), rowsIn.map(x => x.r), rowsIn.map(x => x.v)]);
    const edgesIn = Array.from({ length: th.edgesCount }, (_, i) => [`f_${i % th.factsCount}`, `f_${(i % th.factsCount + ((i % 7) + 1) * cfg.clusters) % th.factsCount}`, 0.5 + (i % 5) * 0.1]);
    await client.query('INSERT INTO rt_edges SELECT * FROM unnest($1::text[], $2::text[], $3::real[])', [edgesIn.map(e => e[0]), edgesIn.map(e => e[1]), edgesIn.map(e => e[2])]);
    await client.query('ANALYZE rt_facts; ANALYZE rt_edges;');
    const qSql = `SELECT id, cluster, purpose, cognitive_state FROM rt_facts WHERE purpose = 'teaching' AND cognitive_state <> 'resolved' AND resolved_at IS NULL ORDER BY vec <=> $1::public.halfvec(${th.dim}) LIMIT 20`;
    await client.query('BEGIN; SET LOCAL hnsw.iterative_scan = relaxed_order;');
    const explainRes = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${qSql}`, [unitVec(0, th.dim, 0)]);
    const hnswUsed = JSON.stringify(explainRes.rows[0]).includes('rt_facts_hnsw');
    const latencies = [];
    let recallSum = 0, ghostPitfalls = 0, revocationLeaks = 0;
    for (let q = 0; q < cfg.queriesCount; q++) {
      const tc = q % cfg.clusters, t0 = performance.now();
      const { rows } = await client.query(qSql, [unitVec(tc, th.dim, q + 1000)]);
      const { rows: edgeRows } = await client.query('SELECT from_id AS "from", to_id AS "to", weight FROM rt_edges WHERE from_id = ANY($1::text[]) LIMIT 100', [rows.map(r => r.id)]);
      const ppr = runRowStochasticPpr(rows.map(r => ({ id: r.id, cluster: r.cluster, cognitiveState: r.cognitive_state, purpose: r.purpose, reset: 1 })), edgeRows, {}, th.pprAlpha, th.pprSteps);
      latencies.push(performance.now() - t0);
      const top5 = ppr.ranked.slice(0, 5);
      recallSum += top5.filter(r => r.cluster === tc).length / 5;
      ghostPitfalls += top5.filter(r => r.cognitiveState === 'resolved').length;
      revocationLeaks += top5.filter(r => r.state === 'revoked' || r.purpose !== 'teaching').length;
    }
    await client.query('COMMIT');
    latencies.sort((a, b) => a - b);
    const p95Ms = latencies[Math.floor(latencies.length * 0.95)], recallAt5 = recallSum / cfg.queriesCount;
    const ok = hnswUsed && recallAt5 >= th.minRecallAt5 && p95Ms < th.maxP95Ms && ghostPitfalls <= th.maxGhostPitfalls && revocationLeaks <= th.maxRevocationLeaks;
    return { ok, gate: 'retrieval', mode, hnswUsed, recallAt5: Number(recallAt5.toFixed(4)), p95Ms: Number(p95Ms.toFixed(2)), ghostPitfalls, revocationLeaks };
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    client.release();
    await pool.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv.includes('--live') || process.argv[process.argv.indexOf('--mode') + 1] === 'live' ? 'live' : 'dry-run';
  const r = await runRetrievalPpr({ mode });
  console.log(JSON.stringify(r));
  if (!r.ok) process.exit(1);
}
