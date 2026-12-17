import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

const current = new AsyncLocalStorage();
const clock = () => performance.now();
const control = new Set(['BEGIN', 'ROLLBACK', 'COMMIT', 'SET', 'SAVEPOINT', 'RELEASE']);
const lock = 'SELECT id FROM learners WHERE id = $1 FOR UPDATE';
const bytes = value => value == null ? 0 : Buffer.byteLength(JSON.stringify(value));
const r = n => Math.round(n * 100) / 100;

export function instrument(pool) {
  const wrappers = new WeakMap();
  return {
    async connect() {
      const start = clock();
      const client = await pool.connect();
      const m = current.getStore();
      if (m) m.stats.checkoutMs += clock() - start;
      if (wrappers.has(client)) return wrappers.get(client);
      let acquired;
      let baseline = 0;
      async function visited() {
        const { rows } = await client.query(`SELECT sum(seq_tup_read + idx_tup_fetch) AS n
          FROM pg_stat_xact_user_tables WHERE schemaname=current_schema()`);
        return Number(rows[0].n);
      }
      const wrapped = {
        release(broken) { acquired = undefined; client.release(broken); },
        async query(sql, args) {
          const ctx = current.getStore();
          if (!ctx) return client.query(sql, args);
          const { stats, templates } = ctx;
          const op = sql.trimStart().split(/\s+/, 1)[0].toUpperCase();
          stats.sql++;
          if (control.has(op)) stats.control++;
          else {
            stats.pg++;
            if (templates.has(sql)) stats.repeated++;
            templates.add(sql);
          }
          if (ctx.diagnostic && op === 'COMMIT') stats.visited += await visited() - baseline;
          const t = clock();
          const result = await client.query(sql, args);
          const duration = clock() - t;
          stats.pgMs += duration;
          if (ctx.diagnostic && op === 'BEGIN') baseline = await visited();
          if (sql === lock && acquired === undefined) {
            acquired = clock();
            stats.lockAcquireMs += duration;
          }
          if (acquired !== undefined && (op === 'COMMIT' || op === 'ROLLBACK')) {
            stats.lockHeldMs += clock() - acquired;
            acquired = undefined;
          }
          if (ctx.diagnostic && (op === 'SELECT' || op === 'WITH') && sql !== lock) {
            const entry = ctx.samples.get(sql) ?? { sql, args, ms: 0, calls: 0 };
            entry.ms += duration;
            entry.calls++;
            ctx.samples.set(sql, entry);
          }
          stats.returned += result.rows.length;
          if (ctx.diagnostic) {
            const command = result.command;
            const counters = stats.commands[command] ??= { count: 0, ms: 0 };
            counters.count++;
            counters.ms += duration;
            for (const row of result.rows) stats.payloadBytes += bytes(row.data) + bytes(row.value);
          }
          return result;
        },
      };
      wrappers.set(client, wrapped);
      return wrapped;
    },
  };
}

export async function measure(invoke, cpu, diagnostic = false) {
  const stats = { sql: 0, pg: 0, control: 0, repeated: 0, returned: 0, pgMs: 0, checkoutMs: 0,
    lockAcquireMs: 0, lockHeldMs: 0, ...(diagnostic && { visited: 0, payloadBytes: 0, commands: {} }) };
  const ctx = { stats, templates: new Set(), samples: new Map(), diagnostic };
  const py = cpu();
  const startCpu = process.cpuUsage();
  const start = clock();
  try {
    const result = await current.run(ctx, invoke);
    stats.responseBytes = bytes(result);
    const items = result?.questions ?? result?.items ?? result?.cards ?? result?.pages ?? result?.selections;
    if (Array.isArray(items)) stats.items = items.length;
  } catch (error) {
    stats.error = true;
    if (error?.code === '57014') stats.timeout = true;
    if (process.env.P0_DEBUG === 'synthetic' && !process.env.P0_REAL) console.error(error);
  }
  stats.ms = clock() - start;
  if (stats.ms >= 120000) stats.timeout = true;
  const usage = process.cpuUsage(startCpu);
  stats.cpuMs = (usage.user + usage.system) / 1000;
  const endPy = cpu();
  stats.pythonMs = py === null || endPy === null ? null : endPy - py;
  return { stats, samples: ctx.samples };
}

export function percentiles(rows) {
  const summary = {};
  for (const key of Object.keys(rows[0])) {
    const values = rows.map(row => row[key]).filter(Number.isFinite).sort((a, b) => a - b);
    if (values.length !== rows.length) continue;
    summary[key] = [0.5, 0.95, 0.99].map(p => r(values[Math.ceil(p * values.length) - 1]));
  }
  return summary;
}

// Plans stay in memory. Export only numeric counters and PostgreSQL operator names.
export async function explain(db, scope, samples) {
  const plans = [];
  for (const { sql, args, calls, ms } of [...samples.values()].sort((a, b) => b.ms - a.ms).slice(0, 3)) {
    let result;
    try {
      result = await db.snapshot(scope, tx => tx.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, args));
    } catch (error) {
      // A modifying CTE cannot run in REPEATABLE READ READ ONLY. Never retry it as a writer.
      if (error.code !== '25006') throw error;
      plans.push({ calls, totalMs: r(ms), readOnlyRejected: true });
      continue;
    }
    const plan = result.rows[0]['QUERY PLAN'][0].Plan;
    const operators = [];
    function visit(node) {
      operators.push([node['Node Type'], node['Actual Rows'], node['Actual Loops'], node['Rows Removed by Filter'] ?? 0]);
      for (const child of node.Plans ?? []) visit(child);
    }
    visit(plan);
    plans.push({ calls, totalMs: r(ms), hit: plan['Shared Hit Blocks'], read: plan['Shared Read Blocks'], operators });
  }
  return plans;
}
