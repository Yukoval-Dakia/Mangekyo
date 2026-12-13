import {
  isRecord, type InteractiveArtifactV2, type InteractiveNodeV2, type MicroCanvasNodeV2,
} from '@mangekyo/contracts/presentation';
import { normalizeArtifact, verifyArtifactSecurityAndBindings } from './normalize.ts';

export type PedagogyLintCode =
  | 'EXCESSIVE_CANVAS_CONTROLS'
  | 'STATIC_MICRO_CANVAS_DOWNGRADED'
  | 'DEMO_ASSESSMENT_LEAK'
  | 'SVG_VIEWBOX_OUT_OF_BOUNDS'
  | 'HARDCODED_DEAD_COLOR'
  | 'INVALID_CANVAS';

export type PedagogyLintFinding = {
  readonly code: PedagogyLintCode;
  readonly nodeId: string;
  readonly severity: 'error' | 'warning';
  readonly message: string;
  readonly suggestion: string;
};

type Role = 'demo' | 'practice';
type Box = { left: number; top: number; right: number; bottom: number };
const tags = /<!--[\s\S]*?-->|<\/?([a-z][\w:-]*)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
const attributes = /\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/g;
const linked = /\s(?:on\w+|data-(?:sym(?:-value)?|tex(?:-block)?|mk-(?:tabs|stepper|carousel)))\b/i;
const question = /选择正确|请选出|单选题|多选题|填空|填入正确|提交答案|核对答案|请选择|正确答案|\b(?:quiz|answer|submit)\b/i;

function readAttributes(raw: string) {
  const result = new Map<string, string>();
  for (const [, name, quoted, single, bare] of raw.matchAll(attributes)) {
    const key = name!.toLowerCase();
    if (!result.has(key)) result.set(key, (quoted ?? single ?? bare!).trim());
  }
  return result;
}

function viewBox(raw: string | undefined): Box | undefined {
  if (!raw) return;
  const [left, top, width, height] = raw.split(/[\s,]+/).map(Number);
  if (left === undefined || top === undefined || !width || !height) return;
  return { left, top, right: left + width, bottom: top + height };
}

// Only compare coordinates in the local viewBox. Transformed groups have a different coordinate system.
function overflows(tag: string, attrs: Map<string, string>, box: Box) {
  const value = (key: string) => Number(attrs.get(key) ?? 0);
  const outside = (x: number, y: number) => x < box.left || x > box.right || y < box.top || y > box.bottom;
  if (tag === 'line') return outside(value('x1'), value('y1')) || outside(value('x2'), value('y2'));
  if (tag === 'polygon' || tag === 'polyline') {
    const points = attrs.get('points')?.split(/[\s,]+/).map(Number) ?? [];
    for (let i = 1; i < points.length; i += 2) {
      if (outside(points[i - 1]!, points[i]!)) return true;
    }
    return false;
  }
  if (tag === 'circle' || tag === 'ellipse') {
    const rx = value(tag === 'circle' ? 'r' : 'rx');
    const ry = value(tag === 'circle' ? 'r' : 'ry');
    return outside(value('cx') - rx, value('cy') - ry) || outside(value('cx') + rx, value('cy') + ry);
  }
  const x = value('x');
  const y = value('y');
  return outside(x, y) || (tag === 'rect' && outside(x + value('width'), y + value('height')));
}

