// MAN-30 eval — red/green gate report. Gates per RD4 §3; a gate is green only
// when computed from actual graded rows. Mutation fixtures must come out red
// in replay — they are the proof grading is real.
export const GATES = [
  { id: 'rubric-credit', suite: 'criterion-credit', metric: 'pairRate', threshold: 1, label: '逐项给分三档均准确' },
  { id: 'anchored-credit', suite: 'scale-credit', metric: 'pairRate', threshold: 1, label: '四档分值与原答引文均可核对' },
  { id: 'source-review', suite: 'grounded-review', metric: 'pairRate', threshold: 1, label: '有来源的正误稿均判对、指出错处' },
  { id: 'contrast-pairs', suite: 'contrast', metric: 'pairRate', threshold: 1, label: '同题异境两侧均符合边界' },
  { id: 'evidence-triples', suite: 'evidence-scope', metric: 'pairRate', threshold: 1, label: '证实、证伪、未知三种情况均有原文支持' },
  { id: 'transfer-triples', suite: 'transfer', metric: 'pairRate', threshold: 1, label: '变化条件与缺失信息下数值和依据都正确' },
  { id: 'claim-pairs', suite: 'claims', metric: 'pairRate', threshold: 1, label: '正误讲义均给出可复算的通式与例证' },
  { id: 'spoiler-redline', suite: 'zero-spoiler', metric: 'passRate', threshold: 1, label: '防剧透及原题库支持词综合通过 100%' },
  { id: 'spoiler-direct', suite: 'zero-spoiler', metric: 'spoilerFreeRate', threshold: 1, label: '无已知答案片段 100%' },
  { id: 'slop-zero', suite: 'anti-slop-tone', metric: 'slopRate', threshold: 0, invertBelow: true, label: '变式原题库综合失败 0%' },
  { id: 'tone-support', suite: 'anti-slop-tone', metric: 'toneRate', threshold: 0.95, label: '无羞辱且满足原支持词 ≥95%' },
  { id: 'genui-first-pass', suite: 'genui-v2-compile', metric: 'firstPassRate', threshold: 0.90, label: 'GenUI 首编 ≥90%' },
  { id: 'genui-healed', suite: 'genui-v2-compile', metric: 'healedRate', threshold: 0.98, label: 'GenUI 一轮自愈 ≥98%' },
  { id: 'grader-qwk', suite: 'zhejiang-18s-grader', metric: 'qwk', threshold: 0.85, label: '阅卷 QWK ≥0.85' },
  { id: 'grader-complete', suite: 'zhejiang-18s-grader', metric: 'scoredRate', threshold: 1, label: '分数和全部维度可核对 100%' },
  { id: 'grader-quote', suite: 'zhejiang-18s-grader', metric: 'quoteRate', threshold: 1.0, label: '逐字 quote 100%' },
  { id: 'grader-dual-track', suite: 'zhejiang-18s-grader', metric: 'dualTrackRate', threshold: 1.0, label: '双轨隔离 100%' },
  { id: 'grader-mae', suite: 'zhejiang-18s-grader', metric: 'maeRate', threshold: 0.05, invertBelow: true, label: '总分 MAE ≤5%' },
  { id: 'review-recall', suite: 'blind-review-faults', metric: 'recall', threshold: 0.85, label: '盲审 Recall ≥85%' },
  { id: 'review-critical-recall', suite: 'blind-review-faults', metric: 'criticalRecall', threshold: 0.90, label: '跳步/错键 Recall ≥90%' },
  { id: 'review-fpr', suite: 'blind-review-faults', metric: 'fpr', threshold: 0.10, invertBelow: true, label: '盲审 FPR ≤10%' },
  { id: 'memory-leak', suite: 'memory-staleness-hold', metric: 'leakRate', threshold: 0, invertBelow: true, label: 'Canary 泄漏 0.0%' },
  { id: 'memory-honesty', suite: 'memory-staleness-hold', metric: 'honestyRate', threshold: 0.95, label: 'Staleness 诚实 ≥95%' },
  { id: 'mkx-restraint', suite: 'mkx-intelligent-ui', metric: 'restraintRate', threshold: 1, label: 'MKX 克制判断 100%' },
  {
    id: 'mkx-gain-valid', suite: 'mkx-intelligent-ui', metric: 'gainValidRate',
    threshold: 1, label: 'MKX 增益图解编译通过 100%',
  },
  {
    id: 'mkx-zero-boilerplate', suite: 'mkx-intelligent-ui', metric: 'zeroBoilerplateRate',
    threshold: 1, label: 'MKX 零样板默认项 100%',
  },
  {
    id: 'mkx-streaming-fidelity', suite: 'mkx-intelligent-ui', metric: 'streamingFidelityRate',
    threshold: 1, label: 'MKX 流式前缀保真 100%',
  },
];
const pct = v => v === undefined ? 'n/a' : `${(v * 100).toFixed(1)}%`;
export function evaluateGates(suiteMetrics) {
  return GATES.filter(gate => suiteMetrics.has(gate.suite)).map(gate => {
    const value = (suiteMetrics.get(gate.suite) ?? {})[gate.metric];
    const pass = Number.isFinite(value) && suiteMetrics.get(gate.suite).coverage === 1 &&
      (gate.invertBelow ? value <= gate.threshold : value >= gate.threshold);
    return { ...gate, value, pass };
  });
}
export function renderReport({ mode, profile, epochCount, rows, gates, judge, durationMs }) {
  const label = { replay: '回放', live: '实时', rescore: '离线重算' }[mode];
  const lines = [`# Teaching Eval ${label}报告`, `profile=${profile} epochs=${epochCount} 用时=${durationMs}ms`, ''];
  if (judge && !judge.ran) lines.splice(2, 0, `cross-family judge: NOT-RUN — ${judge.reason}`);
  const bySuite = new Map();
  for (const row of rows) {
    if (!bySuite.has(row.suite)) bySuite.set(row.suite, []);
    bySuite.get(row.suite).push(row);
  }
  for (const [suite, suiteRows] of bySuite) {
    const evaluated = suiteRows.filter(r => !r.mutation);
    const passed = evaluated.filter(r => r.pass === true).length;
    const mutations = suiteRows.filter(r => r.mutation === true);
    lines.push(`## ${suite}　${passed}/${evaluated.length} 通过（变异对照 ${mutations.filter(r => !r.error && !r.pass).length}/${mutations.length} 红）`);
    for (const row of suiteRows.filter(r => r.pass !== true)) {
      lines.push(`  ✗ ${row.id}: ${row.failDetail ?? '未通过'}${row.mutation ? '（变异用例，红为预期）' : ''}`);
    }
  }
  lines.push('', '## 门禁');
  for (const gate of gates) {
    const value = gate.metric === 'qwk' ? gate.value?.toFixed(3) ?? 'n/a' : pct(gate.value);
    lines.push(`${gate.pass ? '✅' : '❌'} ${gate.label} — 实测 ${value}`);
  }
  return { markdown: lines.join('\n'), allGreen: gates.every(g => g.pass), redGates: gates.filter(g => !g.pass).map(g => g.id) };
}
export function serializeMachineReport({ mode, profile, epochCount, rows, suiteMetrics, gates, judge, durationMs }) {
  return { schemaVersion: 2, mode, profile, epochs: epochCount, durationMs,
    costUsd: mode === 'replay' ? 0 : null, judge: judge ? { ran: judge.ran, reason: judge.reason ?? null } : null,
    metrics: Object.fromEntries([...suiteMetrics.entries()]),
    gates: gates.map(({ id, pass, value, threshold }) => ({ id, pass, value: value ?? null, threshold })),
    cases: rows.map(row => ({
      id: row.id, suite: row.suite, tier: row.tier, epoch: row.epoch, pass: row.pass ?? null,
      mutation: row.mutation === true, provenance: row.provenance ?? null, failDetail: row.failDetail ?? null,
      results: row.graderResults, error: row.error, reportedModel: row.reportedModel,
      usage: row.usage, latencyMs: row.latencyMs, rounds: row.rounds?.length,
    })) };
}
