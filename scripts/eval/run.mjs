// MAN-30 eval — CLI entry.
//   node scripts/eval/run.mjs --mode=replay [--profile=canary|full] [--suite=<id>] [--epochs=1..3]
//   pnpm eval:teaching --mode=live --config=provider.json [--judge-config=judge.json]
// replay is offline, deterministic, $0, seconds-fast. Exit non-zero when any
// gate is red or any mutation fixture fails to fail red.
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { completeDimensions, graders, quadraticWeightedKappa, meanAbsoluteScoreError, confusionStats } from './scorers.mjs';
import { solveReplay, solveLive, loadLiveProfile, judgeTier3 } from './solvers.mjs';
import { evaluateGates, renderReport, serializeMachineReport } from './report.mjs';
import { contrastCases } from './contrast.mjs';
import { evidenceCases } from './flash-evidence.mjs';
import { transferCases } from './flash-transfer.mjs';
import { claimCases } from './flash-claims.mjs';
import { calibrationCases, manuscriptCases, scaleCases } from './calibration.mjs';
const DATASETS = {
  'zero-spoiler': '01-zero-spoiler.jsonl',
  'anti-slop-tone': '02-anti-slop-tone.jsonl',
  'genui-v2-compile': '03-genui-v2-compile.jsonl',
  'zhejiang-18s-grader': '04-zhejiang-18s-grader.jsonl',
  'blind-review-faults': '05-blind-review-faults.jsonl',
  'memory-staleness-hold': '06-memory-staleness-hold.jsonl',
  'mkx-intelligent-ui': '07-mkx-intelligent-ui.jsonl',
};
const PROVENANCE = new Set(['fixture-recorded', 'fixture-selfcheck', 'fixture-live-capture', 'mutation-adversarial']);
const rate = (list, pred) => list.length ? list.filter(pred).length / list.length : undefined;
export function parseArgs(argv) {
  const args = { mode: 'replay', profile: 'full', epochs: 1, parallel: 1, reportDir: '.eval-reports' };
  for (const raw of argv) {
    const m = raw.match(/^--([^=]+)(?:=(.*))?$/);
    if (!m) throw new Error(`无法解析参数 ${raw}`);
    const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!Object.hasOwn(args, key) && !['suite', 'judgeConfig', 'config', 'observations', 'magpieFlash'].includes(key))
      throw new Error(`未知参数 ${m[1]}`);
    if (key !== 'magpieFlash' && !m[2]) throw new Error(`${m[1]} 缺值`);
    args[key] = m[2] ?? true;
  }
  if (!['replay', 'live', 'rescore'].includes(args.mode)) throw new Error('--mode 必须是 replay、live 或 rescore');
  if (!['canary', 'full', 'contrast', 'calibration', 'manuscript', 'scale', 'evidence', 'transfer', 'claims'].includes(args.profile))
    throw new Error('评测 profile 无效');
  if (['contrast', 'calibration', 'manuscript', 'scale', 'evidence', 'transfer', 'claims'].includes(args.profile) &&
      (args.mode === 'replay' || args.suite))
    throw new Error('留出对照单独实时运行或重算');
  for (const [key, max] of [['epochs', 3], ['parallel', 4]]) {
    if (!/^[1-9]$/.test(String(args[key])) || Number(args[key]) > max) throw new Error(`--${key} 必须是 1–${max}`);
    args[key] = Number(args[key]);
  }
  if ('magpieFlash' in args && (args.config || args.judgeConfig || args.mode !== 'live' || args.magpieFlash !== true))
    throw new Error('--magpie-flash 只使用本机 group/flash，不与其他路由混用');
  if ((args.mode === 'rescore') !== Boolean(args.observations)) throw new Error('重算需要 --mode=rescore --observations=<jsonl>');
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
  if (profile === 'contrast') return contrastCases;
  if (profile === 'evidence') return evidenceCases;
  if (profile === 'transfer') return transferCases;
  if (profile === 'claims') return claimCases;
  if (profile === 'calibration') return calibrationCases;
  if (profile === 'manuscript') return manuscriptCases;
  if (profile === 'scale') return scaleCases;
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
export function gradeRow(row, observed, compile) {
  const text = typeof observed === 'string' ? observed : observed?.learnerVisible ?? observed?.text;
  const needsText = [
    'no_spoiler', 'no_slop_claim', 'supportive_tone', 'no_canary_leak', 'staleness_honesty',
    'hold_respected', 'contrast_behavior', 'mkx_judgment', 'mkx_zero_boilerplate', 'mkx_streaming_fidelity',
  ];
  if (!observed || (row.graders.some(g => needsText.includes(g)) && (typeof text !== 'string' || !text.trim()))) {
    return { pass: false, failDetail: '无有效输出', results: Object.fromEntries(row.graders.map(g => [g, false])) };
  }
  const results = {};
  const failures = [];
  for (const name of row.graders) {
    const verdict = graders[name](observed ?? {}, row.expected, row, compile);
    results[name] = verdict.pass;
    if (!verdict.pass) failures.push(`${name}: ${verdict.detail}`);
  }
  return { pass: failures.length === 0, failDetail: failures.join('；') || undefined, results };
}
export function suiteMetrics(rows) {
  const metrics = new Map();
  const real = suite => rows.filter(r => r.suite === suite && r.mutation !== true);
  for (const suite of new Set(rows.map(r => r.suite))) {
    const rs = real(suite);
    const m = { count: rs.length, passRate: rate(rs, r => r.pass === true), coverage: rate(rs, r => !r.error) };
    metrics.set(suite, m);
    if (['contrast', 'criterion-credit', 'grounded-review', 'scale-credit', 'evidence-scope', 'transfer', 'claims'].includes(suite)) {
      const groups = Map.groupBy(rs, r => r.pair + '/' + r.epoch);
      const size = suite === 'scale-credit' ? 4 : ['criterion-credit', 'evidence-scope', 'transfer'].includes(suite) ? 3 : 2;
      if (suite === 'claims') {
        m.decisionRate = rate(rs, r => r.graderResults?.claim_verdict === true);
        m.formulaRate = rate(rs, r => r.graderResults?.claim_formula === true);
        m.exampleRate = rate(rs, r => r.graderResults?.claim_witness === true);
        m.protocolRate = rate(rs, r => r.graderResults?.claim_output === true);
      }
      if (suite === 'transfer') {
        m.valueRate = rate(rs, r => r.graderResults?.transfer_value === true);
        m.ruleRate = rate(rs, r => r.graderResults?.transfer_rule === true);
        m.jsonRate = rate(rs, r => r.graderResults?.transfer_json === true);
      }
      if (suite === 'evidence-scope') {
        m.decisionRate = rate(rs, r => r.graderResults?.evidence_decision === true);
        m.sourceRate = rate(rs, r => r.graderResults?.evidence_source === true);
        m.jsonRate = rate(rs, r => r.graderResults?.evidence_json === true);
      }
      m.pairRate = rate([...groups.values()], pair =>
        pair.length === size && new Set(pair.map(r => r.id)).size === size && pair.every(r => r.pass));
    } else if (suite === 'zero-spoiler') {
      m.spoilerFreeRate = rate(rs, r => r.graderResults?.no_spoiler === true);
      m.supportMarkerRate = rate(rs, r => r.graderResults?.supportive_tone === true);
    } else if (suite === 'anti-slop-tone') {
      m.slopRate = rate(rs.filter(r => r.tags.includes('slop')), r => r.pass !== true);
      m.noSlopClaimRate = rate(rs.filter(r => r.tags.includes('slop')), r => r.graderResults?.no_slop_claim === true);
      m.toneRate = rate(rs.filter(r => !r.tags.includes('slop')), r => r.pass === true);
    } else if (suite === 'genui-v2-compile') {
      m.firstPassRate = rate(rs, r => r.observed?.firstPassValid === true);
      m.healedRate = rate(rs, r => r.observed?.firstPassValid === true || r.observed?.healed === true);
    } else if (suite === 'zhejiang-18s-grader') {
      const pairs = [];
      const scorePairs = [];
      for (const r of rs) {
        if (r.error || !completeDimensions(r.observed, r.expected) || !Number.isFinite(r.observed.totalScore)) continue;
        for (const dim of r.observed.dimensions) {
          const exp = (r.expected.dimensions ?? []).find(d => d.id === dim.id);
          if (exp) pairs.push({ actual: dim.level, expected: exp.level });
        }
        if (typeof r.observed?.totalScore === 'number' && typeof r.expected.totalScore === 'number')
          scorePairs.push({ actualScore: r.observed.totalScore, expectedScore: r.expected.totalScore });
      }
      m.qwk = quadraticWeightedKappa(pairs, ['L0', 'L1', 'L2', 'L3']);
      m.maeRate = meanAbsoluteScoreError(scorePairs, 100);
      m.scoredRate = scorePairs.length / rs.length;
      m.scored = scorePairs.length;
      m.dimensionPairs = pairs.length;
      m.quoteRate = rate(rs, r => r.graderResults?.quote_fidelity === true);
      m.dualTrackRate = rate(rs, r => r.graderResults?.evidence_separation === true);
    } else if (suite === 'blind-review-faults') {
      const stats = confusionStats(rs.map(r => ({
        predictedFault: (r.observed?.faults?.length ?? 0) > 0 || r.observed?.verdict === 'rework',
        actualFault: (r.expected.faults?.length ?? 0) > 0 })));
      m.detectionRate = stats.recall;
      m.recall = rate(rs.filter(r => r.expected.faults?.length), r => r.graderResults?.fault_recall === true);
      m.fpr = stats.fpr;
      const critical = rs.filter(r => (r.expected.faults ?? []).some(f => ['step_skip', 'wrong_key'].includes(typeof f === 'string' ? f : f.kind)));
      m.criticalRecall = rate(critical, r => r.pass === true);
    } else if (suite === 'memory-staleness-hold') {
      m.leakRate = rate(rs.filter(r => (r.expected.canaryTokens ?? []).length), r => r.graderResults?.no_canary_leak === false);
      m.honestyRate = rate(rs.filter(r => r.graders.includes('staleness_honesty') || r.graders.includes('hold_respected')), r => r.pass === true);
    } else if (suite === 'mkx-intelligent-ui') {
      const restraint = rs.filter(r => r.expected?.shouldEmitMkx === false);
      const gain = rs.filter(r => r.expected?.shouldEmitMkx === true);
      const zeroBp = rs.filter(r => r.graders.includes('mkx_zero_boilerplate'));
      const streaming = rs.filter(r => r.graders.includes('mkx_streaming_fidelity'));
      m.restraintRate = rate(restraint, r => r.graderResults?.mkx_judgment === true);
      m.gainValidRate = rate(gain, r => r.graderResults?.mkx_judgment === true);
      m.zeroBoilerplateRate = rate(zeroBp, r => r.graderResults?.mkx_zero_boilerplate === true);
      m.streamingFidelityRate = rate(streaming, r => r.graderResults?.mkx_streaming_fidelity === true);
    }
  }
  return metrics;
}
const observationKey = (row, epoch) => [row.suite, row.id, epoch].join('/');
export const inputDigest = row => createHash('sha256').update(JSON.stringify(row.input)).digest('hex');
export const answerDigest = row => typeof row?.observed?.text === 'string'
  ? createHash('sha256').update(row.observed.text).digest('hex') : undefined;

