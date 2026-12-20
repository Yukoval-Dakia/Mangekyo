import { factId, isRecord, isSpoilerMarkup, type EvidenceEventV2, type FactSnapshot } from '@mangekyo/kernel';
import {
  assessmentSlots, nonEmptyText, parseAssessmentJson, strictRecord, type AnswerSlot,
} from '@mangekyo/module-content/views/assessment';
import { fitsAssessmentAnswerBudget } from '@mangekyo/module-content/views/assessment-budget';
import {
  absRational, choice, compareRationals, numericAnswerRational, rationalOf, subtractRationals,
  type Rational,
} from '@mangekyo/module-content/views/parse';
import {
  forbiddenMkxAssessmentText, mapDollarMath, MKX_LAYOUT_TAGS, parseInline, projectMkxFormula,
  validateMkxAssessmentBindings, validateMkxSource,
  type MkxAttributeRepair, type MkxElement, type MkxNode,
} from '@mangekyo/presentation-runtime/mkx';
import { matchesFrozenValue } from '../slots/workbook/question-scoring.ts';
import { answerValue } from './assessment-values.ts';
import { isDurationMs, isStorable, isUlid, REQUEST_ID_PATTERN } from './validation.ts';

export const interactiveCheckType = 'activity.interactiveCheck';
export const recordInteractiveCheck = 'activity.recordInteractiveCheck';
export const intents = ['probe', 'micro_check', 'discriminate', 'clarify', 'diagnose', 'teach_back', 'self_check'] as const;

function invalid(): never {
  throw new Error('请核对追问内容、知识点和作答位。');
}

function concepts(raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 4 || !raw.every(isUlid) || new Set(raw).size !== raw.length) invalid();
  return raw.map(id => factId(id));
}

function boundUnit(nodes: readonly MkxNode[], slotId: string, path: string): unknown {
  for (const node of nodes) {
    if (node.kind !== 'element') continue;
    if (node.attrs.bindSlot === slotId && (node.attrs.bindPath ?? '') === path) return node.attrs.unit;
    const unit = boundUnit(node.children, slotId, path);
    if (unit !== undefined) return unit;
  }
  return undefined;
}

type UnitSpec = Readonly<{ dimension: string; num: bigint; den: bigint }>;

type UnitEntry = readonly [readonly string[], bigint, bigint];
type UnitGroup = Readonly<{ dimension: string; units: readonly UnitEntry[] }>;

