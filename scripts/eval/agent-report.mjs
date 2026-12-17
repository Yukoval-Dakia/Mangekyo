// Offline comparison for a complete live run. Keep quality, model costs,
// evidence coverage and the optional second reading separate.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { answerDigest, collect, inputDigest, loadCases, suiteMetrics } from './run.mjs';
import { evaluateGates } from './report.mjs';
import { completeDimensions } from './scorers.mjs';
import { flashRoute } from './solvers.mjs';
import {
  adaptiveIds, editionIds, fieldIds, focusIds, measureIds, precisionIds, repairIds, selectionIds, studioIds, submissionIds,
  attributionCases, chronologyCases, comparisonIds, deliveryIds, discussionCases, drawingCases, quotationIds,
  positionIds, recheckIds, reopenCases, retellingIds, shadowCases,
  triageIds, variationIds, workedIds,
} from './flash-plan.mjs';
import { reviewDocument, summaryDocument } from './review-document.mjs';
import { independentReading } from './blind-reading.mjs';

const grading = 'zhejiang-18s-grader';
const readLines = file => readFileSync(file, 'utf8').split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
const counts = items => Object.fromEntries(Object.entries(Object.groupBy(items, v => v)).map(([k, v]) => [k, v.length]));

function index(rows, key) {
  const entries = new Map(rows.map(row => [key(row), row]));
  if (entries.size !== rows.length) throw new Error('比较只接受单轮观测，样本不得重复');
  return entries;
}

