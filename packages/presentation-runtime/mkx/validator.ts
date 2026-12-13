import { isValidMathExpr } from '../math-expr.ts';
import { hasForbiddenCanvasCode } from '../normalize.ts';
import type { MkxAttribute, MkxDocument, MkxElement, MkxNode } from './parser.ts';
import { isCompleteSvgPath } from './svg-path.ts';

export type MkxError =
  | 'invalid-header'
  | 'incomplete-block'
  | 'invalid-syntax'
  | 'block-too-large'
  | 'unknown-component'
  | 'invalid-attribute'
  | 'unsafe-content'
  | 'invalid-expression'
  | 'invalid-symbol'
  | 'invalid-path'
  | 'slider-limit'
  | 'predict-gate-not-skippable'
  | 'assessment-forbidden';

const LAYOUT = {
  Stack: [],
  Row: ['align', 'justify'],
  Split: [],
  Grid: ['columns'],
  Card: [],
  Callout: [],
  Fold: ['open', 'summary'],
  Tabs: ['defaultTab', 'bind'],
  Tab: ['value'],
  Stepper: ['step', 'bind'],
  Step: ['value'],
  Compare: ['before', 'after', 'left', 'right'],
  Timeline: [],
  Metric: ['value', 'unit', 'precision'],
  Slider: ['min', 'max', 'step', 'value', 'default', 'bind'],
  Toggle: ['value', 'default', 'bind'],
  Preset: ['name', 'values'],
  PredictGate: ['prompt', 'skippable', 'reveal'],
} as const;

const SVG = {
  Stage: ['viewBox', 'width', 'height', 'origin'],
  Group: ['transform'],
  Line: ['x1', 'x2', 'y1', 'y2'],
  Arrow: ['x1', 'x2', 'y1', 'y2', 'headSize'],
  Rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
  Circle: ['cx', 'cy', 'r'],
  Ellipse: ['cx', 'cy', 'rx', 'ry'],
  Path: ['d'],
  Polygon: ['points'],
  Arc: ['cx', 'cy', 'r', 'start', 'end', 'startAngle', 'endAngle'],
  Label: ['x', 'y', 'text', 'value', 'anchor'],
  Axes: ['x', 'y', 'origin', 'xMin', 'xMax', 'yMin', 'yMax', 'xStep', 'yStep', 'xLabel', 'yLabel'],
  Curve: ['expr', 'xMin', 'xMax', 'samples'],
} as const;

