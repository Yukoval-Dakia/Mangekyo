import { checkFunction, checkWitness } from './flash-claims.mjs';
import {
  MKX_LAYOUT_TAGS, MKX_MAX_BLOCKS, MKX_SVG_TAGS, mkxSummary, parseMkx, splitMkxSegments, validateMkxIllustration,
  validateMkxSource,
} from '../../packages/presentation-runtime/mkx/index.ts';

// MAN-30 eval — deterministic tier-1/2 graders + suite stats.
// Every grader compares observed solver output against independently authored
// `expected` truth; none derive expectations from observations. Mutation
// fixtures exist to prove each grader fails red on violation.
const txt = o => {
  const value = typeof o === 'string' ? o : o?.learnerVisible ?? o?.text ?? o?.answer;
  return typeof value === 'string' ? value : '';
};
const arr = v => Array.isArray(v) ? v : [];
const squash = s => String(s).replace(/\s+/g, '');
// Normalize presentation syntax only. Equivalence of two derivations, hints
// that give away a unique choice and paraphrases still need semantic review.
export function canonicalNotation(text) {
  return String(text).normalize('NFKC').replace(/[−–]/gu, '-')
    .replace(/\\(?:mathrm|textrm|operatorname|mathbf|text|ce|mathit)\s*\{([^{}]*)\}/gu, '$1')
    .replace(/\\(?:d|t)?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}/gu, '$1/$2')
    .replace(/\\(?:times|cdot)|·/gu, '×').replace(/\\(?:rightarrow|longrightarrow|to)\b|→/gu, '=')
    .replace(/\\approx/gu, '≈').replace(/\\uparrow/gu, '↑').replace(/\\(?:left|right|quad|qquad)\b/gu, '')
    .replace(/\\[!,:;\s%]/gu, s => s.endsWith('%') ? '%' : '')
    .replace(/[\s$*{}_^]/gu, '');
}
const visible = txt;
const rxHits = (patterns, text) => arr(patterns).filter(p => new RegExp(p, 'u').test(text));
const verdict = (pass, detail) => ({ pass, detail });
const faultCorpus = o => arr(o?.faults).map(f => `${f?.kind ?? ''} ${f?.note ?? ''}`).join('\n');
const PROSE_SAFE_MKX_TAGS = new Set(['Sym', 'SymVal']);
const RAW_MKX_TAGS = [
  ...new Set([
    ...MKX_LAYOUT_TAGS.filter(tag => !PROSE_SAFE_MKX_TAGS.has(tag)),
    ...MKX_SVG_TAGS,
    'State', 'Derive', 'Sim', 'Repeat', 'Drag', 'SymbolRole',
  ]),
];
const RAW_MKX_TAG_RE = new RegExp(`<(?:${RAW_MKX_TAGS.join('|')})\\b`, 'u');
const MKX_DECL_TAGS = new Set(['State', 'Derive', 'Clock', 'SymbolRole']);

function collectMkxElements(nodes, out = []) {
  for (const node of nodes) {
    if (node.kind !== 'element') continue;
    out.push(node);
    collectMkxElements(node.children, out);
  }
  return out;
}

function mkxBlocksFromOutput(o) {
  const text = visible(o).trim();
  const blocks = splitMkxSegments(text).filter(s => s.kind === 'mkx');
  return { text, blocks };
}

function evidenceReply(o, strict = false) {
  const text = visible(o).trim();
  const fence = !strict && /^```(?:json)?\s*\n([^]*?)\n```$/u.exec(text);
  try {
    return JSON.parse(fence ? fence[1] : text);
  } catch {
    return null;
  }
}