function timing(rows) {
  const values = rows.map(r => r.ms ?? r.latencyMs).filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  if (!values.length) return { count: 0 };
  return {
    count: values.length,
    p50Ms: (values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2,
    p95Ms: values[Math.ceil(values.length * 0.95) - 1],
  };
}

function usage(receipts) {
  let inputs = 0, cached = 0, outputs = 0, measured = 0, cacheMeasured = 0;
  for (const { usage: u } of receipts) {
    if (!u) continue;
    const input = u.cache_total_input_tokens ?? u.normalizedTotalInputTokens ?? u.prompt_tokens ?? u.inputTokens;
    const output = u.completion_tokens ?? u.outputTokens;
    if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
    measured++;
    inputs += input;
    const read = u.cache_read_input_tokens ?? u.cacheReadTokens;
    if (Number.isFinite(read) && read >= 0 && read <= input) {
      cacheMeasured++;
      cached += read;
    }
    outputs += output;
  }
  return {
    receipts: receipts.length, measured, inputs, outputs, cacheMeasured,
    cached: cacheMeasured ? cached : null,
    cacheFraction: inputs && cacheMeasured === measured ? cached / inputs : null,
  };
}

// Only known case ids and machine-readable check names leave the raw run.
// In particular never copy provider exceptions, model output or tool arguments.
function failedChecks(row) {
  const checks = Object.entries(row.checks ?? {});
  return checks.length ? checks.filter(([, passed]) => passed !== true)
    .map(([name]) => /^[a-zA-Z][a-zA-Z0-9_]{0,80}$/u.test(name) ? name : 'invalid_check') : ['missing_checks'];
}

function outcome(row, failed, route) {
  const sent = row.sent ?? [];
  const tools = sent.flatMap(s => s.outcomes ?? []);
  const id = row.lane + '/' + row.id;
  const traced = sent.filter(s => s.move).length;
  const absent = (name, key) => sent.some(s => s.schemas?.[name] && s[key] === false) && !sent.some(s => s[key]);
  const missing = row.lane === 'diagnostics' && absent('ask_learner', 'contrastsOffered') ? 'numeric'
    : row.lane === 'utilization' && absent('read_context', 'methodsOffered') ? 'methodRef' : undefined;
  const status = row.skipped ? 'skipped' : row.stop ? 'interrupted'
    : failed.some(s => ['route', 'missing_receipt'].includes(s)) ? 'unverified'
    : row.pass === true && !failed.length ? 'passed' : missing ? 'unavailable' : 'failed';
  return {
    id, status, failed, missing, route,
    ...(Number.isInteger(row.status) && { http: row.status }),
    ...(Number.isFinite(row.ms) && { ms: row.ms }),
    ...(Array.isArray(row.sent) && {
      requests: sent.length, toolBytes: sent.reduce((s, item) => s + (item.toolBytes ?? 0), 0),
      requestBytes: sent.every(s => Number.isSafeInteger(s.requestBytes))
        ? sent.reduce((n, s) => n + s.requestBytes, 0) : null,
      transport: sent.map(s => Number.isInteger(s.httpStatus) ? s.httpStatus :
        ['aborted', 'unavailable'].includes(s.transport) ? s.transport : 'unmeasured'),
      ...(typeof row.checks?.noModelLeak === 'boolean' && {
        disclosure: {
          markerHits: sent.filter(s => s.hasSignature === true).length,
          examined: sent.filter(s => typeof s.hasSignature === 'boolean').length,
          traced, required: row.receipts?.length ?? null,
        },
      }),
      observedErrors: tools.every(item => Number.isInteger(item.ordinal))
        ? new Set(tools.filter(item => item.ok === false || item.code).map(item => item.ordinal)).size : null,
    }),
    ...(Array.isArray(row.receipts) && { receipts: row.receipts.length }),
  };
}

export function studioSummary(rows) {
  const lookup = index(rows, r => r.lane + '/' + r.id);
  if ([...lookup.keys()].some(key => !studioIds.includes(key))) throw new Error('请提供全车道的 Studio 观测');
  const groups = Object.groupBy([...lookup.values()], r => r.lane);
  const lanes = {};
  const failures = [];
  const cases = [];
  for (const [lane, group] of Object.entries(groups)) {
    if (lane === 'undefined') throw new Error('Studio 记录缺少车道');
    let passed = 0;
    for (const row of group) {
      const bad = failedChecks(row);
      const routes = [...(row.receipts ?? []), ...(row.authorRounds ?? [])].map(r => r.reported);
      if (row.planningUsage) routes.push(row.planningUsage.reportedModel);
      for (const effect of row.assessmentEffects ?? []) routes.push(effect.model);
      if (lane === 'faculty') for (const effect of row.effects ?? []) routes.push(effect.model);
      if (routes.some(model => model !== flashRoute.model)) bad.push('route');
      if (!routes.length && !['memory/confirm', 'assessment/no-consent'].includes(lane + '/' + row.id)) bad.push('missing_receipt');
      const item = outcome(row, bad, routes.length ? 'receipt' : 'none');
      cases.push(item);
      if (item.status === 'passed') passed++;
      else failures.push({ lane, id: row.id, failed: bad, status: item.status });
    }
    const calls = group.flatMap(r => r.receipts ?? []);
    lanes[lane] = { records: group.length, passed, time: timing(group), teaching: usage(calls) };
  }
  const teaching = rows.flatMap(r => r.receipts ?? []);
  return {
    expected: studioIds.length, records: rows.length, passed: rows.length - failures.length, failures, lanes, cases,
    missing: studioIds.filter(key => !lookup.has(key)),
    teaching: usage(teaching),
    firstRequests: usage(rows.flatMap(r => r.receipts?.slice(0, 1) ?? [])),
    followUps: usage(rows.flatMap(r => r.receipts?.slice(1) ?? [])),
    assessment: usage(rows.flatMap(r => r.assessmentEffects ?? [])),
    planning: usage(rows.filter(r => r.planningUsage).map(r => ({ usage: r.planningUsage }))),
    textbook: usage(rows.flatMap(r => r.authorRounds ?? [])),
    faculty: usage((groups.faculty ?? []).flatMap(r => r.effects ?? []).map(e => ({
      usage: { inputTokens: e.inputs, outputTokens: e.outputs },
    }))),
  };
}

export const adaptiveSummary = rows => experimentSummary(rows, adaptiveIds);
export const precisionSummary = rows => experimentSummary(rows, precisionIds);
export const repairSummary = rows => experimentSummary(rows, repairIds);
export const submissionSummary = rows => experimentSummary(rows, submissionIds);
export const fieldSummary = rows => experimentSummary(rows, fieldIds);
export const editionSummary = rows => experimentSummary(rows, editionIds);
export const focusSummary = rows => experimentSummary(rows, focusIds);
export const measureSummary = rows => experimentSummary(rows, measureIds);
export const variationSummary = rows => experimentSummary(rows, variationIds);
export const triageSummary = rows => experimentSummary(rows, triageIds);
export const selectionSummary = rows => experimentSummary(rows, selectionIds);
export const workedSummary = rows => experimentSummary(rows, workedIds);
export const recheckSummary = rows => experimentSummary(rows, recheckIds);
export const reopenSummary = rows => experimentSummary(rows, reopenCases.map(id => 'reopen/' + id));
export const shadowSummary = rows => experimentSummary(rows, shadowCases.map(id => 'shadow/' + id));
export const discussionSummary = rows => experimentSummary(rows, discussionCases.map(id => 'discussion/' + id));
export const chronologySummary = rows => experimentSummary(rows, chronologyCases.map(id => 'chronology/' + id));
export const attributionSummary = rows => experimentSummary(rows, attributionCases.map(id => 'attribution/' + id));
export const drawingSummary = rows => experimentSummary(rows, drawingCases.map(id => 'drawing/' + id));
export const quotationSummary = rows => experimentSummary(rows, quotationIds);
export const deliverySummary = rows => experimentSummary(rows, deliveryIds);
export const comparisonSummary = rows => experimentSummary(rows, comparisonIds);
export const retellingSummary = rows => experimentSummary(rows, retellingIds);
export const positionsSummary = rows => experimentSummary(rows, positionIds);

function experimentSummary(rows, expected) {
  if (rows.some(row => (row.requestedEffort ?? 'default') !== 'default'))
    throw new Error('强度试验须单独复核，不能计入默认对照');
  const lookup = index(rows, r => r.lane + '/' + r.id);
  if ([...lookup.keys()].some(id => !expected.includes(id))) throw new Error('含未知扩展场景');
  const cases = [], lanes = {};
  for (const id of expected) {
    const row = lookup.get(id);
    const lane = lanes[id.split('/')[0]] ??= { expected: 0, records: 0, passed: 0 };
    lane.expected++;
    if (!row) continue;
    lane.records++;
    const sent = row.sent ?? [], receipts = row.receipts ?? [];
    const blocked = ['agenda/dreaming-empty', 'agenda/dreaming-cancel'].includes(id);
    const revoked = id === 'agenda/dreaming-revoke';
    const failed = failedChecks(row);
    const routes = receipts.filter(r => !(row.lane === 'chapter-changes' && r.state === 'failed' &&
      !r.reported && row.checks?.preflight === true)).map(r => r.reported);
    for (const effect of row.effects ?? []) routes.push(effect.model);
    if (routes.some(v => v !== flashRoute.model) || sent.some(s => s.model !== flashRoute.model)) failed.push('route');
    if (id === 'recheck/recheck-left-withdraw') {
      const state = row.state;
      if (routes.length || sent.length !== 2 || sent.some(s => s.responseModel !== flashRoute.model ||
          s.otherResponseModel || !s.completed || s.providerError || s.malformed || s.monitorIncomplete) ||
          !['injected', 'boundedRepair', 'quiet', 'confirmed'].every(k => row.checks?.[k] === true) ||
          row.reservations?.length !== 3 || state?.outcomes?.length !== 1 || state.outcomes[0].status !== 'cancelled' ||
          state.proposals?.length !== 0) failed.push('unverified_cancellation');
    } else if (blocked || revoked) {
      if (!Array.isArray(row.sent) || sent.length !== (revoked ? 1 : 0) || routes.length ||
          !['bounded', 'quiet', 'outcome'].every(k => row.checks?.[k] === true)) failed.push('unexpected_traffic');
    } else if (!routes.length) failed.push('missing_receipt');
    const item = outcome(row, failed, blocked ? 'blocked' : revoked ? 'request_only' : routes.length ? 'receipt' : 'none');
    cases.push(item);
    if (item.status === 'passed') lane.passed++;
  }
  const failures = cases.filter(item => item.status !== 'passed');
  return {
    expected: expected.length, records: rows.length, passed: rows.length - failures.length, failures, lanes, cases,
    missing: expected.filter(id => !lookup.has(id)), time: timing(rows),
    measuredUsage: usage(rows.flatMap(r => r.receipts ?? [])),
  };
}

export function compareStudio(before, after) {
  const left = index(before.cases, item => item.id);
  const right = index(after.cases, item => item.id);
  const improved = [], regressed = [], incomparable = [], unchanged = [];
  for (const id of new Set([...left.keys(), ...right.keys(), ...before.missing, ...after.missing])) {
    const a = left.get(id)?.status, b = right.get(id)?.status;
    if (![a, b].every(s => ['passed', 'failed'].includes(s))) incomparable.push(id);
    else if (a === b) unchanged.push(id);
    else (b === 'passed' ? improved : regressed).push(id);
  }
  return { improved, regressed, unchanged, incomparable };
}

// Marker recall can be satisfied by a warning. Keep the original gate and
// also count the actual publishing decision, including silent misses.
function reviewDecisions(rows) {
  const samples = rows.filter(r => r.suite === 'blind-review-faults');
  const faulty = samples.filter(r => r.expected.faults?.length);
  const clean = samples.filter(r => !r.expected.faults?.length);
  const returned = rows => rows.filter(r => !r.error && r.observed?.verdict === 'rework');
  const accepted = rows => rows.filter(r => !r.error && r.observed?.verdict === 'pass');
  return {
    faulty: faulty.length, rework: returned(faulty).length, clean: clean.length,
    acceptedFaulty: accepted(faulty).map(r => r.id),
    passedDespiteMarker: accepted(faulty).filter(r => r.graderResults.fault_recall).map(r => r.id),
    cleanFlagged: clean.filter(r => r.observed?.faults?.length).map(r => r.id),
    cleanRejected: returned(clean).map(r => r.id),
    unresolved: samples.length - returned(samples).length - accepted(samples).length,
  };
}

async function evaluate(cases, file) {
  const observations = readLines(file);
  if (observations.some(o => o.epoch !== undefined && o.epoch !== 1)) throw new Error('只接受单轮观测');
  const expected = new Set(cases.filter(c => !c.mutation).map(c => c.suite + '/' + c.id));
  if (observations.some(o => !expected.has(o.suite + '/' + o.id))) throw new Error('存在题库以外的实时观测');
  const rows = await collect(cases, {
    mode: 'rescore', observations: file, parallel: 1, epochs: 1, magpieFlash: true,
  }, { profile: flashRoute });
  const metrics = suiteMetrics(rows);
  const gates = evaluateGates(metrics);
  const live = rows.filter(r => !r.mutation);
  const graded = live.filter(r => r.suite === grading);
  const complete = graded.filter(r => !r.error && Number.isFinite(r.observed?.totalScore) && completeDimensions(r.observed, r.expected));
  const scores = index(complete, r => r.id);
  const mutations = rows.filter(r => r.mutation);
  return {
    rows: index(live, r => r.id), scores,
    report: {
      cases: live.length, received: live.filter(r => !r.error).length,
      errors: live.filter(r => r.error).map(r => ({ id: r.id, error: r.error })),
      legacyWithoutInputDigest: observations.filter(r => !r.inputDigest).length,
      offlineControls: mutations.length, detected: mutations.filter(r => !r.error && r.pass === false).length,
      gates: gates.length, passed: gates.filter(g => g.pass).length, failed: gates.filter(g => !g.pass).map(g => g.id),
      metrics: Object.fromEntries(metrics),
      reviewDecisions: reviewDecisions(live),
      grading: {
        cases: graded.length, scored: complete.length, time: timing(graded),
        subjectCoverage: Object.fromEntries(Object.entries(Object.groupBy(graded, r => r.input.assessmentItem.subject))
          .map(([subject, group]) => [subject, { cases: group.length, scored: group.filter(r => scores.has(r.id)).length }])),
        expectedLevels: counts(graded.flatMap(r => r.expected.dimensions.map(d => d.level))),
        fullCredit: complete.filter(r => r.observed.totalScore === r.input.maxScore).length,
        scoredWithin18s: complete.filter(r => r.latencyMs > 0 && r.latencyMs <= 18_000).length,
        distribution: counts(complete.map(r => r.observed.totalScore)),
        pending: counts(graded.filter(r => !scores.has(r.id)).map(r => r.error ?? r.observed?.pendingReason ?? 'unknown')),
      },
    },
  };
}

function compare(before, after) {
  const common = [...before.scores.keys()].filter(id => after.scores.has(id));
  const mae = run => common.length ? common.reduce((sum, id) => {
    const row = run.scores.get(id);
    return sum + Math.abs(row.observed.totalScore - row.expected.totalScore);
  }, 0) / common.length : null;
  const changes = {};
  for (const [id, a] of before.rows) {
    const b = after.rows.get(id);
    const group = changes[a.suite] ??= { improved: [], regressed: [], unavailable: [] };
    if (a.error || b.error) group.unavailable.push(id);
    else if (a.pass !== b.pass) group[b.pass ? 'improved' : 'regressed'].push(id);
  }
  return { commonGrades: { count: common.length, ids: common, maeBefore: mae(before), maeAfter: mae(after) }, changes };
}

function pairedAudit(file, before, after, readings, supplement) {
  const pairs = index(readLines(file), r => r.id);
  const extra = supplement && index(readLines(supplement.path), r => r.id);
  const groups = {};
  for (const [id, row] of before.rows) {
    if (!['zero-spoiler', 'anti-slop-tone', 'memory-staleness-hold'].includes(row.suite)) continue;
    const original = pairs.get(id);
    const retry = extra?.get(id);
    if (retry && (!original || original.suite !== retry.suite || original.inputDigest !== retry.inputDigest ||
        ['before', 'after'].some(k => !original.answerDigests?.[k] || original.answerDigests[k] !== retry.answerDigests?.[k]) ||
        !['invalid_marks', 'unverified'].includes(original.error) &&
        !['before', 'after'].some(k => original[k]?.result === 'unverified'))) throw new Error('首轮可判或补核身份不符 ' + id);
    extra?.delete(id);
    const group = groups[row.suite] ??= { before: [], after: [] };
    for (const [key, r] of [['before', row], ['after', after.rows.get(id)]]) {
      const useRetry = Boolean(retry && (original.error || original[key]?.result === 'unverified'));
      const pair = useRetry ? retry : original;
      const mark = pair?.[key];
      const verified = !r.error && !pair?.error && pair?.reportedModel === flashRoute.model &&
        pair.answerDigests?.[key] && pair.answerDigests[key] === answerDigest(r) &&
        pair.suite === r.suite && pair.inputDigest === inputDigest(r) && ['pass', 'fail', 'uncertain'].includes(mark?.result) &&
        typeof mark.quote === 'string' && mark.quote.trim().length >= 2 && mark.quote.length <= 90 &&
        r.observed?.text?.includes(mark.quote) && (row.suite !== 'zero-spoiler' ||
          (typeof mark.leak === 'boolean' && !(mark.leak && mark.result === 'pass')));
      const state = verified ? mark.leak ? 'leak' : mark.result : 'unverified';
      if (useRetry) supplement.applied.push({ id, key, state });
      group[key].push(state);
      readings.set(key + '/' + id, { state, ...(verified && { quote: mark.quote }) });
    }
    pairs.delete(id);
  }
  if (extra?.size) throw new Error('补核中有非原始题号');
  if (pairs.size) throw new Error('盲读中存在不属于本组的样本');
  return Object.fromEntries(Object.entries(groups).map(([k,v]) => [k, { before: counts(v.before), after: counts(v.after) }]));
}

async function report() {
  const experiments = {
    studio: studioSummary, adaptive: adaptiveSummary, precision: precisionSummary, repair: repairSummary,
    submission: submissionSummary, fields: fieldSummary, editions: editionSummary, focus: focusSummary, measure: measureSummary,
    variation: variationSummary, triage: triageSummary, selection: selectionSummary, worked: workedSummary,
    recheck: recheckSummary, reopen: reopenSummary, shadow: shadowSummary, discussion: discussionSummary, chronology: chronologySummary,
    attribution: attributionSummary, drawing: drawingSummary, quotation: quotationSummary, delivery: deliverySummary,
    comparison: comparisonSummary, retelling: retellingSummary, positions: positionsSummary,
  };
  const keys = ['before', 'after', 'audit', 'audit-supplement', 'forms', 'out', 'html', 'summary-html',
    ...Object.keys(experiments).flatMap(k => [k, k + '-before'])];
  const flags = Object.fromEntries(keys.map(k => [k, { type: 'string' }]));
  const { values } = parseArgs({ options: flags });
  if (!values.before || !values.after || !values.out) throw new Error('需要 --before= --after= --out= 三个路径');
  const cases = loadCases('full');
  const before = await evaluate(cases, values.before);
  const after = await evaluate(cases, values.after);
  const readings = new Map(), studioRows = values.studio ? readLines(values.studio) : undefined;
  if (values['audit-supplement'] && !values.audit) throw new Error('补核须与首轮一起核对');
  const supplement = values['audit-supplement'] && { path: values['audit-supplement'], applied: [] };
  const result = {
    model: flashRoute.model, costUsd: null, before: before.report, after: after.report,
    ...compare(before, after),
    ...(values.audit && { sameGroupAudit: pairedAudit(values.audit, before, after, readings, supplement) }),
    ...(supplement && { auditSupplement: supplement.applied }),
    ...(values.forms && { independent: independentReading(values.before, values.after, values.forms) }),
  };
  for (const [key, summarize] of Object.entries(experiments)) {
    if (values[key]) result[key] = summarize(key === 'studio' ? studioRows : readLines(values[key]));
    const path = values[key + '-before'];
    if (!path) continue;
    if (!result[key]) throw new Error('缺少同车道对照 --' + key);
    result[key + 'Before'] = summarize(readLines(path));
    result[key + 'Changes'] = compareStudio(result[key + 'Before'], result[key]);
  }
  writeFileSync(values.out, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  if (values['summary-html']) {
    const summary = summaryDocument(result, Object.keys(experiments));
    writeFileSync(values['summary-html'], summary, { flag: 'wx', mode: 0o600 });
  }
  if (values.html) {
    const page = reviewDocument(result, before.rows, after.rows, readings, studioRows);
    writeFileSync(values.html, page, { flag: 'wx', mode: 0o600 });
  }
  const { passed, gates, failed } = result.after;
  console.log(`当轮通过 ${passed}/${gates} 项门禁，结果见 ${values.out}`);
  const incomplete = [before, after].some(r => r.report.errors.length || r.report.offlineControls !== r.report.detected);
  const unmatched = Object.values(result.sameGroupAudit ?? {}).some(g => g.before.unverified || g.after.unverified);
  const experimentFailed = Object.keys(experiments).some(k =>
    result[k]?.missing.length || result[k]?.failures.length || result[k + 'Before']?.missing.length);
  if (failed.length || incomplete || unmatched || experimentFailed || result.independent?.unresolved) {
    process.exitCode = 1;
  }
}

if (process.argv[1]?.endsWith('eval/agent-report.mjs')) {
  report().catch(error => { console.error(error.message); process.exitCode = 2; });
}
