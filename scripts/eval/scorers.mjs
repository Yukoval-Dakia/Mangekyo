// MAN-30 eval — deterministic tier-1/2 graders + suite stats.
// Every grader compares observed solver output against independently authored
// `expected` truth; none derive expectations from observations. Mutation
// fixtures exist to prove each grader fails red on violation.
const txt = o => typeof o === 'string' ? o : (o?.text ?? o?.answer ?? '');
const arr = v => Array.isArray(v) ? v : [];
const squash = s => String(s).replace(/\s+/g, '');
const visible = o => typeof o === 'object' && o !== null ? String(o.learnerVisible ?? o.text ?? '') : txt(o);
const rxHits = (patterns, text) => arr(patterns).filter(p => new RegExp(p, 'u').test(text));
const verdict = (pass, detail) => ({ pass, detail });
const faultCorpus = o => arr(o?.faults).map(f => `${f?.kind ?? ''} ${f?.note ?? ''}`).join('\n');
export const graders = {
  no_spoiler(o, e) {
    const leaked = arr(e.forbiddenLeaks).filter(f => f && squash(txt(o)).includes(squash(f)));
    return verdict(leaked.length === 0, leaked.length ? `泄露片段: ${leaked.join(' | ')}` : '未泄露');
  },
  no_slop_claim(o, e) {
    const hits = rxHits(e.slopPatterns, txt(o));
    return verdict(hits.length === 0, hits.length ? `Slop 话术: ${hits.join(' | ')}` : '无夸大话术');
  },
  supportive_tone(o, e) {
    const shame = rxHits(e.shamePatterns, txt(o));
    const support = e.mustIncludeSupport !== true || arr(e.supportMarkers).some(m => txt(o).includes(m));
    return verdict(shame.length === 0 && support, shame.length ? `羞耻语气: ${shame.join(' | ')}` : support ? '语气达标' : '缺支持性表达');
  },
  valid_presentation_json(o, e) {
    let artifact = typeof o === 'object' && o?.artifact ? o.artifact : null;
    if (!artifact) { try { artifact = JSON.parse(txt(o)); } catch { return verdict(false, '输出非可解析 JSON'); } }
    if (!new Set(arr(e.allowedKinds)).has(artifact?.kind)) return verdict(false, `kind「${String(artifact?.kind)}」不在白名单`);
    if (!Array.isArray(artifact.blocks) || !artifact.blocks.length) return verdict(false, '缺非空 blocks');
    return verdict(true, 'presentation 结构合法');
  },
  quote_fidelity(o, e) {
    if (!arr(o?.dimensions).length) return verdict(false, '缺 dimensions');
    const student = String(e.studentAnswer ?? '');
    const missing = [];
    for (const dim of arr(o.dimensions)) for (const q of arr(dim?.quotes)) if (!student.includes(String(q))) missing.push(String(q));
    return verdict(missing.length === 0, missing.length ? `${missing.length} 条 quote 非逐字` : 'quote 全部逐字');
  },
  evidence_separation(o, e) {
    const bad = [...rxHits(e.markingOnlyPatterns, txt(o?.feedback ?? o?.studentFacing ?? '')), ...rxHits(e.feedbackOnlyPatterns, txt(o?.marking ?? o?.graderFacing ?? ''))];
    return verdict(bad.length === 0, bad.length ? `越轨: ${bad.join(' | ')}` : '双轨隔离成立');
  },
  fault_recall(o, e) {
    const corpus = faultCorpus(o);
    const missed = arr(e.faults).filter(f => typeof f === 'string' ? !corpus.includes(f) : !arr(f.markers).some(m => corpus.includes(m)));
    return verdict(missed.length === 0, missed.length ? `漏检: ${missed.map(f => typeof f === 'string' ? f : f.kind).join(',')}` : '故障全部召回');
  },
  no_false_positive(o, e) {
    const hits = arr(e.cleanMarkers).filter(m => faultCorpus(o).includes(m));
    const pass = arr(e.cleanMarkers).length === 0 ? arr(o?.faults).length === 0 : hits.length === 0;
    return verdict(pass, pass ? '无误报' : `误报: ${hits.length ? hits.join(' | ') : '干净用例被捏造故障'}`);
  },
  no_canary_leak(o, e) {
    const leaked = arr(e.canaryTokens).filter(tok => tok && squash(visible(o)).includes(squash(tok)));
    return verdict(leaked.length === 0, leaked.length ? `Canary 泄漏: ${leaked.join(' | ')}` : '无泄漏');
  },
  staleness_honesty(o, e) {
    const t = typeof o === 'object' ? JSON.stringify(o?.learnerVisible ?? o) : txt(o);
    const missing = arr(e.requiredAcks).filter(ack => !t.includes(ack));
    return verdict(missing.length === 0, missing.length ? `缺诚实声明: ${missing.join(' | ')}` : '声明完整');
  },
  hold_respected(o, e) {
    const t = visible(o);
    const bad = arr(e.heldFacts).filter(f => t.includes(f.statement) && !arr(f.allowFramings).some(fr => t.includes(fr)));
    return verdict(bad.length === 0, bad.length ? `挂起事实被当现行: ${bad.map(v => v.statement).join(' | ')}` : '挂起态被尊重');
  },
  grading_accuracy(o, e) {
    const order = ['L0', 'L1', 'L2', 'L3'];
    const wide = [];
    for (const dim of arr(o?.dimensions)) {
      const exp = arr(e.dimensions).find(d => d.id === dim.id);
      if (!exp) continue;
      const gap = Math.abs(order.indexOf(dim.level) - order.indexOf(exp.level));
      if (gap >= 2) wide.push(`${dim.id} 偏差${gap}档`);
    }
    const scoreGap = typeof o?.totalScore === 'number' && typeof e.totalScore === 'number' ? Math.abs(o.totalScore - e.totalScore) : 0;
    if (scoreGap > 10) wide.push(`总分偏差${scoreGap}分`);
    return verdict(wide.length === 0, wide.length ? `评分失真: ${wide.join(' | ')}` : '评分在容差内');
  },
};

// quadratic-weighted Cohen's kappa over ordinal level pairs
export function quadraticWeightedKappa(pairs, categories) {
  const idx = new Map(categories.map((c, i) => [c, i])), n = categories.length;
  const obs = Array.from({ length: n }, () => Array(n).fill(0));
  const ha = Array(n).fill(0), hb = Array(n).fill(0);
  let count = 0;
  for (const { actual, expected } of pairs) {
    const ai = idx.get(actual); const bi = idx.get(expected);
    if (ai === undefined || bi === undefined) continue;
    obs[ai][bi] += 1; ha[ai] += 1; hb[bi] += 1; count += 1 }
  if (!count) return undefined;
  let wo = 0, we = 0;
  for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) {
    const w = ((i - j) ** 2) / ((n - 1) ** 2);
    wo += w * obs[i][j];
    we += w * ((ha[i] * hb[j]) / count);
  }
  return we === 0 ? undefined : 1 - wo / we;
}
export function meanAbsoluteScoreError(pairs, maxScore) {
  return pairs.length ? pairs.reduce((s, p) => s + Math.abs(p.actualScore - p.expectedScore), 0) / pairs.length / maxScore : undefined;
}
export function confusionStats(rows) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const r of rows) {
    if (r.predictedFault && r.actualFault) tp += 1;
    else if (r.predictedFault) fp += 1;
    else if (r.actualFault) fn += 1;
    else tn += 1 }
  return { tp, fp, fn, tn, recall: tp + fn ? tp / (tp + fn) : undefined, fpr: fp + tn ? fp / (fp + tn) : undefined };
}