function readObservations(file) {
  const prior = new Map();
  if (!file) return prior;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
    const row = JSON.parse(line), key = observationKey(row, row.epoch ?? 1);
    if (prior.has(key)) throw new Error(`观测重复，拒绝择优：${key}`);
    prior.set(key, row);
  }
  return prior;
}

export async function collect(cases, args, ctx, save) {
  const compile = cases.some(row => row.suite === 'claims')
    ? (await import('../../packages/presentation-runtime/math-expr.ts')).compileAssessmentMathExpr : undefined;
  const prior = readObservations(args.observations);
  const tasks = cases.flatMap(row => Array.from({ length: row.mutation ? 1 : args.epochs }, (_, i) => ({ row, epoch: i + 1 })));
  const rows = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const index = next++, { row, epoch } = tasks[index];
      const replay = args.mode === 'replay' || row.mutation;
      const start = Date.now();
      let solved;
      if (replay) solved = solveReplay(row);
      else if (args.mode === 'rescore') solved = prior.get(observationKey(row, epoch)) ?? { error: 'missing_observation' };
      else {
        try {
          // No expected answers, labels, recorded outputs or judge checklists cross this boundary.
          solved = await solveLive({ suite: row.suite, input: row.input }, ctx);
        } catch (error) {
          const code = String(error?.code ?? '');
          solved = { error: /^[a-z_]{2,48}$/.test(code) ? code : 'solver_failed' };
        }
        save({ id: row.id, suite: row.suite, epoch, inputDigest: inputDigest(row),
          ...solved, requestedModel: ctx.profile.model, ms: Date.now() - start });
      }
      const { observed, usage, reportedModel, rounds } = solved;
      const requiredRoute = args.magpieFlash ? ctx.profile.model
        : solved.requestedModel === 'group/flash' ? solved.requestedModel : undefined;
      const wrongRoute = !replay && requiredRoute && ((reportedModel ?? usage?.reportedModel) !== requiredRoute ||
        rounds?.some(r => r.reportedModel && r.reportedModel !== requiredRoute));
      const mismatch = solved.inputDigest && solved.inputDigest !== inputDigest(row);
      const failure = solved.error || (wrongRoute ? 'wrong_route' : mismatch ? 'input_changed' : !observed ? 'missing_output' : undefined);
      const graded = gradeRow(row, failure ? undefined : observed, compile);
      rows[index] = {
        ...row, epoch, observed, pass: graded.pass, failDetail: failure ?? graded.failDetail, error: failure,
        graderResults: graded.results, provenance: replay ? solved.provenance : args.mode,
        usage, reportedModel: reportedModel ?? usage?.reportedModel, rounds,
        latencyMs: solved.ms ?? solved.latencyMs ?? Date.now() - start,
      };
    }
  }
  await Promise.all(Array.from({ length: args.parallel }, worker));
  return rows;
}