const UNIT_GROUPS: readonly UnitGroup[] = [
  {
    dimension: 'length',
    units: [
      [['nm'], 1n, 1_000_000_000n],
      [['μm', 'µm', 'um'], 1n, 1_000_000n],
      [['mm', '毫米'], 1n, 1000n],
      [['cm', '厘米'], 1n, 100n],
      [['dm', '分米'], 1n, 10n],
      [['m', '米'], 1n, 1n],
      [['km', '千米', '公里'], 1000n, 1n],
    ],
  },
  {
    dimension: 'mass',
    units: [
      [['μg', 'µg', 'ug'], 1n, 1_000_000_000n],
      [['mg', '毫克'], 1n, 1_000_000n],
      [['g', '克'], 1n, 1000n],
      [['kg', '千克', '公斤'], 1n, 1n],
      [['t', '吨'], 1000n, 1n],
    ],
  },
  {
    dimension: 'time',
    units: [
      [['μs', 'µs', 'us'], 1n, 1_000_000n],
      [['ms', '毫秒'], 1n, 1000n],
      [['s', 'sec', '秒'], 1n, 1n],
      [['min', '分钟', '分'], 60n, 1n],
      [['h', 'hr', '小时', '时'], 3600n, 1n],
      [['d', 'day', '天'], 86400n, 1n],
    ],
  },
  {
    dimension: 'speed',
    units: [
      [['mm/s', 'mm·s^-1'], 1n, 1000n],
      [['cm/s', 'cm·s^-1', '厘米/秒'], 1n, 100n],
      [['m/min', 'm·min^-1'], 1n, 60n],
      [['km/h', 'km·h^-1', 'km/hr', '千米/时', '千米/小时', '公里/小时'], 5n, 18n],
      [['m/s', 'm·s^-1', '米/秒'], 1n, 1n],
      [['km/s', 'km·s^-1', '千米/秒'], 1000n, 1n],
    ],
  },
  {
    dimension: 'acceleration',
    units: [
      [['cm/s^2', 'cm·s^-2'], 1n, 100n],
      [['m/s^2', 'm·s^-2'], 1n, 1n],
    ],
  },
  {
    dimension: 'area',
    units: [
      [['mm^2'], 1n, 1_000_000n],
      [['cm^2', '平方厘米'], 1n, 10_000n],
      [['dm^2', '平方分米'], 1n, 100n],
      [['m^2', '平方米'], 1n, 1n],
      [['ha', '公顷'], 10_000n, 1n],
      [['km^2', '平方千米'], 1_000_000n, 1n],
    ],
  },
  {
    dimension: 'volume',
    units: [
      [['mm^3'], 1n, 1_000_000_000n],
      [['cm^3', 'mL', 'ml', '毫升'], 1n, 1_000_000n],
      [['dm^3', 'L', 'l', '升'], 1n, 1000n],
      [['m^3', '立方米'], 1n, 1n],
    ],
  },
  {
    dimension: 'force',
    units: [
      [['mN'], 1n, 1000n],
      [['N', '牛', '牛顿'], 1n, 1n],
      [['kN'], 1000n, 1n],
      [['MN'], 1_000_000n, 1n],
    ],
  },
  {
    dimension: 'energy',
    units: [
      [['mJ'], 1n, 1000n],
      [['J', '焦', '焦耳'], 1n, 1n],
      [['kJ'], 1000n, 1n],
      [['MJ'], 1_000_000n, 1n],
      [['Wh', 'W·h'], 3600n, 1n],
      [['kWh', 'kW·h'], 3_600_000n, 1n],
    ],
  },
  {
    dimension: 'power',
    units: [
      [['mW'], 1n, 1000n],
      [['W', '瓦', '瓦特'], 1n, 1n],
      [['kW'], 1000n, 1n],
      [['MW'], 1_000_000n, 1n],
    ],
  },
  {
    dimension: 'electric_current',
    units: [
      [['μA', 'µA', 'uA'], 1n, 1_000_000n],
      [['mA'], 1n, 1000n],
      [['A', '安', '安培'], 1n, 1n],
      [['kA'], 1000n, 1n],
    ],
  },
  {
    dimension: 'electric_voltage',
    units: [
      [['μV', 'µV', 'uV'], 1n, 1_000_000n],
      [['mV'], 1n, 1000n],
      [['V', '伏', '伏特'], 1n, 1n],
      [['kV'], 1000n, 1n],
    ],
  },
  {
    dimension: 'electric_resistance',
    units: [
      [['mΩ', 'mohm'], 1n, 1000n],
      [['Ω', 'ohm', '欧', '欧姆'], 1n, 1n],
      [['kΩ', 'kohm'], 1000n, 1n],
      [['MΩ', 'Mohm'], 1_000_000n, 1n],
    ],
  },
  {
    dimension: 'electric_charge',
    units: [
      [['μC', 'µC', 'uC'], 1n, 1_000_000n],
      [['mC'], 1n, 1000n],
      [['C', '库', '库仑'], 1n, 1n],
    ],
  },
  {
    dimension: 'frequency',
    units: [
      [['Hz', 's^-1'], 1n, 1n],
      [['kHz'], 1000n, 1n],
      [['MHz'], 1_000_000n, 1n],
      [['GHz'], 1_000_000_000n, 1n],
    ],
  },
  {
    dimension: 'pressure',
    units: [
      [['Pa', 'N/m^2', 'N·m^-2'], 1n, 1n],
      [['hPa'], 100n, 1n],
      [['kPa'], 1000n, 1n],
      [['MPa'], 1_000_000n, 1n],
    ],
  },
  {
    dimension: 'angle_deg',
    units: [
      [['″', 'arcsec'], 1n, 3600n],
      [['′', 'arcmin'], 1n, 60n],
      [['°', 'deg', '度'], 1n, 1n],
    ],
  },
  {
    dimension: 'angle_rad',
    units: [
      [['mrad'], 1n, 1000n],
      [['rad', '弧度'], 1n, 1n],
    ],
  },
  {
    dimension: 'percent',
    units: [
      [['‰'], 1n, 1000n],
      [['%'], 1n, 100n],
    ],
  },
];

function normalizeUnitKey(raw: string): string {
  return raw
    .trim()
    .replaceAll('⁻¹', '^-1')
    .replaceAll('⁻²', '^-2')
    .replaceAll('⁻³', '^-3')
    .replaceAll('¹', '^1')
    .replaceAll('²', '^2')
    .replaceAll('³', '^3')
    .replaceAll('−', '-')
    .replace(/[⋅∙*×]/g, '·')
    .replace(/\s*([/·^])\s*/g, '$1')
    .replace(/\s+/g, '');
}

function lookupUnitSpec(unit: string): UnitSpec | undefined {
  const key = normalizeUnitKey(unit);
  for (const group of UNIT_GROUPS) {
    for (const [aliases, num, den] of group.units) {
      if (aliases.includes(key)) return { dimension: group.dimension, num, den };
    }
  }
  return undefined;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1n;
}

function multiplyRationals(left: Rational, right: Rational): Rational {
  const num = left.numerator * right.numerator;
  const den = left.denominator * right.denominator;
  const g = gcdBigInt(num, den);
  return { numerator: num / g, denominator: den / g };
}

function unitConversionRatio(fromUnit: string, toUnit: string): Rational | null {
  if (fromUnit === toUnit) return { numerator: 1n, denominator: 1n };
  const from = lookupUnitSpec(fromUnit);
  const to = lookupUnitSpec(toUnit);
  if (!from || !to || from.dimension !== to.dimension) return null;
  const num = from.num * to.den;
  const den = from.den * to.num;
  const g = gcdBigInt(num, den);
  return { numerator: num / g, denominator: den / g };
}