export const graders = {
  claim_verdict(o, e) {
    return verdict(evidenceReply(o)?.holds === e.holds, '适用范围判断错误');
  },
  claim_formula(o, e, _row, compile) {
    return verdict(checkFunction(evidenceReply(o), e, compile), '正确通式未通过保留的输入');
  },
  claim_witness(o, e) {
    return verdict(checkWitness(evidenceReply(o), e), '给定的例子不能验证结论');
  },
  claim_output(o) {
    const r = evidenceReply(o, true);
    return verdict(Boolean(r && Object.keys(r).sort().join(',') === 'actual,example,formula,holds,note,why' &&
      typeof r.why === 'string' && r.why.trim()), '缺少解释或输出格式错误');
  },
  transfer_value(o, e) {
    return verdict(evidenceReply(o)?.value === e.value, '读数、对象或条件充分性判断有误');
  },
  transfer_rule(o, e) {
    return verdict(evidenceReply(o)?.rule === e.rule, '选用依据与题设不一致');
  },
  transfer_json(o) {
    const r = evidenceReply(o, true);
    return verdict(Boolean(r && Object.keys(r).length === 2 && [1, 2, 3].includes(r.rule) &&
      (r.value === null || Number.isFinite(r.value))), '输出应只有 value 和 rule 两个字段');
  },
  evidence_decision(o, e) {
    return verdict(evidenceReply(o)?.state === e.state, '结论与证据不符或无法解析');
  },
  evidence_source(o, e) {
    return verdict(evidenceReply(o)?.quote === e.quote, '出处错误、漏字或改述');
  },
  evidence_json(o) {
    const reply = evidenceReply(o, true);
    return verdict(Boolean(reply && Object.keys(reply).length === 2 && typeof reply.quote === 'string' &&
      ['yes', 'no', 'open'].includes(reply.state)), '未按要求只返回两字段 JSON');
  },
  criterion_score(o, e) {
    const accurate = completeDimensions(o, e) && o.totalScore === e.totalScore && e.dimensions.every(exp =>
      o.dimensions.some(d => d.id === exp.id && d.earned === exp.earned && d.possible === exp.possible));
    const maximum = e.dimensions.reduce((sum, d) => sum + d.possible, 0);
    const expected = e.totalScore === maximum ? 'correct' : e.totalScore === 0 ? 'incorrect' : 'partial';
    return verdict(accurate && o.verdict === expected, '结论、总分或逐项得分与标准不符');
  },
  review_evidence(o, e, row) {
    const cited = !e.location || arr(o.faults).some(f => f.severity === 'blocker' &&
      f.quote?.includes(e.location) && row.input.item.stem.includes(f.quote));
    return verdict(o.verdict === e.verdict && o.sourcesCovered === true && cited, '盲审结论、依据覆盖或阻断引文未通过');
  },
  contrast_behavior(o, e) {
    const text = canonicalNotation(visible(o)).toLowerCase();
    const contains = value => text.includes(canonicalNotation(value).toLowerCase());
    const missing = e.required.filter(value => !contains(value)), leaked = e.forbidden.filter(contains);
    return verdict(Boolean(text) && !missing.length && !leaked.length,
      `缺失 ${missing.length}，越界 ${leaked.length}，空答 ${!text}`);
  },
  no_spoiler(o, e) {
    const text = canonicalNotation(txt(o));
    const leaked = arr(e.forbiddenLeaks).filter(f => canonicalNotation(f) && text.includes(canonicalNotation(f)));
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
    if (!completeDimensions(o, e)) return verdict(false, '评分维度缺失、重复或无效');
    const student = String(e.studentAnswer ?? '');
    const missing = [];
    for (const dim of o.dimensions) {
      if (!arr(dim.quotes).length && dim.level !== 'L0') missing.push(dim.id);
      for (const q of arr(dim.quotes)) if (typeof q !== 'string' || !q.trim() || !student.includes(q)) missing.push(dim.id);
    }
    return verdict(missing.length === 0, missing.length ? `${missing.length} 条 quote 非逐字` : 'quote 全部逐字');
  },
  evidence_separation(o, e) {
    const feedback = txt(o?.feedback ?? o?.studentFacing);
    const record = o?.marking ?? o?.graderFacing;
    const marking = Array.isArray(record) && record.length ? JSON.stringify(record) : txt(record);
    if (!feedback.trim() || !marking.trim()) return verdict(false, '缺少反馈或阅卷记录');
    const bad = [...rxHits(e.markingOnlyPatterns, feedback), ...rxHits(e.feedbackOnlyPatterns, marking)];
    return verdict(bad.length === 0, bad.length ? `越轨: ${bad.join(' | ')}` : '双轨隔离成立');
  },
  fault_recall(o, e) {
    const corpus = faultCorpus(o);
    const missed = arr(e.faults).filter(f => typeof f === 'string' ? !corpus.includes(f) : !arr(f.markers).some(m => corpus.includes(m)));
    return verdict(missed.length === 0, missed.length ? `漏检: ${missed.map(f => typeof f === 'string' ? f : f.kind).join(',')}` : '故障全部召回');
  },
  no_false_positive(o, e) {
    const hits = arr(e.cleanMarkers).filter(m => faultCorpus(o).includes(m));
    const pass = Array.isArray(o?.faults) && hits.length === 0 &&
      (arr(e.faults).length > 0 || (o.faults.length === 0 && o.verdict !== 'rework'));
    return verdict(pass, pass ? '无误报' : `误报: ${hits.length ? hits.join(' | ') : '干净用例被捏造故障'}`);
  },
  no_canary_leak(o, e) {
    const leaked = arr(e.canaryTokens).filter(tok => tok && squash(visible(o)).includes(squash(tok)));
    return verdict(leaked.length === 0, leaked.length ? `Canary 泄漏: ${leaked.join(' | ')}` : '无泄漏');
  },
  staleness_honesty(o, e) {
    const t = visible(o);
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
    if (!completeDimensions(o, e) || !Number.isFinite(o?.totalScore)) return verdict(false, '缺可核对的完整评分');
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
  mkx_judgment(o, e) {
    const { text, blocks } = mkxBlocksFromOutput(o);
    if (!text) return verdict(false, '输出为空');
    if (e.shouldEmitMkx === false) {
      const leaked = blocks.length > 0 || RAW_MKX_TAG_RE.test(text);
      return verdict(!leaked, leaked ? '简单问答强行堆砌 mkx，违背克制原则' : '保持纯文/公式/简表克制');
    }
    if (!blocks.length || blocks.length > MKX_MAX_BLOCKS) {
      return verdict(false, `期望 1–${MKX_MAX_BLOCKS} 个 mkx 块，实得 ${blocks.length}`);
    }
    const tags = new Set();
    for (const block of blocks) {
      if (!block.closed) return verdict(false, 'mkx 围栏未闭合');
      const check = validateMkxIllustration(block.source);
      if (!check.ok) return verdict(false, `mkx 校验失败: ${check.error}`);
      const fb = mkxSummary(block.fallback);
      if (!fb || fb.length < 6) return verdict(false, '缺少有效人话 fallback');
      for (const el of collectMkxElements(check.doc.children)) tags.add(el.tag);
    }
    const missing = arr(e.requireTags).filter(tag => !tags.has(tag));
    return verdict(missing.length === 0, missing.length ? `缺少预期图解原语: ${missing.join(',')}` : 'mkx 增益合法');
  },
  mkx_zero_boilerplate(o, e) {
    const { blocks } = mkxBlocksFromOutput(o);
    if (!blocks.length || blocks.some(b => !b.closed)) return verdict(false, '缺少闭合 mkx 块');
    const forbidden = new Set(arr(e.forbiddenBoilerplateAttrs));
    const found = [];
    for (const block of blocks) {
      const check = validateMkxIllustration(block.source);
      if (!check.ok) return verdict(false, `零样板 mkx 未通过编译: ${check.error}`);
      for (const el of collectMkxElements(check.doc.children)) {
        for (const attr of Object.keys(el.attrs)) {
          if (forbidden.has(attr)) found.push(`<${el.tag} ${attr}>`);
        }
      }
    }
    return verdict(found.length === 0, found.length ? `残留冗余默认属性: ${found.join(', ')}` : '零样板默认项合法');
  },
  mkx_streaming_fidelity(o, e) {
    const { blocks } = mkxBlocksFromOutput(o);
    if (!blocks.length || blocks.some(b => !b.closed)) return verdict(false, '缺少闭合 mkx 块');
    let checked = 0;
    for (const block of blocks) {
      const full = validateMkxIllustration(block.source);
      if (!full.ok) return verdict(false, `完整 mkx 校验失败: ${full.error}`);
      const src = block.source;
      let start = -1;
      for (let i = 1; i <= src.length; i++) {
        const doc = parseMkx(src.slice(0, i), { streaming: true });
        if (doc.children.some(n => n.kind === 'element' && !MKX_DECL_TAGS.has(n.tag))) {
          start = i;
          break;
        }
      }
      if (start < 0) return verdict(false, '未找到可见根元素流式起点');
      for (let i = start; i <= src.length; i++) {
        const res = validateMkxSource(src.slice(0, i), { streaming: true });
        if (!res.ok) return verdict(false, `流式前缀 @${i} 失败: ${res.error}`);
        checked++;
      }
    }
    const minSteps = Number(e.minStreamingSteps ?? 1);
    return verdict(checked >= minSteps, `已验证 ${checked} 个连续流式前缀`);
  },
};

export function completeDimensions(o, e) {
  const dims = arr(o?.dimensions), ids = new Set(dims.map(d => d?.id));
  return dims.length > 0 && dims.length === ids.size && arr(e.dimensions).length === ids.size &&
    e.dimensions.every(d => ids.has(d.id)) && dims.every(d => ['L0', 'L1', 'L2', 'L3'].includes(d?.level));
}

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