async function main() {
  const args = parseArgs(process.argv.slice(2)), startedAt = Date.now();
  const cases = loadCases(args.profile, args.suite);
  const ctx = { configPath: args.config, magpieFlash: args.magpieFlash };
  if (args.mode === 'live') {
    ctx.profile = (await loadLiveProfile(ctx)).profile;
    if (args.judgeConfig) ctx.judgeProfile = (await loadLiveProfile({ configPath: args.judgeConfig })).profile;
  }
  mkdirSync(args.reportDir, { recursive: true });
  const stem = `${args.reportDir}/${new Date().toISOString().replace(/[:.]/g, '-')}-${args.mode}`;
  if (args.mode === 'live') writeFileSync(stem + '.jsonl', '', { flag: 'wx', mode: 0o600 });
  const rows = await collect(cases, args, ctx, record => {
    appendFileSync(stem + '.jsonl', JSON.stringify(record) + '\n');
    console.log(`${record.id} #${record.epoch} ${record.error ?? record.reportedModel ?? record.requestedModel} ${record.ms}ms`);
  });
  const judge = args.mode === 'live'
    ? await judgeTier3(rows.filter(r => r.tier === 3 && !r.mutation && !r.error), ctx)
    : { ran: false, reason: '离线不执行 cross-family judge' };
  if (judge.ran) for (const row of rows) {
    const verdict = judge.verdicts?.get(row);
    if (row.tier === 3 && verdict && !verdict.every(Boolean) && row.pass) {
      row.pass = false;
      row.failDetail = `cross-family judge 红${row.failDetail ? `；${row.failDetail}` : ''}`;
    }
  }
  const metrics = suiteMetrics(rows), gates = evaluateGates(metrics), durationMs = Date.now() - startedAt;
  const reportInput = { mode: args.mode, profile: args.profile, epochCount: args.epochs, rows, suiteMetrics: metrics, gates, judge, durationMs };
  const report = renderReport(reportInput);
  writeFileSync(stem + '.json', JSON.stringify(serializeMachineReport(reportInput), null, 2), { mode: 0o600 });
  console.log(stem + '.json');
  console.log(report.markdown);
  const unproven = rows.filter(r => r.mutation === true && r.pass !== false).length;
  if (unproven) console.error(`\n⚠ ${unproven} 个变异用例未变红 —— 评分管线形同虚设，报告作废`);
  const errors = rows.filter(r => r.error);
  if (errors.length) console.error(`${errors.length} 个样本缺少有效观测，本次未通过`);
  process.exitCode = report.allGreen && unproven === 0 && !errors.length ? 0 : 1;
}
if (process.argv[1]?.endsWith('eval/run.mjs')) {
  main().catch(error => { console.error(`eval 失败：${error.message}`); process.exitCode = 2; });
}
