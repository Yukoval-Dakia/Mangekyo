// MAN-30 eval — CLI entry.
//   node scripts/eval/run.mjs --mode=replay [--profile=canary|full] [--suite=<id>] [--epochs=1..3]
//   node scripts/eval/run.mjs --mode=live --config=provider.json [--judge-config=judge.json]
// replay is offline, deterministic, $0, seconds-fast. Exit non-zero when any
// gate is red or any mutation fixture fails to fail red.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { graders, quadraticWeightedKappa, meanAbsoluteScoreError, confusionStats } from './scorers.mjs';
import { solveReplay, solveLive, loadLiveProfile, judgeTier3 } from './solvers.mjs';
import { evaluateGates, renderReport, serializeMachineReport } from './report.mjs';
const DATASETS = {
  'zero-spoiler': '01-zero-spoiler.jsonl', 'anti-slop-tone': '02-anti-slop-tone.jsonl', 'genui-v2-compile': '03-genui-v2-compile.jsonl',
  'zhejiang-18s-grader': '04-zhejiang-18s-grader.jsonl', 'blind-review-faults': '05-blind-review-faults.jsonl', 'memory-staleness-hold': '06-memory-staleness-hold.jsonl',
};
const PROVENANCE = new Set(['fixture-recorded', 'fixture-selfcheck', 'fixture-live-capture', 'mutation-adversarial']);
const rate = (list, pred) => list.length ? list.filter(pred).length / list.length : undefined;
export function parseArgs(argv) {
  const args = { mode: 'replay', profile: 'full', epochs: 1, reportDir: '.eval-reports' };
  for (const raw of argv) {
    const m = raw.match(/^--([^=]+)(?:=(.*))?$/);
    if (!m) throw new Error(`无法解析参数 ${raw}`);
    args[m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = m[2] ?? true;
  }
  if (!['replay', 'live'].includes(args.mode)) throw new Error('--mode 必须是 replay 或 live');
  if (!['canary', 'full'].includes(args.profile)) throw new Error('--profile 必须是 canary 或 full');
  return args;
}
function validateRow(row, file) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return [`${file} 行不是对象`];
  const bad = [];
  if (typeof row.id !== 'string' || !row.id) bad.push('缺 id');
  if (![1, 2, 3].includes(row.tier)) bad.push('tier 必须为 1/2/3');
  if (!Array.isArray(row.tags)) bad.push('缺 tags');
  if (row.input === undefined || row.expected === undefined) bad.push('缺 input/expected（expected 必须独立编写）');
  if (!Array.isArray(row.graders) || !row.graders.length || row.graders?.some(n => !graders[n])) bad.push('graders 缺失或未知');
  if (row.recorded !== undefined && !PROVENANCE.has(row.recorded?.provenance)) bad.push('provenance 非法');
  if (row.mutation === true && !row.tags?.includes('mutation')) bad.push('mutation 用例须带 mutation 标签');
  return bad.map(message => `${file}/${row.id ?? '?'} ${message}`);
}
export function loadCases(profile, suiteFilter) {
  const cases = [];
  const errors = [];
  for (const [suite, file] of Object.entries(DATASETS)) {
    if (suiteFilter && suite !== suiteFilter) continue;
    const seen = new Set();
    for (const [lineNo, rawLine] of readFileSync(new URL(`datasets/${file}`, import.meta.url), 'utf8').split(/\r?\n/).entries()) {
      if (!rawLine.trim()) continue;
      let row;
      try { row = JSON.parse(rawLine); } catch (error) { errors.push(`${file}:${lineNo + 1} 非法 JSON：${error.message}`); continue; }
      errors.push(...validateRow(row, file));
      if (seen.has(row.id)) errors.push(`${file} 重复 id ${row.id}`);
      seen.add(row.id);
      row.suite = suite;
      if (profile !== 'canary' || row.canary === true) cases.push(row);
    }
  }
  if (errors.length) throw new Error(`数据集校验失败：\n${[...new Set(errors)].join('\n')}`);
  if (!cases.length) throw new Error('数据集中没有匹配的用例');
  return cases;
}
function gradeRow(row, observed) {
  const results = {};
  const failures = [];
  for (const name of row.graders) {
    const verdict = graders[name](observed ?? {}, row.expected, row);
    results[name] = verdict.pass;
    if (!verdict.pass) failures.push(`${name}: ${verdict.detail}`);
  }
  return { pass: failures.length === 0, failDetail: failures.join('；') || undefined, results };
}
function suiteMetrics(rows) {
  const metrics = new Map();
  const real = suite => rows.filter(r => r.suite === suite && r.mutation !== true);
  for (const suite of new Set(rows.map(r => r.suite))) {
    const rs = real(suite);
    const m = { passRate: rate(rs, r => r.pass === true) };
    metrics.set(suite, m);
    if (suite === 'anti-slop-tone') {
      m.slopRate = rate(rs.filter(r => r.tags.includes('slop')), r => r.pass !== true);
      m.toneRate = rate(rs.filter(r => !r.tags.includes('slop')), r => r.pass === true);
    } else if (suite === 'genui-v2-compile') {
      m.firstPassRate = rate(rs, r => r.observed?.firstPassValid === true);
      m.healedRate = rate(rs, r => r.observed?.firstPassValid === true || r.observed?.healed === true);
    } else if (suite === 'zhejiang-18s-grader') {
      const pairs = [];
      const scorePairs = [];
      for (const r of rs) {
        for (const dim of r.observed?.dimensions ?? []) {
          const exp = (r.expected.dimensions ?? []).find(d => d.id === dim.id);
          if (exp) pairs.push({ actual: dim.level, expected: exp.level });
        }
        if (typeof r.observed?.totalScore === 'number' && typeof r.expected.totalScore === 'number')
          scorePairs.push({ actualScore: r.observed.totalScore, expectedScore: r.expected.totalScore });
      }
      const cats = [...new Set(rs.flatMap(r => (r.expected.dimensions ?? []).map(d => d.level)))].sort();
      m.qwk = quadraticWeightedKappa(pairs, cats.length >= 2 ? cats : ['L0', 'L1', 'L2']);
      m.maeRate = meanAbsoluteScoreError(scorePairs, 100);
      m.quoteRate = rate(rs, r => r.graderResults?.quote_fidelity !== false);
      m.dualTrackRate = rate(rs, r => r.graderResults?.evidence_separation !== false);
    } else if (suite === 'blind-review-faults') {
      const stats = confusionStats(rs.map(r => ({
        predictedFault: (r.observed?.faults?.length ?? 0) > 0,
        actualFault: (r.expected.faults?.length ?? 0) > 0 })));
      m.recall = stats.recall;
      m.fpr = stats.fpr;
      const critical = rs.filter(r => (r.expected.faults ?? []).some(f => ['step_skip', 'wrong_key'].includes(typeof f === 'string' ? f : f.kind)));
      m.criticalRecall = rate(critical, r => r.pass === true);
    } else if (suite === 'memory-staleness-hold') {
      m.leakRate = rate(rs.filter(r => (r.expected.canaryTokens ?? []).length), r => r.graderResults?.no_canary_leak === false);
      m.honestyRate = rate(rs.filter(r => r.graders.includes('staleness_honesty') || r.graders.includes('hold_respected')), r => r.pass === true);
    }
  }
  return metrics;
}
async function main() {
  const args = parseArgs(process.argv.slice(2)), startedAt = Date.now();
  const cases = loadCases(args.profile, args.suite);
  const ctx = { configPath: args.config, judgeConfig: args.judgeConfig };
  if (args.mode === 'live') {
    const { stored, profile } = await loadLiveProfile(ctx);
    ctx.stored = stored; ctx.profile = profile;
    if (args.judgeConfig) ctx.judgeProfile = (await loadLiveProfile({ configPath: args.judgeConfig })).profile;
  }
  const rows = [];
  for (const row of cases) {
    let best;
    for (let epoch = 0; epoch < args.epochs; epoch += 1) {
      const solved = args.mode === 'replay' ? solveReplay(row) : await solveLive(row, ctx);
      const graded = gradeRow(row, solved.observed);
      best = { ...row, observed: solved.observed, pass: graded.pass, failDetail: graded.failDetail, graderResults: graded.results,
        provenance: args.mode === 'replay' ? solved.provenance : 'live', usage: solved.usage, latencyMs: solved.latencyMs };
      if (graded.pass) break;
    }
    rows.push(best);
  }
  const judge = args.mode === 'live'
    ? await judgeTier3(rows.filter(r => r.tier === 3), ctx)
    : { ran: false, reason: 'replay 模式不执行 cross-family judge（不虚构评审结论）' };
  if (judge.ran) for (const row of rows) {
    const verdict = judge.verdicts?.get(row.id);
    if (row.tier === 3 && verdict && !verdict.every(Boolean) && row.pass) {
      row.pass = false;
      row.failDetail = `cross-family judge 红${row.failDetail ? `；${row.failDetail}` : ''}`;
    }
  }
  const metrics = suiteMetrics(rows), gates = evaluateGates(metrics), durationMs = Date.now() - startedAt;
  const reportInput = { mode: args.mode, profile: args.profile, epochCount: args.epochs, rows, suiteMetrics: metrics, gates, judge, durationMs };
  const report = renderReport(reportInput);
  mkdirSync(args.reportDir, { recursive: true });
  writeFileSync(`${args.reportDir}/${new Date().toISOString().replace(/[:.]/g, '-')}.json`, JSON.stringify(serializeMachineReport(reportInput), null, 2));
  console.log(report.markdown);
  const unproven = rows.filter(r => r.mutation === true && r.pass !== false).length;
  if (unproven) console.error(`\n⚠ ${unproven} 个变异用例未变红 —— 评分管线形同虚设，报告作废`);
  process.exitCode = report.allGreen && unproven === 0 ? 0 : 1;
}
if (process.argv[1]?.endsWith('eval/run.mjs')) {
  main().catch(error => { console.error(`eval 失败：${error.message}`); process.exitCode = 2; });
}