const COMPONENTS: Readonly<Record<string, readonly string[]>> = {
  ...LAYOUT,
  ...SVG,
  Sym: [],
  SymVal: ['fallback'],
  Formula: ['expr', 'syms'],
  Drag: ['x', 'y', 'bind', 'axis', 'mode', 'bounds', 'snap', 'path'],
  State: ['name', 'initial', 'value', 'default'],
  Derive: ['name', 'expr', 'value'],
  Sim: ['width', 'height', 'fps', 'controls', 'bind'],
};
const TOKENS: Readonly<Record<string, readonly string[]>> = {
  tone: ['primary', 'accent', 'warn', 'positive', 'negative', 'muted'],
  surface: ['flat', 'low', 'card', 'stage'],
  gap: ['xs', 'sm', 'md', 'lg'],
  pad: ['xs', 'sm', 'md', 'lg'],
  ratio: ['1:1', '3:2', '2:1', '1:2'],
};
const COMMON = new Set(['id', 'title', 'label', 'sym']);
const PAINT = new Set(['fill', 'stroke', 'markerStart', 'markerMid', 'markerEnd', 'clipPath', 'mask', 'filter']);
const SVG_NUMBERS = new Set(['strokeWidth', 'opacity', 'fillOpacity', 'strokeOpacity']);
const URL_ATTRS = new Set(['src', 'href', 'xlink:href']);
const SVG_COORDINATES = new Set([
  'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height',
  'headSize', 'start', 'end', 'startAngle', 'endAngle', 'xMin', 'xMax', 'yMin', 'yMax', 'xStep', 'yStep', 'samples',
]);
const NUMERIC_ATTRS = new Set([
  ...SVG_NUMBERS, ...SVG_COORDINATES, 'min', 'max', 'step', 'columns', 'precision', 'initial', 'fps',
]);
const BOOLEAN_ATTRS = new Set(['open', 'skippable']);
const VECTOR_ATTRS = new Set(['origin', 'bounds', 'snap', 'points']);
const IDENTIFIER = /^[A-Za-z_]\w*$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const ASSESSMENT = /\bassessment_contract\b/i;
const FORM_COMPONENT = /^(?:form|input|select|option|textarea|button|fieldset|legend|datalist|quiz|multiplechoice|choice)$/i;
const PROTOCOL = /\b(?:javascript|data|https?)\s*:/i;
const URL_FUNCTION = /\burl\s*\(/i;
const RAW_HTML = /<\/?[A-Za-z][^>]*>|<!--|<!DOCTYPE/i;
const LOCAL_URL = /^(?:#mk-[A-Za-z0-9_.:-]+|var\(--[A-Za-z0-9_-]+\))$/;
const LOCAL_PAINT = /^url\(\s*(?:"(#mk-[A-Za-z0-9_.:-]+)"|'(#mk-[A-Za-z0-9_.:-]+)'|(#[^\s)'"]+|var\(--[\w-]+\)))\s*\)$/i;
const NUMBER = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
const STATIC_NUMBER = new RegExp(`^${NUMBER}$`);
const NUMBER_LIST = new RegExp(`^${NUMBER}(?:[\\s,]+${NUMBER})*$`);
const SVG_TRANSFORM = new RegExp(
  `^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\\(\\s*${NUMBER}(?:[\\s,]+${NUMBER})*\\s*\\)[\\s,]*)+$`,
);
export const SYM_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function sanitizeSymKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  return SYM_KEY_RE.test(key) && !RESERVED.has(key) ? key : null;
}

function safeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value) && !RESERVED.has(value.toLowerCase());
}

function readJson(source: string): unknown {
  try {
    return JSON.parse(source) as unknown;
  } catch {
    return undefined;
  }
}

/** Decode the Formula syms literal without evaluating it. */
export function parseMkxFormulaSymbols(source: string): Readonly<Record<string, string>> | null {
  if (!source.startsWith('{') || !source.endsWith('}')) return null;
  const body = source.slice(1, -1).trimEnd();
  const entry = /\s*(?:"([^"]+)"|'([^']+)'|([\w.:-]+?))\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*(,|$)/y;
  const values: Record<string, string> = Object.create(null);
  while (entry.lastIndex < body.length) {
    const match = entry.exec(body);
    if (!match) return null;
    const rawKey = match[1] ?? match[2] ?? match[3];
    const key = sanitizeSymKey(rawKey);
    if (!key || key !== rawKey || Object.hasOwn(values, key)) return null;
    const literal = match[4]!;
    values[key] = literal.slice(1, -1).replace(/\\([\\'"])/g, '$1');
  }
  return values;
}

function hasExternalUrl(value: string): boolean {
  return PROTOCOL.test(value.replace(/[\u0000-\u001F\u007F]/g, ''));
}

function isSafeReference(value: string): boolean {
  const match = LOCAL_PAINT.exec(value);
  return !!match && LOCAL_URL.test(match[1] ?? match[2] ?? match[3] ?? '');
}

function isFiniteNumber(value: string): boolean {
  return STATIC_NUMBER.test(value) && Number.isFinite(Number(value));
}

function numericList(value: string): number[] | null {
  const text = value.trim();
  if (!NUMBER_LIST.test(text)) return null;
  const numbers = text.split(/[\s,]+/).map(Number);
  return numbers.every(Number.isFinite) ? numbers : null;
}

function isNumericVector(value: unknown, nested = false): boolean {
  return Array.isArray(value) && value.every(item =>
    Number.isFinite(item) || (!nested && Array.isArray(item) && isNumericVector(item, true)),
  );
}

function isSafeStateMap(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, item]) => safeIdentifier(key) && (Number.isFinite(item) || typeof item === 'boolean'));
}

function isSafeSimControls(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every(item => {
    if (safeIdentifier(item)) return true;
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    return Object.entries(item).every(([name, field]) => {
      if (name === 'name' || name === 'bind') return safeIdentifier(field);
      if (name === 'label') return typeof field === 'string' && !hasExternalUrl(field) && !URL_FUNCTION.test(field);
      return ['min', 'max', 'step', 'value', 'default'].includes(name) && Number.isFinite(field);
    });
  });
}

function allowedAttribute(node: MkxElement, key: string): boolean {
  if (COMMON.has(key) || Object.hasOwn(TOKENS, key) || COMPONENTS[node.name]!.includes(key)) return true;
  return Object.hasOwn(SVG, node.name) && (PAINT.has(key) || SVG_NUMBERS.has(key) || URL_ATTRS.has(key));
}

function booleanAttribute(value: MkxAttribute | undefined): boolean | null {
  if (value === true) return true;
  if (typeof value !== 'object') return null;
  if (value.source === 'true') return true;
  if (value.source === 'false') return false;
  return null;
}

function validateAttribute(node: MkxElement, key: string, value: MkxAttribute): MkxError | null {
  const source = typeof value === 'object' ? value.source : typeof value === 'string' ? value : '';
  if (ASSESSMENT.test(key) || ASSESSMENT.test(source)) return 'assessment-forbidden';
  if (/^on/i.test(key) || hasExternalUrl(source) || (typeof value === 'string' && RAW_HTML.test(value))) return 'unsafe-content';
  if (URL_FUNCTION.test(source) && (!PAINT.has(key) || typeof value !== 'string' || !isSafeReference(source))) {
    return 'unsafe-content';
  }
  if (URL_ATTRS.has(key) && (typeof value !== 'string' || !LOCAL_URL.test(value))) return 'unsafe-content';
  if (!allowedAttribute(node, key)) return 'invalid-attribute';

  if (key === 'sym' || (key === 'id' && (node.name === 'Sym' || node.name === 'SymVal'))) {
    return typeof value === 'string' && sanitizeSymKey(value) === value ? null : 'invalid-symbol';
  }
  if (key === 'syms') {
    return typeof value === 'object' && parseMkxFormulaSymbols(source) ? null : 'invalid-symbol';
  }
  if (key === 'id') {
    return typeof value === 'string' && sanitizeSymKey(value) === value ? null : 'invalid-attribute';
  }
  if (Object.hasOwn(TOKENS, key)) {
    return typeof value === 'string' && TOKENS[key]!.includes(value) ? null : 'invalid-attribute';
  }
  if (BOOLEAN_ATTRS.has(key)) return booleanAttribute(value) !== null ? null : 'invalid-attribute';
  if (PAINT.has(key)) {
    const safe = LOCAL_URL.test(source) || isSafeReference(source) || source === 'none' || source === 'currentColor';
    return typeof value === 'string' && safe ? null : 'invalid-attribute';
  }
  if (key === 'd') return typeof value === 'string' && isCompleteSvgPath(value) ? null : 'invalid-path';
  if (key === 'viewBox') {
    const numbers = typeof value === 'string' ? numericList(value) : null;
    return numbers?.length === 4 && numbers[2]! > 0 && numbers[3]! > 0 ? null : 'invalid-attribute';
  }
  if (key === 'transform') return typeof value === 'string' && SVG_TRANSFORM.test(value) ? null : 'invalid-attribute';
  if (key === 'axis') return typeof value === 'string' && ['x', 'y', 'xy'].includes(value) ? null : 'invalid-attribute';
  if (key === 'mode') return typeof value === 'string' && ['angle', 'onPath'].includes(value) ? null : 'invalid-attribute';
  if (key === 'path') return typeof value === 'string' && LOCAL_URL.test(value) ? null : 'invalid-attribute';
  if (key === 'name' && node.name !== 'Preset') return safeIdentifier(value) ? null : 'invalid-attribute';
  if (key === 'bind') {
    if (safeIdentifier(value)) return null;
    const names = typeof value === 'object' ? readJson(source) : null;
    return Array.isArray(names) && names.every(safeIdentifier) ? null : 'invalid-attribute';
  }
  if (VECTOR_ATTRS.has(key)) {
    const valid = typeof value === 'object' ? isNumericVector(readJson(source)) : numericList(source) !== null;
    return valid ? null : 'invalid-attribute';
  }
  if (key === 'values' || key === 'controls') {
    const literal = typeof value === 'object' ? readJson(source) : null;
    const valid = key === 'values' ? isSafeStateMap(literal) : isSafeSimControls(literal);
    return valid ? null : 'invalid-attribute';
  }
  if (key === 'expr' && node.name !== 'Formula') {
    return isValidMathExpr(source) ? null : 'invalid-expression';
  }
  if (typeof value === 'object') {
    if (key === 'value' || key === 'default') {
      return booleanAttribute(value) !== null || isValidMathExpr(source) ? null : 'invalid-expression';
    }
    const dynamic = NUMERIC_ATTRS.has(key) || key === 'text';
    return dynamic && isValidMathExpr(source) ? null : 'invalid-expression';
  }
  if (NUMERIC_ATTRS.has(key)) return isFiniteNumber(source) ? null : 'invalid-attribute';
  return typeof value === 'string' ? null : 'invalid-attribute';
}

function validateElement(node: MkxElement): MkxError | null {
  if (FORM_COMPONENT.test(node.name) || ASSESSMENT.test(node.name)) return 'assessment-forbidden';
  if (!Object.hasOwn(COMPONENTS, node.name)) return 'unknown-component';
  if (node.name === 'PredictGate' && booleanAttribute(node.attributes.skippable) !== true) {
    return 'predict-gate-not-skippable';
  }
  if ((node.name === 'Sym' || node.name === 'SymVal') && !Object.hasOwn(node.attributes, 'id')) return 'invalid-symbol';
  if (node.name === 'Sim' && node.script !== undefined) {
    if (!node.closed || RAW_HTML.test(node.script) || hasForbiddenCanvasCode(node.script)) return 'unsafe-content';
    if (ASSESSMENT.test(node.script)) return 'assessment-forbidden';
  }
  for (const [key, value] of Object.entries(node.attributes)) {
    const error = validateAttribute(node, key, value);
    if (error) return error;
  }
  return null;
}

export function validateMkxDocument(document: MkxDocument): MkxError | null {
  const pending: MkxNode[] = [];
  for (const node of document.children) {
    if (node.kind !== 'element') return 'invalid-syntax';
    pending.push(node);
  }
  let sliders = 0;
  while (pending.length) {
    const node = pending.pop()!;
    if (node.kind === 'element') {
      const error = validateElement(node);
      if (error) return error;
      if (node.name === 'Slider' && ++sliders > 3) return 'slider-limit';
      pending.push(...node.children);
    } else if (node.kind === 'expression') {
      if (ASSESSMENT.test(node.source)) return 'assessment-forbidden';
      if (!isValidMathExpr(node.source)) return 'invalid-expression';
    } else if (ASSESSMENT.test(node.value)) {
      return 'assessment-forbidden';
    }
  }
  return null;
}