const cssTransform = /(?:^|[;{\s])(?:transform|translate|scale|rotate)\s*:/i;
const hasTransform = (values: Map<string, string>) => values.has('transform') || cssTransform.test(values.get('style') ?? '');

function inspect(markup: string, style: string) {
  const quizCopy = question.test(markup);
  const sheetTransforms = cssTransform.test(style)
    || [...markup.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].some(([, css]) => cssTransform.test(css ?? ''));
  let controls = 0;
  let assessment = false;
  let dynamic = false;
  let overflow = false;
  let defsDepth = 0;
  const svgDefContainer = /^(?:defs|symbol|marker|pattern|clippath|mask)$/;
  const boxes: (Box | undefined)[] = [];
  for (const [raw, name, attrs] of markup.matchAll(tags)) {
    if (!name) continue;
    const tag = name.toLowerCase();
    const rawAttrs = attrs!.replace(/\/$/, '');
    if (raw.startsWith('</')) {
      if (svgDefContainer.test(tag)) defsDepth = Math.max(0, defsDepth - 1);
      if (tag === 'svg' || tag === 'g') boxes.pop();
      continue;
    }
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const type = readAttributes(rawAttrs).get('type')?.toLowerCase() ?? 'text';
      if (type === 'hidden') continue;
      if (!['button', 'submit', 'reset'].includes(type)) controls++;
      if (tag === 'textarea' || (tag === 'input' && ['radio', 'checkbox', 'text', 'submit'].includes(type))) assessment = true;
    }
    if (tag === 'form' || (tag === 'button' && quizCopy)) assessment = true;
    if (/^(svg|canvas|button|details|img|math|script|video|audio)$/.test(tag) || linked.test(rawAttrs)) dynamic = true;
    const box = boxes.at(-1);
    if (svgDefContainer.test(tag)) {
      if (!raw.endsWith('/>')) defsDepth++;
    } else if (tag === 'svg' || tag === 'g') {
      const values = readAttributes(rawAttrs);
      const current = tag === 'svg' ? viewBox(values.get('viewbox')) : hasTransform(values) ? undefined : box;
      if (!raw.endsWith('/>')) boxes.push(current);
    } else if (!sheetTransforms && defsDepth === 0 && box && /^(rect|circle|ellipse|line|text|polygon|polyline)$/.test(tag)) {
      const values = readAttributes(rawAttrs);
      if (!hasTransform(values) && overflows(tag, values, box)) overflow = true;
    }
  }
  return { controls, assessment: assessment || (controls > 0 && quizCopy), dynamic, overflow };
}