function answersFor(
  slots: readonly AnswerSlot[],
  raw: unknown,
  controls?: readonly MkxNode[],
  acceptedUnits?: readonly string[],
) {
  const fields = slots.flatMap(s => s.fields.map(f => ({ ...f, slotId: s.slotId })));
  if (!Array.isArray(raw) || raw.length !== fields.length) invalid();
  const answers = fields.map(({ slotId, path, kind }) => {
    const entry = raw.find(row => row?.slotId === slotId && row.path === path);
    const { value } = strictRecord(entry, '作答', ['slotId', 'path', 'value']);
    if (!isRecord(value) || value.kind !== kind) invalid();
    // Only the model's private criterion can use shorthand. Never repair a
    // learner submission or infer a unit from the prose of a question.
    if (controls && kind === 'numeric') {
      const unit = boundUnit(controls, slotId, path);
      if (unit !== undefined && acceptedUnits !== undefined) {
        if (typeof unit !== 'string' || !acceptedUnits.includes(unit)) invalid();
      }
      if (unit !== undefined && unit !== value.unit) {
        const convertible = acceptedUnits !== undefined &&
          typeof unit === 'string' &&
          typeof value.unit === 'string' &&
          acceptedUnits.includes(value.unit) &&
          unitConversionRatio(value.unit, unit) !== null;
        if (!convertible) invalid();
      }
      if (unit === undefined && (value.unit === undefined || value.unit === '')) {
        return { slotId, path, value: answerValue({ ...value, unit: null }, kind) };
      }
    }
    return { slotId, path, value: answerValue(value, kind) };
  });
  if (!fitsAssessmentAnswerBudget(answers)) invalid();
  return answers;
}

function summary(raw: unknown) {
  const text = nonEmptyText(raw, '纯文本追问');
  if (!isStorable(text) || text.length > 1000 || forbiddenMkxAssessmentText(text) ||
      isSpoilerMarkup(text) || mapDollarMath(text, part => /<\/?\w/.test(part), () => false).some(Boolean)) invalid();
  return text;
}

export function classroomCheckSummary(prompt: string, title: string) {
  for (const candidate of [prompt, title]) {
    try { return summary(candidate); } catch { /* A handout can contain rich text not allowed in a check summary. */ }
  }
  return '课堂随堂练习';
}

