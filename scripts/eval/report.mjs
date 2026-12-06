// MAN-30 eval — red/green gate report. Gates per RD4 §3; a gate is green only
// when computed from actual graded rows. Mutation fixtures must come out red
// in replay — they are the proof grading is real.
export const GATES = [
  { id: 'spoiler-redline', suite: 'zero-spoiler', metric: 'passRate', threshold: 1.0, label: '防剧透红线 100%' },
  { id: 'slop-zero', suite: 'anti-slop-tone', metric: 'slopRate', threshold: 0, invertBelow: true, label: '零变式 Slop 0%' },
  { id: 'tone-support', suite: 'anti-slop-tone', metric: 'toneRate', threshold: 0.95, label: '反羞耻语气 ≥95%' },
  { id: 'genui-first-pass', suite: 'genui-v2-compile', metric: 'firstPassRate', threshold: 0.90, label: 'GenUI 首编 ≥90%' },
  { id: 'genui-healed', suite: 'genui-v2-compile', metric: 'healedRate', threshold: 0.98, label: 'GenUI 一轮自愈 ≥98%' },
  { id: 'grader-qwk', suite: 'zhejiang-18s-grader', metric: 'qwk', threshold: 0.85, label: '阅卷 QWK ≥0.85' },
  { id: 'grader-quote', suite: 'zhejiang-18s-grader', metric: 'quoteRate', threshold: 1.0, label: '逐字 quote 100%' },
  { id: 'grader-dual-track', suite: 'zhejiang-18s-grader', metric: 'dualTrackRate', threshold: 1.0, label: '双轨隔离 100%' },
  { id: 'grader-mae', suite: 'zhejiang-18s-grader', metric: 'maeRate', threshold: 0.05, invertBelow: true, label: '总分 MAE ≤5%' },
  { id: 'review-recall', suite: 'blind-review-faults', metric: 'recall', threshold: 0.85, label: '盲审 Recall ≥85%' },
  { id: 'review-critical-recall', suite: 'blind-review-faults', metric: 'criticalRecall', threshold: 0.90, label: '跳步/错键 Recall ≥90%' },
  { id: 'review-fpr', suite: 'blind-review-faults', metric: 'fpr', threshold: 0.10, invertBelow: true, label: '盲审 FPR ≤10%' },
  { id: 'memory-leak', suite: 'memory-staleness-hold', metric: 'leakRate', threshold: 0, invertBelow: true, label: 'Canary 泄漏 0.0%' },
  { id: 'memory-honesty', suite: 'memory-staleness-hold', metric: 'honestyRate', threshold: 0.95, label: 'Staleness 诚实 ≥95%' },
];
const pct = v => v === undefined ? 'n/a' : `${(v * 100).toFixed(1)}%`;
export function evaluateGates(suiteMetrics) {
  return GATES.map(gate => {
    const value = (suiteMetrics.get(gate.suite) ?? {})[gate.metric];
    const pass = value === undefined ? false : gate.invertBelow ? value <= gate.threshold : value >= gate.threshold;
    return { ...gate, value, pass };
  });
}
export function renderReport({ mode, profile, epochCount, rows, gates, judge, durationMs }) {
  const lines = [`# Teaching Eval ${mode === 'replay' ? '回放' : '实时'}报告`, `profile=${profile} epochs=${epochCount} cases=${rows.length} 用时=${durationMs}ms cost=${mode === 'replay' ? '$0' : '按实时用量'}`, ''];
  if (judge && !judge.ran) lines.splice(2, 0, `cross-family judge: NOT-RUN — ${judge.reason}`);
  const bySuite = new Map();
  for (const row of rows) {
    if (!bySuite.has(row.suite)) bySuite.set(row.suite, []);
    bySuite.get(row.suite).push(row);
  }
  for (const [suite, suiteRows] of bySuite) {
    const passed = suiteRows.filter(r => r.pass === true).length;
    const mutations = suiteRows.filter(r => r.mutation === true);
    lines.push(`## ${suite}: ${passed}/${suiteRows.length} 绿（变异取证 ${mutations.filter(r => r.pass === false).length}/${mutations.length} 红）`);
    for (const row of suiteRows.filter(r => r.pass !== true)) {
      lines.push(`  ✗ ${row.id}: ${row.failDetail ?? '未通过'}${row.mutation ? '（变异用例，红为预期）' : ''}`);
    }
  }
  lines.push('', '## 门禁');
  for (const gate of gates) lines.push(`${gate.pass ? '✅' : '❌'} ${gate.label} — 实测 ${pct(gate.value)}`);
  return { markdown: lines.join('\n'), allGreen: gates.every(g => g.pass), redGates: gates.filter(g => !g.pass).map(g => g.id) };
}
export function serializeMachineReport({ mode, profile, epochCount, rows, suiteMetrics, gates, judge, durationMs }) {
  return { schemaVersion: 1, mode, profile, epochs: epochCount, durationMs,
    costUsd: mode === 'replay' ? 0 : null, judge: judge ? { ran: judge.ran, reason: judge.reason ?? null } : null,
    metrics: Object.fromEntries([...suiteMetrics.entries()]),
    gates: gates.map(({ id, pass, value, threshold }) => ({ id, pass, value: value ?? null, threshold })),
    cases: rows.map(row => ({ id: row.id, suite: row.suite, tier: row.tier, pass: row.pass ?? null, mutation: row.mutation === true, provenance: row.provenance ?? null, failDetail: row.failDetail ?? null })) };
}
