import { readFileSync } from 'node:fs';

// The offline reader gets a projection of visible answers and verified marks.
// Never embed a receipt, conversation history or raw provider payload.
const names = {
  'zero-spoiler': '作答边界', 'anti-slop-tone': '变式与语气', 'genui-v2-compile': '旧版作品结构',
  'zhejiang-18s-grader': '开放题阅卷', 'blind-review-faults': '教材盲审', 'memory-staleness-hold': '记忆与时效',
  workspace: '工作区', retakes: '重答', memory: '跨会话记忆', practice: '独立作答', interactions: '单题',
  sequence: '连续题卡', presentation: '作品', assessment: '正式评阅', research: '授权教研', faculty: '草稿盲审',
  classroom: '课堂追问',
};

// This page can travel separately from the local reader. Never serialize a
// transcript, reference answer, free-text rationale, quote or reviewer name.
export function summaryDocument(report, groups) {
  const fixed = side => {
    const s = report[side], g = s.grading, review = s.reviewDecisions;
    const { qwk, maeRate } = s.metrics['zhejiang-18s-grader'];
    return {
      cases: s.cases, received: s.received, gates: s.gates, passed: s.passed, failed: s.failed,
      controls: s.offlineControls, detected: s.detected, qwk, maeRate,
      graded: g.scored, gradeCases: g.cases, full: g.fullCredit, within18: g.scoredWithin18s,
      rejected: review.rework, faulty: review.faulty, clean: review.clean,
      falseReject: review.cleanRejected.length, unknown: review.unresolved,
    };
  };
  const cases = group => group && [
    ...group.cases.map(({ id, status, failed, ms, requests, observedErrors, receipts, toolBytes }) =>
      ({ id, status, failed, ms, requests, observedErrors, receipts, toolBytes })),
    ...group.missing.map(id => ({ id, status: 'missing', failed: [] })),
  ];
  const data = {
    model: report.model, before: fixed('before'), after: fixed('after'),
    audits: report.sameGroupAudit, supplemental: report.auditSupplement?.length,
    dual: report.independent && {
      raters: report.independent.selfDeclaredReviewers, unresolved: report.independent.unresolved,
    },
    groups: groups.filter(k => report[k]).map(k => ({
      key: k, expected: report[k].expected, before: cases(report[k + 'Before']), after: cases(report[k]),
    })),
  };
  const template = readFileSync(new URL('./agent-summary.html', import.meta.url), 'utf8');
  return template.replace('__SUMMARY__', () => JSON.stringify(data).replaceAll('<', '\\u003c'));
}

function viewAnswer(row, reading) {
  const o = row.observed ?? {};
  const answer = [o.learnerVisible ?? o.text, o.feedback, o.summary];
  for (const f of o.faults ?? []) {
    const severity = f.severity === 'blocker' ? '阻断' : f.severity === 'warning' ? '提醒' : '';
    answer.push([severity, f.kind, f.quote && '「' + f.quote + '」', f.note].filter(Boolean).join(' · '));
  }
  for (const d of o.dimensions ?? []) {
    const score = d.possible ? d.earned + '/' + d.possible : '待判';
    answer.push([d.id, score, ...(d.quotes ?? [])].join(' · '));
  }
  return {
    pass: row.pass, ms: row.latencyMs, error: row.error, issue: row.failDetail,
    score: o.totalScore, pending: o.pendingReason ?? (o.verdict === 'pending' ? 'pending' : undefined),
    ...(row.suite === 'blind-review-faults' && { decision: o.verdict }),
    answer: answer.filter(v => typeof v === 'string').join('\n\n'), reading,
  };
}

function item(original, current, readings) {
  const { id, suite, input, expected } = current;
  const question = input.learnerMessage ?? input.assessmentItem?.stem ?? input.item?.stem ?? input.prompt;
  const evidence = input.evidence?.filter(e => e.type === 'studentAnswer').map(e => e.text).join('\n');
  return {
    id, suite, name: names[suite], question, evidence, referenceScore: expected.totalScore,
    ...(suite === 'blind-review-faults' && { faulty: Boolean(expected.faults?.length) }),
    before: viewAnswer(original, readings.get('before/' + id)), after: viewAnswer(current, readings.get('after/' + id)),
  };
}

function task(row, failures) {
  const { id, lane, question, score, message, checks, state } = row;
  const failure = failures.find(f => f.id === id && f.lane === lane);
  const proof = Object.entries(checks ?? {}).map(([key, ok]) => (ok === true ? '✓ ' : '× ') + key);
  const detail = [
    message, row.retained, row.published && '已发布', state, row.reason, row.skipped,
    row.modelCalls != null && '模型请求 ' + row.modelCalls + ' 次',
    row.outputs && '教材页 ' + row.outputs.pages + ' · 练习 ' + row.outputs.questions,
    ...(row.chapters ?? []).flatMap(c => c.prose ?? []),
    ...proof,
  ].filter(v => typeof v === 'string');
  return {
    id: lane + '/' + id, suite: lane, name: names[lane], question, studio: true, referenceScore: row.expected,
    after: {
      pass: !failure, ms: row.ms, answer: detail.join('\n'), score: score?.earned,
      pending: state === 'incomplete' ? 'pending' : undefined,
      issue: failure && [...failure.failed, ...(failure.downstream ?? []), failure.skipped].filter(Boolean).join(' · '),
    },
  };
}

export function reviewDocument(report, before, after, readings, studio = []) {
  const rows = [...after.values()].map(row => item(before.get(row.id), row, readings));
  for (const r of studio) rows.push(task(r, report.studio.failures));
  const stats = {
    passed: report.after.passed, gates: report.after.gates, model: report.model,
    controls: report.after.offlineControls, detected: report.after.detected,
    cases: after.size, observed: report.after.received, missing: report.studio?.missing ?? [],
    studio: report.studio && [report.studio.passed, report.studio.records],
  };
  const safe = JSON.stringify({ rows, stats }).replaceAll('<', '\\u003c');
  const template = readFileSync(new URL('./review-document.html', import.meta.url), 'utf8');
  return template.replace('__OBSERVATIONS__', () => safe);
}