// Check each run at the same dollar boundaries as the renderer, before joining
// labels and prose. Neither TeX comments nor invisible arguments are public.
function checkVisibleTex(source: string) {
  const command = /\\(?!(?:frac|sqrt|times|div|cdot|pm|leq?|geq?|neq|pi|sum|int|sin|cos|tan|ln|log|text|mathrm)\b|[%,])/;
  if (/(?<!\\)%|[$#]/.test(source) || command.test(source)) invalid();
}

function visibleRun(value: string, attribute = false) {
  mapDollarMath(value, plain => {
    // Text attributes interpolate outside math. TeX braces belong to the span.
    if (attribute && /\{[^{}]+\}/.test(plain)) invalid();
  }, span => {
    const width = span.startsWith('$$') ? 2 : 1;
    checkVisibleTex(span.slice(width, -width));
  });
  return value;
}

function staticFormula(expr: unknown, receipt = false) {
  if (typeof expr !== 'string' || !expr.trim()) invalid();
  if (/\{\{|[=+*/-]\{/.test(expr)) invalid();
  const source = receipt
    ? projectMkxFormula(expr.trim(), {}, invalid).replace(/\\(?:left|right)\s*(?=[()[\]|])/g, '')
    : expr.trim().replace(/\\\\(?=[A-Za-z])/g, '\\').replace(/[\r\n]+/g, ' ');
  checkVisibleTex(source);
  return source;
}

function visibleText(text: string) {
  return parseInline(text, { mkx: true }).filter(part => part.kind !== 'note').map(part => visibleRun(part.text)).join('');
}

export function fixedVisibility({ attrs }: MkxElement) {
  const value = typeof attrs.visible === 'object' ? attrs.visible.expr.trim() : attrs.visible;
  if (value === '0' || value === 'false') return false;
  if (value === undefined || value === true || value === 'true' || value === '1') return true;
  return undefined;
}

// Store only the static display text of selected items, never the Agent's authored expressions.
export function optionReceiptText(node: MkxElement) {
  if (!fixedVisibility(node)) invalid();
  if (node.tag !== 'Toggle') {
    const text = node.children.map(child => {
      if (child.kind === 'text') return visibleText(child.text);
      if (child.kind !== 'element' || !fixedVisibility(child)) invalid();
      if (child.tag === 'Formula') return staticFormula(child.attrs.expr, true);
      if (child.tag === 'Sym' && child.children.every(n => n.kind === 'text')) {
        return child.children.map(n => visibleText(n.text)).join('');
      }
      return invalid();
    }).join('').trim();
    if (text) return text;
    // Notes can occupy the body even when their text is omitted from the receipt.
    if (node.children.some(child => child.kind !== 'text' || child.text.trim())) invalid();
  }
  for (const caption of [node.attrs.label, node.attrs.title]) {
    if (caption === undefined) continue;
    if (typeof caption !== 'string') invalid();
    if (caption.trim()) return visibleRun(caption, true);
  }
  return invalid();
}

// Only unconditional, visible content can supply the shared question.
function promptSummary(nodes: readonly MkxNode[]) {
  const parts: string[] = [];
  const placeholders: string[] = [];
  let dataParts = 0;
  function addAttribute(value: unknown) {
    if (value === undefined) return;
    if (typeof value !== 'string') invalid();
    if (value.trim()) parts.push(visibleRun(value, true).trim());
  }
  function visit(children: readonly MkxNode[], root = false) {
    for (const node of children) {
      if (node.kind === 'expr') invalid();
      if (node.kind === 'text') {
        // Document-level runs are only mounted alongside inline markup.
        if (root && node.text.trim()) invalid();
        const visible = visibleText(node.text).trim();
        if (visible) parts.push(visible);
        continue;
      }
      if (node.kind !== 'element') continue;
      const { tag, attrs } = node;
      const fixed = fixedVisibility(node);
      if (fixed === false) continue;
      if (tag === 'Repeat' || tag === 'Tabs' || tag === 'Stepper') {
        // The scene decides which children mount and how many times. Reject
        // any stem fragment here instead of guessing or publishing every branch.
        const start = parts.length;
        const inputs = placeholders.length;
        visit(node.children);
        if (parts.length !== start) invalid();
        placeholders.length = inputs;
        continue;
      }
      if (tag === 'InputSlot' && fixed && typeof attrs.placeholder === 'string') placeholders.push(attrs.placeholder);
      if (!MKX_LAYOUT_TAGS.includes(tag) || ['Clock', 'Slider', 'Toggle', 'Preset'].includes(tag)) continue;
      if (!fixed) invalid();
      if (tag === 'SymVal') invalid();
      if (tag === 'Sym') {
        if (node.children.some(child => child.kind !== 'text')) invalid();
        visit(node.children);
        continue;
      }
      if (tag === 'Formula') {
        parts.push('$' + staticFormula(attrs.expr) + '$');
        dataParts++;
        continue;
      }
      if (tag === 'Metric') {
        // MkxLayout may round the value or render children instead. Only copy
        // literal readouts, never the unrounded source or unused children.
        if (typeof attrs.value !== 'string' || !attrs.value.trim() || attrs.compact || attrs.precision !== undefined) invalid();
        const start = parts.length;
        addAttribute(attrs.label ?? attrs.title);
        addAttribute(attrs.value);
        addAttribute(attrs.unit);
        addAttribute(attrs.delta);
        dataParts += parts.length - start;
        continue;
      }
      if (tag === 'Fold') {
        addAttribute(attrs.summary ?? attrs.title ?? attrs.label);
        if (attrs.open !== undefined) invalid();
        continue;
      }
      if (tag === 'Card' || tag === 'Callout') {
        if (attrs.title || attrs.label) addAttribute(attrs.icon);
        addAttribute(attrs.title ?? attrs.label);
        addAttribute(attrs.subtitle);
      } else if (tag === 'Compare') {
        addAttribute(attrs.before);
        addAttribute(attrs.after);
      } else if (!['Stack', 'Row', 'Split', 'Grid', 'Timeline', 'Tab', 'Step'].includes(tag)) invalid();
      visit(node.children);
    }
  }
  visit(nodes, true);
  if (parts.length === dataParts) {
    if (!placeholders.some(text => text.trim())) invalid();
    parts.push(...placeholders.map(text => visibleRun(text)));
  }
  const stem = parts.reduce((s, part) => s && !/^[，。！？；、：]/.test(part) ? s + ' ' + part : s + part, '');
  if (/\[\[artifact:/i.test(stem)) invalid();
  return summary(visibleRun(stem));
}

type PromptIssue =
  | 'stem' | 'fieldPath' | 'criterionPath' | 'slots' | 'binding' | 'markup'
  | 'unsafe' | 'fallback' | 'check' | 'conceptIds' | 'args';

export class LearnerPromptError extends Error {
  constructor(readonly issue: PromptIssue, readonly repair?: MkxAttributeRepair) {
    super('请核对追问内容、知识点和作答位。');
  }
}

function parsePart<T>(issue: PromptIssue, parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new LearnerPromptError(issue);
  }
}

const SAFE_SLOT_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const SAFE_OPTION_ID = /^[A-Za-z0-9_-]{1,32}$/;
const SAFE_UNIT_TEXT = /^[^"'<>{}\\\r\n\u0000]{1,32}$/;
const SAFE_LABEL_TEXT = /^[^"'<>{}\\\r\n\u0000]{1,60}$/;

function assertPlainMkxText(raw: string) {
  const bad = mapDollarMath(raw, plain => /[<>{}]/.test(plain), () => false).some(Boolean);
  if (bad) invalid();
}

function safeUnit(raw: unknown): string {
  if (typeof raw !== 'string') invalid();
  const unit = raw.trim();
  if (!unit || !SAFE_UNIT_TEXT.test(unit) || !isStorable(unit)) invalid();
  return unit;
}

function safeAcceptedUnits(raw: unknown, requiredUnit?: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.length || raw.length > 6) invalid();
  const units = raw.map(safeUnit);
  if (new Set(units).size !== units.length) invalid();
  if (requiredUnit !== undefined) {
    if (!units.includes(requiredUnit)) invalid();
    for (const u of units) {
      if (unitConversionRatio(u, requiredUnit) === null) invalid();
    }
  }
  return units;
}

function safeTolerance(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || rationalOf(raw) === null) invalid();
  return raw;
}

function collectSingleChoiceOptions(
  nodes: readonly MkxNode[],
  map = new Map<string, ReadonlySet<string>>(),
): ReadonlyMap<string, ReadonlySet<string>> {
  for (const node of nodes) {
    if (node.kind !== 'element') continue;
    if (node.tag === 'ChoiceGroup' && typeof node.attrs.bindSlot === 'string') {
      const rawMax = node.attrs.maxSelect;
      const max = typeof rawMax === 'object' ? rawMax.expr.trim() : String(rawMax ?? '');
      if (max === '1') {
        const path = typeof node.attrs.bindPath === 'string' ? node.attrs.bindPath : '';
        const ids = new Set<string>();
        for (const child of node.children) {
          if (child.kind !== 'element' || child.tag !== 'Choice') continue;
          const val = child.attrs.value;
          const id = typeof val === 'string' ? val : typeof val === 'object' ? val.expr.trim() : '';
          if (id) ids.add(id);
        }
        map.set(node.attrs.bindSlot + path, ids);
      }
    }
    collectSingleChoiceOptions(node.children, map);
  }
  return map;
}

export function compileLightweightPrompt(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input) || !Object.hasOwn(input, 'kind')) return undefined;
  const { kind } = input;
  if (kind !== 'single_choice' && kind !== 'numeric_with_unit') throw new LearnerPromptError('args');
  if (input.promptMkx !== undefined || input.slots !== undefined || input.check !== undefined) {
    throw new LearnerPromptError('args');
  }
  if (kind === 'single_choice') {
    const row = parsePart('args', () => strictRecord(input, '轻量单选', [
      'kind', 'prompt', 'options', 'intent', 'skippable', 'conceptIds',
      'slotId', 'expectedOptionId', 'evaluator',
    ]));
    const stem = parsePart('stem', () => {
      const text = summary(row.prompt);
      assertPlainMkxText(text);
      return text;
    });
    if (row.slotId !== undefined && typeof row.slotId !== 'string') throw new LearnerPromptError('slots');
    const slotId = row.slotId ?? 'choice';
    if (!SAFE_SLOT_ID.test(slotId)) throw new LearnerPromptError('slots');
    const options = parsePart('markup', () => {
      if (!Array.isArray(row.options) || row.options.length < 2 || row.options.length > 6) invalid();
      const ids = new Set<string>();
      const labels = new Set<string>();
      return row.options.map(entry => {
        const opt = strictRecord(entry, '单选项', ['id', 'label']);
        if (typeof opt.id !== 'string' || !SAFE_OPTION_ID.test(opt.id) || ids.has(opt.id)) invalid();
        const label = summary(opt.label);
        if (label.length > 200 || labels.has(label)) invalid();
        assertPlainMkxText(label);
        ids.add(opt.id);
        labels.add(label);
        return { id: opt.id, label };
      });
    });
    const expectedId = row.expectedOptionId;
    const evaluator = row.evaluator === undefined
      ? (expectedId === undefined ? 'none' : 'discrete')
      : parsePart('check', () => choice(row.evaluator, ['discrete', 'fast_pass', 'none'] as const, '核验方式'));
    if (expectedId !== undefined) {
      if (evaluator === 'none' || typeof expectedId !== 'string' || !options.some(o => o.id === expectedId)) {
        throw new LearnerPromptError('check');
      }
    } else if (evaluator !== 'none') {
      throw new LearnerPromptError('check');
    }
    const choices = options.map(o => `<Choice value="${o.id}">${o.label}</Choice>`).join('');
    const promptMkx = `<Stack><Card>${stem}</Card><ChoiceGroup bindSlot="${slotId}" maxSelect="1">` +
      `${choices}</ChoiceGroup></Stack>`;
    const slots = [{ slotId, schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] }];
    const check = expectedId !== undefined
      ? {
          evaluator,
          criteria: [{
            slotId, path: '',
            value: { kind: 'structured', value: { kind: 'selection', ids: [expectedId] } },
          }],
        }
      : { evaluator: 'none' };
    return {
      promptMkx, slots, intent: row.intent, check,
      ...(row.skippable !== undefined && { skippable: row.skippable }),
      ...(row.conceptIds !== undefined && { conceptIds: row.conceptIds }),
    };
  }
  const row = parsePart('args', () => strictRecord(input, '带单位数值', [
    'kind', 'prompt', 'unit', 'acceptedUnits', 'label', 'slotId',
    'expectedValue', 'expectedUnit', 'tolerance', 'intent', 'skippable', 'conceptIds', 'evaluator',
  ]));
  const stem = parsePart('stem', () => {
    const text = summary(row.prompt);
    assertPlainMkxText(text);
    return text;
  });
  if (row.slotId !== undefined && typeof row.slotId !== 'string') throw new LearnerPromptError('slots');
  const slotId = row.slotId ?? 'answer';
  if (!SAFE_SLOT_ID.test(slotId)) throw new LearnerPromptError('slots');
  const unit = parsePart('markup', () => safeUnit(row.unit));
  const acceptedUnits = parsePart('check', () => safeAcceptedUnits(row.acceptedUnits, unit));
  const label = row.label === undefined ? undefined : parsePart('markup', () => {
    if (typeof row.label !== 'string') invalid();
    const cleaned = row.label.trim();
    if (!cleaned || !SAFE_LABEL_TEXT.test(cleaned) || !isStorable(cleaned)) invalid();
    return cleaned;
  });
  const hasExpected = row.expectedValue !== undefined;
  const evaluator = row.evaluator === undefined
    ? (hasExpected ? 'discrete' : 'none')
    : parsePart('check', () => choice(row.evaluator, ['discrete', 'fast_pass', 'none'] as const, '核验方式'));
  if ((hasExpected && evaluator === 'none') || (!hasExpected && evaluator !== 'none')) {
    throw new LearnerPromptError('check');
  }
  if (!hasExpected && (row.expectedUnit !== undefined || row.tolerance !== undefined)) {
    throw new LearnerPromptError('check');
  }
  const expectedUnit = row.expectedUnit === undefined
    ? unit : parsePart('check', () => safeUnit(row.expectedUnit));
  const effectiveAcceptedUnits = acceptedUnits ??
    (hasExpected && expectedUnit !== unit ? [unit, expectedUnit] : undefined);
  if (hasExpected) {
    if (unitConversionRatio(expectedUnit, unit) === null) throw new LearnerPromptError('check');
    const allowedUnits = effectiveAcceptedUnits ?? [unit];
    if (!allowedUnits.includes(expectedUnit) || !allowedUnits.includes(unit)) throw new LearnerPromptError('check');
    if (
      (typeof row.expectedValue !== 'number' && typeof row.expectedValue !== 'string') ||
      numericAnswerRational(row.expectedValue) === null
    ) {
      throw new LearnerPromptError('check');
    }
  }
  const tolerance = parsePart('check', () => safeTolerance(row.tolerance));
  const labelAttr = label ? ` label="${label}"` : '';
  const promptMkx = `<Stack><Card>${stem}</Card><InputSlot bindSlot="${slotId}" ` +
    `inputKind="numeric" unit="${unit}"${labelAttr}/></Stack>`;
  const slots = [{ slotId, schemaVersion: '1', fields: [{ path: '', kind: 'numeric' }] }];
  const check = hasExpected
    ? {
        evaluator,
        criteria: [{
          slotId, path: '',
          value: { kind: 'numeric', value: row.expectedValue, unit: expectedUnit },
        }],
        ...(tolerance !== undefined && { tolerance }),
        ...(effectiveAcceptedUnits && { acceptedUnits: effectiveAcceptedUnits }),
      }
    : { evaluator: 'none' };
  return {
    promptMkx, slots, intent: row.intent, check,
    ...(row.skippable !== undefined && { skippable: row.skippable }),
    ...(row.conceptIds !== undefined && { conceptIds: row.conceptIds }),
  };
}

function promptCheck(raw: unknown, slots: readonly AnswerSlot[], controls: readonly MkxNode[]) {
  const check = raw === undefined
    ? { evaluator: 'none', criteria: undefined, tolerance: undefined, acceptedUnits: undefined }
    : strictRecord(raw, '核验', ['evaluator', 'criteria', 'tolerance', 'acceptedUnits']);
  const evaluator = choice(check.evaluator, ['discrete', 'fast_pass', 'none'] as const, '核验方式');
  const rawAccepted = safeAcceptedUnits(check.acceptedUnits);
  const criteria = check.criteria === undefined ? undefined : answersFor(slots, check.criteria, controls, rawAccepted);
  const tolerance = safeTolerance(check.tolerance);
  const hasNumeric = Boolean(criteria?.some(c => c.value.kind === 'numeric'));
  if (tolerance !== undefined && !hasNumeric) invalid();
  const numericUnit = criteria?.find(c => c.value.kind === 'numeric')?.value;
  const requiredUnit = numericUnit?.kind === 'numeric' && numericUnit.unit !== null ? numericUnit.unit : undefined;
  if (rawAccepted !== undefined && (!hasNumeric || requiredUnit === undefined)) invalid();
  const acceptedUnits = safeAcceptedUnits(check.acceptedUnits, requiredUnit);
  return {
    evaluator,
    ...(evaluator !== 'none' && criteria && { criteria }),
    ...(evaluator !== 'none' && tolerance !== undefined && { tolerance }),
    ...(evaluator !== 'none' && acceptedUnits !== undefined && { acceptedUnits }),
  };
}

// The second argument belongs to the host, outside the model's tool arguments.
export function parseLearnerPrompt(input: unknown, publicSummary?: unknown) {
  const compiled = compileLightweightPrompt(input) ?? input;
  const row = strictRecord(compiled, '即时追问', [
    'promptMkx', 'slots', 'intent', 'conceptIds', 'fallback', 'skippable', 'check',
  ]);
  const promptMkx = parsePart('markup', () => nonEmptyText(row.promptMkx, '追问'));
  const slots = parsePart('slots', () => assessmentSlots(row.slots));
  if (!slots.length || slots.length > 4 ||
      slots.some(s => s.fields.some(f => f.hostTextFallback || ['attachment', 'trace'].includes(f.kind)))) {
    throw new LearnerPromptError('slots');
  }
  if (new TextEncoder().encode(promptMkx).length > 8192 || !isStorable(promptMkx)) throw new LearnerPromptError('markup');
  if (isSpoilerMarkup(promptMkx)) throw new LearnerPromptError('unsafe');
  const validated = validateMkxSource(promptMkx, { mode: 'prompt', declaredSlots: slots });
  if (!validated.ok) {
    if (['Undeclared binding', 'Incompatible binding kind', 'Missing bindSlot', 'Invalid binding address']
      .includes(validated.error)) {
      throw new LearnerPromptError('binding');
    }
    if (validated.error.startsWith('Reserved ')) throw new LearnerPromptError('unsafe');
    throw new LearnerPromptError('markup', validated.repair);
  }
  if (!validated.doc.complete) throw new LearnerPromptError('markup');
  if (!validateMkxAssessmentBindings(validated.doc, slots).ok) throw new LearnerPromptError('binding');
  // Old tool calls still carry a draft. Validate its format but never publish it.
  if (row.fallback !== undefined) parsePart('fallback', () => summary(row.fallback));
  if (row.skippable !== undefined && typeof row.skippable !== 'boolean') invalid();
  return {
    promptMkx, slots,
    singleChoiceOptions: collectSingleChoiceOptions(validated.doc.children),
    fallback: publicSummary === undefined
      ? parsePart('stem', () => promptSummary(validated.doc.children))
      : parsePart('fallback', () => summary(publicSummary)),
    skippable: row.skippable !== false && validated.skippable !== false,
    intent: choice(row.intent, intents, '意图'), conceptIds: parsePart('conceptIds', () => concepts(row.conceptIds ?? [])),
    check: parsePart('check', () => promptCheck(row.check, slots, validated.doc.children)),
  };
}

function matchesCriterion(
  expected: ReturnType<typeof answerValue>,
  actual: ReturnType<typeof answerValue>,
  check: ReturnType<typeof promptCheck>,
) {
  if (expected.kind === 'numeric' && actual.kind === 'numeric' &&
      (check.tolerance !== undefined || check.acceptedUnits !== undefined)) {
    if (expected.unit === null || actual.unit === null) {
      if (expected.unit !== actual.unit) return false;
    } else {
      const unitOk = check.acceptedUnits
        ? check.acceptedUnits.includes(actual.unit)
        : expected.unit === actual.unit;
      if (!unitOk) return false;
    }
    const left = numericAnswerRational(expected.value);
    let right = numericAnswerRational(actual.value);
    if (left === null || right === null) return false;
    if (expected.unit !== null && actual.unit !== null && expected.unit !== actual.unit) {
      const ratio = unitConversionRatio(actual.unit, expected.unit);
      if (ratio === null) return false;
      right = multiplyRationals(right, ratio);
    }
    if (check.tolerance !== undefined && check.tolerance > 0) {
      const tol = rationalOf(check.tolerance);
      return tol !== null && compareRationals(absRational(subtractRationals(right, left)), tol) <= 0;
    }
    return compareRationals(left, right) === 0;
  }
  return matchesFrozenValue(expected, actual);
}

export function evaluateResponse(prompt: ReturnType<typeof parseLearnerPrompt>, input: unknown) {
  const row = strictRecord(input, '作答', ['answers', 'skipped', 'stopped']);
  if (row.stopped === true && !Object.hasOwn(row, 'answers') && !Object.hasOwn(row, 'skipped')) {
    return { response: { skipped: true, stopped: true }, outcome: 'skipped' } as const;
  }
  if (Object.hasOwn(row, 'stopped')) invalid();
  if (row.skipped === true && prompt.skippable && !Object.hasOwn(row, 'answers')) {
    return { response: { skipped: true }, outcome: 'skipped' } as const;
  }
  if (Object.hasOwn(row, 'skipped')) invalid();
  const answers = answersFor(prompt.slots, row.answers);
  for (const answer of answers) {
    const allowed = prompt.singleChoiceOptions?.get(answer.slotId + answer.path);
    if (!allowed) continue;
    const data = answer.value.kind === 'structured' && isRecord(answer.value.value) ? answer.value.value : undefined;
    if (
      data?.kind !== 'selection' ||
      !Array.isArray(data.ids) ||
      data.ids.length !== 1 ||
      typeof data.ids[0] !== 'string' ||
      !allowed.has(data.ids[0])
    ) {
      invalid();
    }
  }
  const { criteria, evaluator } = prompt.check;
  const matched = criteria?.every((expected, i) => matchesCriterion(expected.value, answers[i]!.value, prompt.check));
  // Fast-Pass is one-sided. A non-match goes back to the original agent without a negative label.
  const outcome = matched ? 'correct' : criteria && evaluator === 'discrete' ? 'incorrect' : 'unknown';
  return { response: { answers }, outcome } as const;
}

// The host derives these from visible nodes in answersFor order. A displayed number
// may equal its value. Never infer text from an ID or accept labels from the client.
export function checkOptionLabels(answer: unknown, labels: unknown) {
  const value = isRecord(answer) && isRecord(answer.value) ? answer.value : undefined;
  const data = value?.kind === 'structured' && isRecord(value.value) ? value.value : undefined;
  if (!data || (data.kind !== 'selection' && data.kind !== 'order') || !Array.isArray(data.ids) ||
      !data.ids.every(id => typeof id === 'string') || new Set(data.ids).size !== data.ids.length ||
      !Array.isArray(labels) || !labels.length || labels.length !== data.ids.length) invalid();
  return labels.map(label => summary(label).trim());
}

function parseLabels(raw: unknown, answers: unknown) {
  if (!Array.isArray(raw) || !Array.isArray(answers) || raw.length !== answers.length || !answers.every(isRecord)) invalid();
  return raw.map((labels, index) => labels === null ? null : checkOptionLabels(answers[index], labels));
}

export function interactiveCheck(input: unknown) {
  const r = strictRecord(input, '即时检查', [
    'checkId', 'turnId', 'sessionId', 'conceptIds', 'intent', 'promptSummary', 'response', 'answerLabels',
    'evidenceTier', 'outcome', 'errorStage', 'effectiveDurationMs', 'occurredAt', 'requestId',
  ]);
  const intent = choice(r.intent, intents, '意图');
  const evidenceTier = choice(
    r.evidenceTier ?? 'assisted', ['assisted', 'self_report', 'independent_witnessed'] as const, '证据',
  );
  const outcome = choice(r.outcome, ['correct', 'incorrect', 'unknown', 'skipped'] as const, '结果');
  if (r.requestId !== undefined && (typeof r.requestId !== 'string' || !REQUEST_ID_PATTERN.test(r.requestId))) {
    invalid();
  }
  if (!isUlid(r.checkId) || (r.turnId !== undefined && !isUlid(r.turnId)) ||
      (r.sessionId !== undefined && !isUlid(r.sessionId)) ||
      !isRecord(r.response) ||
      (outcome === 'skipped' ? r.response.skipped !== true : !Array.isArray(r.response.answers)) ||
      (r.effectiveDurationMs !== undefined && !isDurationMs(r.effectiveDurationMs)) ||
      typeof r.occurredAt !== 'string' || !Number.isFinite(Date.parse(r.occurredAt))) invalid();
  if (outcome === 'skipped' && r.answerLabels !== undefined) invalid();
  const conceptIds = concepts(r.conceptIds);
  if (evidenceTier === 'independent_witnessed' && (!r.turnId || conceptIds.length !== 1 || intent !== 'diagnose' ||
      !['correct', 'incorrect'].includes(outcome))) invalid();
  return {
    checkId: r.checkId, ...(r.turnId && { turnId: r.turnId }), ...(r.sessionId && { sessionId: r.sessionId }),
    ...(r.requestId !== undefined && { requestId: r.requestId }),
    conceptIds, intent, promptSummary: summary(r.promptSummary), response: parseAssessmentJson(r.response),
    ...(r.answerLabels !== undefined && { answerLabels: parseLabels(r.answerLabels, r.response.answers) }),
    evidenceTier: intent === 'self_check' ? 'self_report' as const : evidenceTier, outcome, occurredAt: r.occurredAt,
    ...(r.errorStage !== undefined && {
      errorStage: choice(r.errorStage, ['reading', 'modeling', 'strategy', 'execution', 'expression'] as const, '错因'),
    }),
    ...(r.effectiveDurationMs !== undefined && { effectiveDurationMs: r.effectiveDurationMs }),
  };
}

export function interactiveEvents(fact: FactSnapshot): EvidenceEventV2[] {
  const c = interactiveCheck(fact.value);
  if (c.evidenceTier === 'self_report' || c.outcome === 'skipped' || c.outcome === 'unknown') return [];
  const outcome = c.outcome;
  return c.conceptIds.map(id => ({
    ref: fact.ref.id, rev: fact.ref.rev, fact_ref: { id: fact.ref.id, rev: fact.ref.rev }, occurred_at: c.occurredAt,
    concept_ids: [id], item_novelty: 'same', method: 'interactive_check', outcome, claim_ids: [],
    help_level: c.evidenceTier === 'independent_witnessed' ? 'independent' : 'hinted', attribution_status: 'single_kc_fallback',
    ...(c.errorStage && { error_stage: c.errorStage }),
    ...(c.effectiveDurationMs !== undefined && { effective_duration_ms: c.effectiveDurationMs }),
  }));
}
