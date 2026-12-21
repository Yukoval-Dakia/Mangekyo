import { isSymRoleTone } from './inline.ts';
import { isMathExpr } from '../math-expr.ts';
import { hasForbiddenCanvasCode } from '../normalize.ts';
import {
  MKX_VERSION, type MkxAttribute, type MkxDocument, type MkxElement, type MkxNode, type MkxOptions, type MkxValidation,
} from '@mangekyo/contracts/presentation';
import { exceedsMkxBudget, MKX_SYM_KEY_RE, parseMkx } from './parser.ts';
import {
  checkMkxCaptures, forbiddenMkxAssessmentText, hasForbiddenMkxAssessmentNode, hasUnsafeMkxAssessmentSource,
  isCaptureTag, validCaptureAttribute,
} from './assessment.ts';
import { simBindings } from './sim.ts';
import { sanitizeStreamingSvgPath } from './svg-path.ts';
import { raw } from './values.ts';

export { MKX_SYM_KEY_RE };
export const MKX_TOKENS = {
  tone: ['primary', 'accent', 'warn', 'positive', 'negative', 'muted'],
  surface: ['flat', 'low', 'card', 'stage'],
  gap: ['xs', 'sm', 'md', 'lg'],
  pad: ['xs', 'sm', 'md', 'lg'],
  ratio: ['1:1', '3:2', '2:1', '1:2'],
} as const;

const layout = {
  Stack: ['align'], Row: ['align', 'wrap'], Split: [], Grid: ['columns', 'cols'],
  Card: ['subtitle'], Callout: ['icon'], Fold: ['open', 'summary'],
  Tabs: ['active', 'bind'], Tab: ['value'], Stepper: ['active', 'bind'], Step: ['value'],
  Compare: ['before', 'after'], Timeline: [], Metric: ['value', 'unit', 'delta', 'precision', 'emphasis'],
  Slider: ['bind', 'min', 'max', 'step', 'value', 'unit', 'ticks', 'marks'],
  Toggle: ['bind', 'value', 'checked'], Preset: ['set', 'values', 'transition'],
  Clock: ['name', 'from', 'to', 'min', 'max', 'duration', 'speed', 'loop', 'autoplay', 'controls'],
  PredictGate: ['skippable', 'prompt', 'reveal'], Formula: ['expr', 'syms', 'display'],
  Sym: [], SymVal: ['fallback', 'unit', 'precision'],
};

const endpoints = ['x1', 'y1', 'x2', 'y2'];
const shapes = {
  Stage: ['viewBox', 'width', 'height', 'origin', 'transition'],
  Group: ['transform', 'translate', 'rotate', 'scale'],
  Line: endpoints, Arrow: [...endpoints, 'from', 'to', 'bend', 'shorten'],
  Rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
  Point: ['x', 'y', 'r'], Circle: ['cx', 'cy', 'r'], Ellipse: ['cx', 'cy', 'rx', 'ry'],
  Path: ['d'], Polygon: ['points'], Arc: ['cx', 'cy', 'r', 'start', 'end', 'startAngle', 'endAngle'],
  Label: ['x', 'y', 'text', 'anchor', 'textAnchor', 'at', 'on', 'side', 'offset', 'halo', 't'],
  Axes: [
    'domainX', 'domainY', 'pad', 'grid', 'xTicks', 'yTicks',
    'origin', 'xMin', 'xMax', 'yMin', 'yMax', 'xStep', 'yStep', 'xLabel', 'yLabel',
  ],
  Curve: ['expr', 'xExpr', 'yExpr', 'parametric', 'fillTo', 'fillOpacity', 'from', 'to', 'xMin', 'xMax', 'samples'],
};
const attributes: Record<string, readonly string[]> = {
  ...layout, ...shapes, SymbolRole: [],
  Repeat: ['var', 'from', 'to', 'step', 'count', 'over'],
  Drag: [
    'bind', 'state', 'target', 'axis', 'mode', 'bounds', 'snap', 'path', 'x', 'y', 'cx', 'cy',
    'handle', 'readout', 'unit', 'precision',
  ],
  State: ['name', 'initial', 'value'], Derive: ['name', 'expr', 'value'],
  Sim: ['width', 'height', 'fps', 'controls', 'bind'],
};
export const MKX_LAYOUT_TAGS = Object.keys(layout);
export const MKX_SVG_TAGS = Object.keys(shapes);
export const MKX_TAGS = Object.keys(attributes);
export const MKX_MAX_SLIDERS = 3;