const entities: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  le: '≤', ge: '≥', ne: '≠', plusmn: '±', times: '×', divide: '÷', minus: '−', middot: '·', deg: '°',
  infin: '∞', approx: '≈', equiv: '≡', rarr: '→', larr: '←', harr: '↔', sum: '∑', prod: '∏', radic: '√',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', omega: 'ω',
  Delta: 'Δ', Sigma: 'Σ', Omega: 'Ω', mdash: '—', ndash: '–', hellip: '…', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
};
const losslessTag = new RegExp(
  '^(?:div|section|article|header|footer|main|p|br|span|strong|b|em|i|small|mark'
    + '|blockquote|ul|li|h[1-6]|table|thead|tbody|tfoot|tr|th|td|hr)$',
);
const hiddenCss = new RegExp(
  '(?:display\\s*:\\s*none|visibility\\s*:\\s*(?:hidden|collapse)'
    + '|opacity\\s*:\\s*0(?:\\.0+)?(?:\\s*[;}\'"]|$)|content-visibility\\s*:\\s*hidden'
    + '|white-space\\s*:\\s*pre|::?(?:before|after)\\b|(?:^|[;{\\s])(?:content|counter-(?:reset|increment|set))\\s*:)',
  'i',
);
const hiddenAttr = /<[a-z][^>]*\s(?:hidden(?:\s*=|\s|\/|>)|aria-hidden\s*=\s*['"]?true\b|colspan\s*=|rowspan\s*=)/i;
function hasLossyMarkup(content: string) {
  for (const [, name] of content.matchAll(tags)) {
    if (name && !losslessTag.test(name.toLowerCase())) return true;
  }
  return hiddenAttr.test(content);
}
function plain(s: string): string | null {
  let lossy = false;
  const decoded = s.replace(tags, '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (raw, key: string) => {
    if (key.startsWith('#')) {
      const code = key[1] === 'x' || key[1] === 'X' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      if (Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      lossy = true;
      return raw;
    }
    const mapped = Object.hasOwn(entities, key) ? entities[key] : undefined;
    if (mapped === undefined) {
      lossy = true;
      return raw;
    }
    return mapped;
  });
  return lossy ? null : decoded.replace(/\s+/g, ' ').trim();
}

const mdUnsafeCell = /[*_`[\]<>\\$~|]|^(?:[#>-]|\d+\.)/;
function nativeContent(node: MicroCanvasNodeV2, markup: string): InteractiveNodeV2 {
  const { id, label = id } = node;
  const content = markup.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  if (hasLossyMarkup(content) || hiddenCss.test(markup) || hiddenCss.test(node.style ?? '')) return node;
  // Only transpose a single rectangular comparison table. Preserve surrounding prose and ragged rows as text.
  const table = content.replace(/<\/?(?:div|section|article)\b[^>]*>/gi, '').trim();
  if (/^<table\b/i.test(table) && /<\/table>$/i.test(table) && !/<(?:caption|table)\b/i.test(table.slice(1))) {
    const rawRows = table.split(/<tr\b[^>]*>/i).slice(1).map(row =>
      row.split(/<t[hd]\b[^>]*>/i).slice(1).map(plain));
    if (rawRows.some(row => row.some(cell => cell === null))) return node;
    const rows = rawRows as string[][];
    if (rows.some(row => row.some(cell => mdUnsafeCell.test(cell)))) return node;
    const header = rows[0];
    if (header && header.length > 1 && rows.length > 1 && rows.every(row => row.length === header.length)) {
      const dimensions = header.slice(1).map((text, i) => ({ id: `${id}_d${i}`, label: text }));
      const items = rows.slice(1).map((row, i) => ({
        id: `${id}_r${i}`, label: row[0]!, cells: Object.fromEntries(dimensions.map((d, j) => [d.id, row[j + 1]!])),
      }));
      return { kind: 'compare', id, label: header[0] ? `${label} · ${header[0]}` : label, dimensions, items };
    }
  }
  const blockBreak = /<(?:br|hr)\s*\/?>|<\/?(?:p|li|h[1-6]|div|section|article|header|footer|main|blockquote|tr)\b[^>]*>/i;
  const rawParagraphs = content.replace(/<\/t[hd]>/gi, ' ').split(blockBreak).map(plain);
  if (rawParagraphs.some(p => p === null)) return node;
  const paragraphs = (rawParagraphs as string[]).filter(Boolean);
  return paragraphs.length ? { kind: 'annotatedText', id, label, format: 'prose', paragraphs, segments: [] } : node;
}

// Restrict substitutions to paint values. Preserve text, identifiers, URL fragments, CSS fallbacks and scripts.
const monochrome = /^(?:#(?:000(?:000)?|fff(?:fff)?)|black|white|rgb\(\s*(?:0[,\s]+0[,\s]+0|255[,\s]+255[,\s]+255)\s*\))$/i;
const fixedHue = /^(?:#[a-f\d]{3,8}|(?:rgba?|hsla?|oklch|oklab|hwb)\([^()]+\)|red|blue|green|yellow|gr[ae]y|orange|purple)$/i;
function semantic(value: string, reject: () => void) {
  if (!monochrome.test(value.trim())) {
    if (fixedHue.test(value.trim())) reject();
    return value;
  }
  return /white|#f|255/i.test(value) ? 'var(--surface)' : 'var(--on-surface)';
}
function themeStyle(css: string, reject: () => void) {
  return css.replace(/(^|[;{])(\s*(?:background(?:-color)?|color|stroke|fill)\s*:\s*)([^;{}!]+)/gi,
    (_, delimiter, property, value) => delimiter + property + semantic(value, reject));
}
function themeMarkup(markup: string, reject: () => void) {
  let maskDepth = 0;
  return markup.replace(tags, (raw, name) => {
    if (!name) return raw;
    const tag = name.toLowerCase();
    if (tag === 'mask') {
      if (raw.startsWith('</')) maskDepth = Math.max(0, maskDepth - 1);
      else if (!raw.endsWith('/>')) maskDepth++;
      return raw;
    }
    if (maskDepth > 0 || raw.startsWith('</')) return raw;
    return raw.replace(attributes,
      (attr: string, key: string, quoted: string, single: string, bare: string) => {
        const value = quoted ?? single ?? bare;
        if (/^style$/i.test(key)) return attr.replace(value, () => themeStyle(value, reject));
        if (!/^(fill|stroke|color|stop-color)$/i.test(key)) return attr;
        return attr.replace(value, () => semantic(value, reject));
      });
  }).replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, start, css, end) => start + themeStyle(css, reject) + end);
}

function lintCanvas(
  node: MicroCanvasNodeV2, role: Role, findings: PedagogyLintFinding[], streamingState: InteractiveArtifactV2['streamingState'],
): InteractiveNodeV2 {
  function report(code: PedagogyLintCode, message: string, suggestion: string, fixed?: InteractiveNodeV2) {
    findings.push({ code, nodeId: node.id, severity: fixed ? 'warning' : 'error', message, suggestion });
    return fixed ?? node;
  }
  const field = node.markup != null ? 'markup' : node.html != null ? 'html' : 'svg';
  const markup = node[field] ?? '';
  const style = node.style ?? '';
  if (typeof markup !== 'string' || typeof style !== 'string' || typeof (node.script ?? '') !== 'string') {
    return report('INVALID_CANVAS', '画布内容格式无效', '请使用字符串提供画布、样式和脚本。');
  }
  const { controls, assessment, dynamic, overflow } = inspect(markup, style);
  if (role === 'demo' && (assessment || /\b(?:MangekyoBridge|bridge)\s*\.\s*submit\s*\(/.test(node.script ?? ''))) {
    return report('DEMO_ASSESSMENT_LEAK', '演示画布内含作答表单', '请将选择题或填空移到独立的练习。');
  }
  if (controls > 3) {
    return report('EXCESSIVE_CANVAS_CONTROLS', `画布内有 ${controls} 个独立控件`, '请保留至多三个控件，或用 MangekyoCanvas.drag 直接操作图形。');
  }
  if (overflow) {
    return report('SVG_VIEWBOX_OUT_OF_BOUNDS', '图形超出 SVG viewBox', '请调整图形坐标或扩大 viewBox。');
  }
  const script = node.script?.trim().replace(/^(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*/, '');
  if (streamingState !== 'streaming' && !dynamic && !controls && !script && !node.calcHandles?.length) {
    const native = nativeContent(node, markup);
    if (native !== node) {
      return report('STATIC_MICRO_CANVAS_DOWNGRADED', `静态内容已转为 NativeKit ${native.kind}`, '静态文字或表格请直接使用原生块。', native);
    }
  }
  let fixedHueFound = false;
  const reject = () => {
    fixedHueFound = true;
  };
  const themed = themeMarkup(markup, reject);
  const css = themeStyle(style, reject);
  if (fixedHueFound) {
    return report('HARDCODED_DEAD_COLOR', '画布含固定色值', '请按图形含义选用 var(--primary) 等主题色。');
  }
  if (themed === markup && css === style) return node;
  const fixed = { ...node, [field]: themed, ...(css !== style ? { style: css } : {}) };
  return report('HARDCODED_DEAD_COLOR', '已替换固定黑白色', '请使用 M3E 主题色。', fixed);
}

/** ArtifactPedagogyLinter runs after security checks, without evaluating any generated code. */
export function lintArtifactPedagogy(view: InteractiveArtifactV2, options: { role?: Role } = {}) {
  const role = options.role ?? (view.capture?.slots?.length ? 'practice' : 'demo');
  const findings: PedagogyLintFinding[] = [];
  const sections = view.sections.map(section => ({
    ...section,
    nodes: section.nodes.map(node => node.kind === 'micro_canvas' ? lintCanvas(node, role, findings, view.streamingState) : node),
  }));
  const repaired = findings.length ? { ...view, sections } : view;
  if (findings.some(f => f.severity === 'warning')) {
    const verified = verifyArtifactSecurityAndBindings(repaired);
    if (!verified.ok) {
      findings.push({ code: 'INVALID_CANVAS', severity: 'error', nodeId: view.id, message: verified.error, suggestion: '请精简画布。' });
    }
  }
  const error = findings.find(f => f.severity === 'error');
  if (error) {
    const { code, nodeId, message, suggestion } = error;
    return {
      ok: false as const, view, findings, error: `${nodeId}: ${message}`,
      selfHeal: { code, path: `sections[].nodes[${nodeId}]`, rule: message, suggestion },
    };
  }
  return { ok: true as const, view: repaired, findings, warnings: findings.map(f => `${f.nodeId}: ${f.message}`) };
}

export function lintTextbookBlocksPedagogy(blocks: readonly { id: string; body: unknown }[]) {
  const errors: string[] = [];
  const repaired = blocks.map(block => {
    const { body } = block;
    if (!isRecord(body) || body.kind !== 'interaction' || !isRecord(body.view) || body.view.version === 1) return block;
    const normalized = normalizeArtifact(body.view);
    if (!normalized.ok || normalized.view.version !== 2) {
      errors.push(`${block.id} 的交互图解结构无效。`);
      return block;
    }
    const view = normalized.view;
    const complete = view.streamingState === 'streaming' ? { ...view, streamingState: 'complete' as const } : view;
    const lint = lintArtifactPedagogy(complete, { role: 'demo' });
    if (!lint.ok) errors.push(`${block.id} · ${lint.error}。${lint.selfHeal.suggestion}`);
    return lint.ok && (lint.findings.length || complete !== view) ? { ...block, body: { ...body, view: lint.view } } : block;
  });
  return { ok: !errors.length, errors, blocks: repaired };
}