export function isMkxRoot(node: MkxNode): node is MkxElement {
  return node.kind === 'element' && (
    MKX_LAYOUT_TAGS.includes(node.tag) || node.tag === 'Stage' || node.tag === 'Sim' ||
    (node.tag === 'Repeat' && node.children.some(isMkxRoot))
  );
}

const common = new Set(['id', 'label', 'title', 'sym', 'visible', 'muted', 'highlight']);
const links = new Set(['href', 'xlink:href', 'src']);
const svg = new Set(['stroke', 'fill', 'strokeWidth', 'opacity', 'dash', 'markerEnd', 'markerStart', 'clipPath']);
const paint = new Set(['stroke', 'fill', 'markerEnd', 'markerStart', 'clipPath']);
const paintTokens = [...MKX_TOKENS.tone, 'currentColor', 'none'];
const localRef = /^#mk-[\w.:-]+$/;
const linkVariable = /^var\(--[\w-]+\)$/;
const url = /^url\(\s*(["']?)(\S+?)\1\s*\)$/i;
const unsafe = /(?:https?|javascript|vbscript|data|file|ftp|blob)\s*:|^\s*\/\/|@calc_|assessment[_-]?contract/i;

function validKey(key: string) {
  return MKX_SYM_KEY_RE.test(key) && !['__proto__', 'prototype', 'constructor'].includes(key);
}

function validVariable(name: MkxAttribute | undefined) {
  return typeof name === 'string' && /^[A-Za-z_]\w*$/.test(name) && validKey(name) && !['e', 'E', 'pi', 'PI'].includes(name);
}

function validFormula(value: string) {
  for (const match of value.matchAll(/\\sym\s*\{([^}]*)\}?/g)) {
    if (!match[0].endsWith('}') || !validKey(match[1]!)) return false;
  }
  return true;
}

/** A literal map, not an arbitrary object expression. Keep TeX backslashes intact. */
export function parseMkxSyms(value: string): Record<string, string> | undefined {
  const body = value.trim();
  if (!body.startsWith('{') || !body.endsWith('}')) return;
  const result: Record<string, string> = Object.create(null);
  const pair = /\s*(?:"([^"]+)"|'([^']+)'|([\w.:-]+))\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*(,|$)/y;
  const entries = body.slice(1, -1).trim();
  while (pair.lastIndex < entries.length) {
    const match = pair.exec(entries);
    if (!match) return;
    const key = match[1] ?? match[2] ?? match[3]!;
    if (!validKey(key) || Object.hasOwn(result, key)) return;
    result[key] = (match[4] ?? match[5]!).replace(/\\(["'\\])/g, '$1');
  }
  return result;
}

// Presets are literal assignments to existing numeric state, never JS objects.
export function parseMkxPreset(value: string): Record<string, string> | undefined {
  const body = value.trim().replace(/^\{([\s\S]*)\}$/, '$1');
  const patch: Record<string, string> = Object.create(null);
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= body.length; i++) {
    const c = body[i];
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (depth < 0 || (i === body.length && depth !== 0)) return;
    if (depth || (i < body.length && c !== ',' && c !== ';')) continue;
    const pair = body.slice(start, i);
    start = i + 1;
    const match = /^\s*(["']?)([A-Za-z_]\w*)\1\s*[:=]\s*(.+)$/.exec(pair);
    if (!match || !validKey(match[2]!) || Object.hasOwn(patch, match[2]!) || !isMathExpr(match[3]!)) return;
    patch[match[2]!] = match[3]!;
  }
  return patch;
}

function safeList(value: string, field?: string): boolean {
  try {
    const list: unknown = JSON.parse(value);
    function valid(item: unknown, depth: number): boolean {
      if (Array.isArray(item)) return depth < (field ? 1 : 3) && item.every(child => valid(child, depth + 1));
      return Number.isFinite(item) || (typeof item === 'string' && validKey(item));
    }
    if (!Array.isArray(list) || (field && list.length > 256)) return false;
    if (field && ['domainX', 'domainY', 'at', 'shorten'].includes(field) && list.length !== 2) return false;
    if (field === 'pad' && ![1, 2, 4].includes(list.length)) return false;
    return valid(list, 0);
  } catch {
    return false;
  }
}

export type MkxAttributeRepair = { readonly tag: string; readonly key: string; readonly values: readonly string[] };
type AttributeFailure = { error: string; repair: MkxAttributeRepair };
type ValidationResult = MkxValidation & { repair?: MkxAttributeRepair };

function attributeError(tag: string, key: string, attr: MkxAttribute): string | AttributeFailure | undefined {
  const unsupported = `Unsupported mkx attribute: <${tag} ${key}>`;
  const invalid = `Invalid mkx attribute value: <${tag} ${key}>`;
  const literal = typeof attr === 'string';
  const received = () => JSON.stringify(typeof attr === 'object' ? `{${attr.expr}}` : attr).slice(0, 100);
  // check() has admitted the tag. Only enum rules with a known key can supply repair values.
  const expected = (values: readonly string[], rule = `请用引号填写下列值之一：${values.join(' | ')}。`) => ({
    error: `${invalid} ${received()}，${rule}`,
    repair: { tag, key, values: [...values] },
  });
  if (tag === 'Clock') {
    if (!layout.Clock.includes(key)) return unsupported;
    if (key === 'name') return validVariable(attr) ? undefined : invalid;
    const value = typeof attr === 'object' ? attr.expr.trim() : String(attr);
    if (key === 'loop' && literal && ['pingpong', 'wrap', 'once'].includes(attr)) return;
    if (['loop', 'autoplay', 'controls'].includes(key)) return ['true', 'false'].includes(value) ? undefined : invalid;
    if (literal && !Number.isFinite(Number(value))) return invalid;
    return !['true', 'false'].includes(value) && isMathExpr(value) ? undefined : invalid;
  }
  if (tag === 'SymbolRole') {
    if (key === 'tone') return isSymRoleTone(attr) ? undefined : expected(MKX_TOKENS.tone.filter(isSymRoleTone));
    if (key !== 'sym') return unsupported;
    return literal && validKey(attr) && !unsafe.test(attr) ? undefined : invalid;
  }
  if (key === 'measure' && tag === 'Stack') return attr === 'text' || attr === 'wide' ? undefined : expected(['text', 'wide']);
  if (key === 'mode' && (tag === 'Drag' || tag === 'Compare')) {
    const modes = tag === 'Drag' ? ['angle', 'onPath'] : ['columns', 'rows'];
    return literal && modes.includes(attr) ? undefined : expected(modes);
  }
  if (tag === 'Drag' && key === 'handle') {
    const handles = ['ring', 'knob', 'rail'];
    return literal && handles.includes(attr) ? undefined : expected(handles);
  }
  if ((tag === 'Drag' && key === 'readout') || (tag === 'Curve' && key === 'parametric')) {
    return attr === true || attr === 'true' || attr === 'false' ? undefined : invalid;
  }
  if (tag === 'Metric' && key === 'emphasis') {
    return attr === 'primary' || attr === 'secondary' ? undefined : expected(['primary', 'secondary']);
  }
  if (tag === 'Label' && key === 'side') {
    const sides = ['auto', 'top', 'bottom', 'left', 'right'];
    return literal && sides.includes(attr) ? undefined : expected(sides);
  }
  if (tag === 'Axes' && key === 'grid') {
    const flag = typeof attr === 'object' ? attr.expr.trim() : String(attr);
    return flag === 'true' || flag === 'false' ? undefined : invalid;
  }
  if (tag === 'Axes' && key === 'pad' && (!literal || attr.trimStart().startsWith('[') || Number.isFinite(Number(attr)))) {
    return validValue(tag, key, attr) ? undefined : invalid;
  }
  if (key === 'compact' && tag === 'Metric') return attr === true ? undefined : invalid;
  if (tag === 'Sym' || tag === 'SymVal') {
    if (key === 'id' || key === 'sym') return literal && validKey(attr) && !unsafe.test(attr) ? undefined : invalid;
    if (links.has(key)) return unsupported;
  }
  if (Object.hasOwn(MKX_TOKENS, key)) {
    const tokens: readonly string[] = MKX_TOKENS[key as keyof typeof MKX_TOKENS];
    return literal && tokens.includes(attr) ? undefined : expected(tokens);
  }
  if (links.has(key)) return literal && (localRef.test(attr) || linkVariable.test(attr)) ? undefined : invalid;
  const drawing = Object.hasOwn(shapes, tag) && svg.has(key);
  if (!common.has(key) && !drawing && !attributes[tag]?.includes(key)) return unsupported;
  if (paint.has(key)) {
    if (literal && !unsafe.test(attr) && (paintTokens.includes(attr) || localRef.test(url.exec(attr)?.[2] ?? attr))) return;
    return expected(paintTokens, `只允许 ${paintTokens.join(' | ')} 或本地引用 #mk-...、url(#mk-...)。`
      + '禁止 hex 色值、CSS 色名和 var(--...)。');
  }
  return validValue(tag, key, attr) ? undefined : invalid;
}

function validValue(tag: string, key: string, attr: MkxAttribute): boolean {
  const literal = typeof attr === 'string';
  if (key === 'target' || key === 'state') {
    return literal && !unsafe.test(attr) && attr.split(/[,\s]+/).every(validKey);
  }
  if (key === 'sym') return literal && validKey(attr);
  if (key === 'highlight' || key === 'muted') {
    return attr === true || (literal ? ['true', 'false'].includes(attr) : isMathExpr(attr.expr));
  }
  if (tag === 'Label' && key === 'halo') {
    if (literal) return ['none', 'true', 'false'].includes(attr);
    return attr === true || ['true', 'false'].includes(attr.expr.trim()) || isMathExpr(attr.expr);
  }
  if (attr === true) return ['skippable', 'controls', 'display', 'open', 'wrap', 'checked', 'visible'].includes(key);
  const value = literal ? attr : attr.expr;
  if (key === 'transition') {
    const ms = Number(value.trim().replace(/^-\s+/, '-'));
    if (literal && !Number.isFinite(ms)) return false;
    return !['true', 'false'].includes(value.trim()) && !(ms < 0) && isMathExpr(value);
  }
  if (unsafe.test(value)) return false;
  if (/url\s*\(/i.test(value)) return false;
  if ((tag === 'Label' && key === 'at') || (tag === 'Arrow' && key === 'shorten')) {
    if (value.trimStart().startsWith('[')) return safeList(value, key);
  }
  if ((tag === 'Label' && (key === 'at' || key === 'on')) || (tag === 'Arrow' && (key === 'from' || key === 'to'))) {
    return literal && validKey(value.replace(/^#/, ''));
  }
  if ((tag === 'Label' && (key === 'offset' || key === 't')) || (tag === 'Arrow' && (key === 'bend' || key === 'shorten'))) {
    return isMathExpr(value);
  }
  if (tag === 'Preset' && (key === 'set' || key === 'values') && !literal) return !!parseMkxPreset(value);
  if (key === 'syms') return !!parseMkxSyms(value);
  if (key === 'd') return literal && !!sanitizeStreamingSvgPath(value);
  if (tag === 'Formula' && key === 'expr') return literal && validFormula(value);
  if (key === 'name') return literal && /^[A-Za-z_]\w*$/.test(value) && validKey(value);
  if (tag === 'Sim' && key === 'bind') return !!simBindings(attr);
  if (tag === 'Sim' && ['width', 'height', 'fps'].includes(key)) {
    return /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= (key === 'fps' ? 60 : 4096);
  }
  if (['domainX', 'domainY', 'pad', 'xTicks', 'yTicks', 'over', 'ticks', 'marks'].includes(key)) {
    if (value.trimStart().startsWith('[')) return safeList(value, key);
    return key !== 'over' && isMathExpr(value);
  }
  if (tag === 'Curve' && key === 'fillTo') return attr === 'axis' || isMathExpr(value);
  if (tag === 'Curve' && ['xExpr', 'yExpr', 'fillOpacity'].includes(key)) return isMathExpr(value);
  if (tag === 'Drag' && key === 'precision') return isMathExpr(value);
  if (key === 'expr' || (tag === 'Repeat' && ['count', 'from', 'to', 'step'].includes(key))) return isMathExpr(value);
  if (literal) return !/^(?:#[\da-f]{3,8}|[+-]?[\d.]+px)$/i.test(value.trim());
  if (['origin', 'snap', 'bounds', 'points', 'bind', 'viewBox', 'translate'].includes(key) && value.trimStart().startsWith('[')) {
    return safeList(value);
  }
  return isMathExpr(value);
}

export function validateMkxDocument(doc: MkxDocument, rawSource: string, options: MkxOptions = {}): ValidationResult {
  if (doc.protocol !== 'mkx' || doc.version !== MKX_VERSION) return { ok: false, error: 'Unsupported mkx version' };
  const { mode = 'presentation', declaredSlots, streaming = false } = options;
  const capture = mode === 'assessment' || mode === 'prompt';
  if (exceedsMkxBudget(rawSource, mode)) return { ok: false, error: mode === 'prompt' ? 'mkx exceeds 8 KiB' : 'mkx exceeds 16 KiB' };
  if (capture && (hasUnsafeMkxAssessmentSource(rawSource) || hasForbiddenCanvasCode(rawSource))) {
    return { ok: false, error: 'Reserved or unsafe assessment content' };
  }
  if (doc.errors.length) return { ok: false, error: doc.errors[0]! };
  if (/assessment[_-]?contract|@calc_/i.test(rawSource)) return { ok: false, error: 'Reserved teaching protocol' };
  if (
    capture && !doc.complete &&
    forbiddenMkxAssessmentText(rawSource.replace(/\b(?:bindSlot|bindPath)\s*=\s*(?:"[^"]*"|'[^']*')/g, ''))
  ) {
    return { ok: false, error: 'Reserved or unsafe assessment content' };
  }
  let sliders = 0;
  let skippable: boolean | undefined;
  const roots = new Set(doc.children);
  function check(node: MkxElement): string | AttributeFailure | undefined {
    const { tag, attrs } = node;
    if (!Object.hasOwn(attributes, tag) && !(capture && isCaptureTag(tag))) return `Unsupported mkx element: <${tag}>`;
    if (tag === 'Clock') {
      if (mode === 'assessment') return 'Clock is forbidden in assessment';
      if (attrs.name === undefined || node.children.length) return 'Clock requires a name and no children';
    }
    if (tag === 'Curve') {
      const needsPair = attrs.expr === undefined || attrs.parametric === true || attrs.parametric === 'true' ||
        attrs.xExpr !== undefined || attrs.yExpr !== undefined;
      if (needsPair && (attrs.xExpr === undefined || attrs.yExpr === undefined)) {
        return 'Curve requires expr or both xExpr and yExpr';
      }
    }
    if (tag === 'Repeat') {
      if (!validVariable(attrs.var)) return 'Invalid Repeat variable';
      const range = attrs.from !== undefined || attrs.to !== undefined || attrs.step !== undefined;
      if (Number(attrs.over !== undefined) + Number(attrs.count !== undefined) + Number(range) !== 1 ||
          (range && (attrs.from === undefined || attrs.to === undefined))) return 'Invalid Repeat range';
    }
    if (capture && tag === 'PredictGate') return 'PredictGate is presentation-only';
    if (attrs.measure !== undefined && !roots.has(node)) return 'measure requires a root Stack';
    if (tag === 'SymbolRole' && (
      !node.selfClosing || node.children.length || attrs.sym === undefined || attrs.tone === undefined
    )) {
      return 'SymbolRole requires a self-closing declaration with sym and tone';
    }
    if (tag === 'Compare') {
      const pairs = [attrs.before, attrs.after].filter(
        a => typeof a === 'object' || (typeof a === 'string' && a.trim()),
      );
      const children = node.children.filter(n => n.kind !== 'text' || n.text.trim());
      const peer = (n: MkxNode) => n.kind === 'element' && ((capture && isCaptureTag(n.tag)) || isMkxRoot(n));
      const total = pairs.length + children.length;
      if (!children.every(peer) || (streaming && !node.closed ? total > 2 : total !== 2)) {
        return 'Compare requires two peers';
      }
    }
    if ((tag === 'Sym' || tag === 'SymVal') && attrs.id === undefined) return `Missing mkx attribute: <${tag} id>`;
    if (tag === 'Slider' && !(capture && attrs.bindSlot) && ++sliders > MKX_MAX_SLIDERS) return 'Too many sliders';
    if (tag === 'PredictGate') {
      const flag = attrs.skippable;
      if (
        flag !== undefined &&
        flag !== true &&
        flag !== 'true' &&
        !(typeof flag === 'object' && flag.expr.trim() === 'true')
      ) {
        return 'PredictGate must be skippable';
      }
    }
    if (tag === 'Sim' && (node.children.length || exceedsMkxBudget(node.raw ?? '') || hasForbiddenCanvasCode(node.raw ?? '', 'sim'))) {
      return 'Invalid Sim body';
    }
    for (const [key, attr] of Object.entries(attrs)) {
      if (mode === 'prompt' && key === 'skippable') {
        const flag = typeof attr === 'object' ? attr.expr.trim() : String(attr);
        if (skippable !== undefined || !doc.children.includes(node) || !['true', 'false'].includes(flag)) {
          return 'Invalid prompt skippable flag';
        }
        skippable = flag === 'true';
        continue;
      }
      if (capture && validCaptureAttribute(tag, key, attr)) continue;
      const error = attributeError(tag, key, attr);
      if (error) return error;
    }
    return;
  }

  const pending = doc.children.map(node => ({ node, depth: 0 }));
  while (pending.length) {
    const { node, depth } = pending.pop()!;
    if (capture && hasForbiddenMkxAssessmentNode(node)) {
      return { ok: false, error: 'Reserved or unsafe assessment content' };
    }
    if (node.kind === 'element') {
      const next = depth + Number(node.tag === 'Repeat');
      if (next > 2) return { ok: false, error: 'Repeat nesting exceeds two levels' };
      if (depth && (['State', 'Derive', 'Clock', 'Sim', 'Slider', 'SymbolRole'].includes(node.tag) ||
          node.attrs.bindSlot !== undefined || node.attrs.bindPath !== undefined)) {
        return { ok: false, error: `Forbidden inside Repeat: <${node.tag}>` };
      }
      const failure = check(node);
      if (typeof failure === 'string') return { ok: false, error: failure };
      if (failure) {
        const paintMismatch = !capture && (failure.repair.key === 'fill' || failure.repair.key === 'stroke');
        return mode === 'prompt' || paintMismatch ? { ok: false, ...failure } : { ok: false, error: failure.error };
      }
      for (const child of node.children) pending.push({ node: child, depth: next });
    } else if (node.kind === 'expr' && !isMathExpr(node.expr)) {
      return { ok: false, error: 'Invalid interpolation' };
    }
  }
  if (capture) {
    const result = checkMkxCaptures([doc], declaredSlots, undefined, mode === 'prompt');
    if (!result.ok) return result;
  }
  return mode === 'prompt' ? { ok: true, doc, skippable: skippable ?? true } : { ok: true, doc };
}

export function validateMkxSource(source: string, options?: MkxOptions): ValidationResult {
  return validateMkxDocument(parseMkx(source, options), source, options);
}

/** Extra preflight for newly authored illustrations. The wire format also
 * carries fragments, captured answers and old pages. It remains readable
 * independently of whether a new model answer may promise interactivity. */
export function validateMkxIllustration(source: string, doc = parseMkx(source)):
  ValidationResult & { control?: 'Slider' | 'Toggle' } {
  const checked = validateMkxDocument(doc, source);
  if (!checked.ok) return checked;
  if (!doc.children.some(isMkxRoot)) return { ok: false, error: 'mkx illustration requires a visible root element' };
  const writable = new Map<string, boolean>();
  const controls: MkxElement[] = [];
  function collect(children: readonly MkxNode[]) {
    for (const node of children) {
      if (node.kind !== 'element') continue;
      if (node.tag === 'State' || node.tag === 'Derive' || node.tag === 'Clock') {
        const name = raw(node.attrs.name ?? node.attrs.id);
        writable.set(name, !writable.has(name) && node.tag === 'State');
      } else if (node.tag === 'Slider' || node.tag === 'Toggle') controls.push(node);
      collect(node.children);
    }
  }
  collect(doc.children);
  // Declaration order is immaterial. Match the block-local State check
  // used by the renderer when applying changes to a plain control.
  for (const { attrs, tag } of controls) {
    const key = raw(attrs.bind);
    if (validKey(key) && writable.get(key)) continue;
    const target = validKey(key) ? ' ' + key : '';
    const control = tag === 'Slider' ? 'Slider' : 'Toggle';
    return { ok: false, control, error: `<${control} bind> requires one writable State${target}` };
  }
  return checked;
}
