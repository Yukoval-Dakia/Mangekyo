import type { FactId, Json, Revision } from '@mangekyo/kernel';
import type { AnswerSlot, AssessmentAnswerValue, AssessmentCriterion, AssessmentEvaluatorRef } from './assessment.ts';
import { boundedDiagnosticRules, fitsAssessmentAnswerBudget } from './assessment-budget.ts';
import {
  absRational, addRationals, choice, compact, compareRationals, fields, finiteNumber, intInRange, list,
  normalizeScientific, numericAnswerRational, opt, rationalOf, rationalToNumber, record, subtractRationals, type Rational,
} from './parse.ts';
import { matchesTopology, topologyRule } from './topology-equivalence.ts';

type ExtendedScore = {
  readonly matched: boolean; readonly proportion: number; readonly earned: number;
  readonly bestSchemeIndex?: number; readonly bestSchemeId?: string;
};
type PrecisionField = 'significantFigures' | 'decimalPlaces';
type ScoredEvaluation = ExtendedScore & {
  readonly state: 'scored';
  readonly grader_audit?: ExtendedScore & {
    readonly precisionMismatches: readonly { readonly field: PrecisionField; readonly expected: number; readonly actual: number | null }[];
  };
};
export type ExtendedEvaluationResult = ScoredEvaluation
  | { readonly state: 'escalate' }
  | { readonly state: 'ungradable'; readonly reason: string };

export const numericEquivalenceEvaluator = { id: 'numeric-equivalence', version: '1' } as const;
const numericToleranceEvaluator = { id: 'numeric-tolerance', version: '1' } as const;
const numericEvaluators = [numericEquivalenceEvaluator, numericToleranceEvaluator] as const;
export const multiSchemeBestEvaluator = { id: 'multi-scheme-best', version: '1' } as const;
export const rangeConstraintEvaluator = { id: 'range-constraint', version: '1' } as const;
export const topologyEquivalenceEvaluator = { id: 'topology-equivalence', version: '1' } as const;
export const extendedQuestionEvaluators = [
  ...numericEvaluators, multiSchemeBestEvaluator, rangeConstraintEvaluator, topologyEquivalenceEvaluator,
] as const;
export const isNumericEquivalenceEvaluator = (evaluator: AssessmentEvaluatorRef): boolean =>
  numericEvaluators.some(entry => entry.id === evaluator.id && entry.version === evaluator.version);

const answerNumberPattern = /^([+-]?\d+\s*\/\s*\d+|[+-]?10\s*\^\s*(?:\{\s*[+-]?\d+\s*\}|[+-]?\d+)|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+|\s*(?:×|\*|·|\\times)\s*10\s*\^\s*(?:\{\s*[+-]?\d+\s*\}|[+-]?\d+))?)(?:\s+(\S.*))?$/u;
const precisionPattern = /^[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/u;
const precisionFields = ['significantFigures', 'decimalPlaces'] as const;
const normSpaces = (s: string) => s.trim().replace(/\s+/gu, ' ');
const squashUnit = (value: string | null | undefined): string | null | undefined =>
  typeof value === 'string' ? normSpaces(value) || null : value;
const finiteParam = (value: unknown, label: string): Rational => rationalOf(finiteNumber(value, label))!;

function requireCriterionHeader(criterion: AssessmentCriterion, ref: AssessmentEvaluatorRef, label: string, singleInput = true) {
  if (criterion.evaluator.id !== ref.id || criterion.evaluator.version !== ref.version) throw new Error('扩展题目评估需要已知判定器版本。');
  if (criterion.maximum === null) throw new Error(`${label}需要冻结满分。`);
  if (singleInput && criterion.inputs.length !== 1) throw new Error(`${label}只支持单个作答字段。`);
  boundedDiagnosticRules(record(criterion.parameters).diagnosticRules);
  return criterion.maximum;
}

function normalizeUnit(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') throw new Error('答案单位无效。');
  const unit = squashUnit(value);
  if (typeof unit === 'string' && unit.length > 120) throw new Error('答案单位过长。');
  return unit;
}

function unitRequirement(unit: string | null | undefined, acceptedUnits: readonly string[]) {
  if (acceptedUnits.length) {
    if (unit != null && !acceptedUnits.includes(unit)) throw new Error('答案单位不在接受范围内。');
    return (actual: string | null | undefined) => actual != null && acceptedUnits.includes(actual);
  }
  return unit != null ? (actual: string | null | undefined) => actual === unit : () => true;
}

type NumericInput = { readonly number: number | string; readonly unit: string | null | undefined };
function numericInput(answer: AssessmentAnswerValue): NumericInput | null {
  if (answer.kind === 'numeric') return { number: answer.value, unit: squashUnit(answer.unit) };
  if (answer.kind === 'text') {
    const match = answerNumberPattern.exec(answer.value.normalize('NFKC').replace(/−/gu, '-').trim());
    const [spelling, tail] = [match?.[1], match?.[2]];
    if (!spelling || (tail && /^(?:×|\*|·|\\times|\/|\^)/u.test(tail))) return null;
    return { number: normalizeScientific(spelling), unit: tail?.replace(/\s+/gu, ' ') ?? null };
  }
  if (answer.kind === 'structured' && !Array.isArray(answer.value)) {
    const { kind, value, unit } = answer.value as { readonly kind?: unknown; readonly value?: unknown; readonly unit?: unknown };
    if (kind !== 'range' || typeof value !== 'number' || !Number.isFinite(value) || (unit != null && typeof unit !== 'string')) return null;
    return { number: value, unit: squashUnit(unit as string | null | undefined) };
  }
  return null;
}

function readSingleNumeric(answers: readonly AssessmentAnswerValue[], accepts: (u: string | null | undefined) => boolean) {
  if (answers.length !== 1) throw new Error('请提供该标准的全部作答字段。');
  const input = numericInput(answers[0]!);
  return { input, actual: input !== null && accepts(input.unit) ? numericAnswerRational(input.number) : null };
}

export function declaredSlotKinds(criterion: AssessmentCriterion, slots: readonly AnswerSlot[]) {
  return criterion.inputs.map(({ slotId, path }) => {
    const kind = slots.find(slot => slot.slotId === slotId)?.fields.find(field => field.path === path)?.kind;
    if (!kind) throw new Error(`标准 ${criterion.criterionId} 引用了未声明的作答位或路径。`);
    return kind;
  });
}

function validateNumericSlot(criterion: AssessmentCriterion, slots: readonly AnswerSlot[] | undefined) {
  if (slots && !['numeric', 'text', 'structured'].includes(declaredSlotKinds(criterion, slots)[0]!)) {
    throw new Error('数值评估须绑定数值、文本或结构化字段。');
  }
}

function readNumericRule(criterion: AssessmentCriterion) {
  const ref = numericEvaluators.find(entry => entry.id === criterion.evaluator.id);
  if (!ref) throw new Error('数值等价评估需要已知判定器。');
  const maximum = requireCriterionHeader(criterion, ref, '数值等价评估');
  const params = record(criterion.parameters);
  fields(params, 'expected', 'tolerance', 'unit', 'acceptedUnits', ...precisionFields, 'diagnosticRules');
  if (!Object.hasOwn(params, 'expected') || !Object.hasOwn(params, 'tolerance')) throw new Error('数值等价评估需要期望值与容差。');
  const expected = typeof params.expected === 'number' || typeof params.expected === 'string' ? numericAnswerRational(params.expected) : null;
  if (expected === null) throw new Error('期望数值无效。');
  const tolerance = finiteParam(params.tolerance, '数值容差');
  if (tolerance.numerator < 0n) throw new Error('数值容差必须是非负有限数值。');
  const unit = normalizeUnit(params.unit);
  const acceptedUnits = params.acceptedUnits === undefined ? [] : list(params.acceptedUnits).map(entry => {
    const normalized = normalizeUnit(entry);
    if (normalized == null) throw new Error('接受单位必须是非空文字。');
    return normalized;
  });
  if (new Set(acceptedUnits).size !== acceptedUnits.length) throw new Error('接受单位重复。');
  if (unit != null && acceptedUnits.length && !acceptedUnits.includes(unit)) throw new Error('默认单位须在接受范围内。');
  const precision = precisionFields.flatMap(field => params[field] === undefined ? [] : [{ field, expected: intInRange(params[field], field === 'decimalPlaces' ? 0 : 1, 512, field) }]);
  return { maximum, expected, tolerance, precision, accepts: unitRequirement(unit, acceptedUnits) };
}

function writtenPrecision(value: NumericInput['number']): Readonly<Record<PrecisionField, number>> | null {
  const match = precisionPattern.exec(String(value));
  if (!match) return null;
  const [, integer = '', fraction, exponent] = match;
  const digits = (integer + (fraction ?? '')).replace(/^0+/u, '');
  const sig = fraction === undefined && exponent === undefined ? digits.replace(/0+$/u, '') : digits;
  return { significantFigures: sig.length || fraction?.length || 1, decimalPlaces: Math.max(0, (fraction?.length ?? 0) - Number(exponent ?? 0)) };
}

export function validateNumericEquivalence(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]): void {
  readNumericRule(criterion);
  validateNumericSlot(criterion, slots);
}

export function evaluateNumericEquivalence(
  criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[],
): ExtendedEvaluationResult {
  const rule = readNumericRule(criterion);
  if (!fitsExtendedAnswerBudget(criterion, answers)) return overBudget;
  const { input, actual } = readSingleNumeric(answers, rule.accepts);
  if (actual === null || compareRationals(absRational(subtractRationals(actual, rule.expected)), rule.tolerance) > 0) {
    return { state: 'escalate' };
  }
  const concept = { state: 'scored' as const, matched: true, proportion: 1, earned: rule.maximum };
  if (!rule.precision.length) return concept;
  const precision = input ? writtenPrecision(normalizeScientific(String(input.number))) : null;
  const precisionMismatches = rule.precision.flatMap(({ field, expected }) => {
    const got = precision?.[field] ?? null;
    return got === expected ? [] : [{ field, expected, actual: got }];
  });
  const matched = precisionMismatches.length === 0;
  const grader_audit = { matched, proportion: Number(matched), earned: matched ? rule.maximum : 0, precisionMismatches };
  return { ...concept, grader_audit };
}

type SchemePlan = {
  readonly schemeId?: string;
  readonly weight: number;
  readonly answers: readonly AssessmentAnswerValue[];
};

function comparableAnswer(value: unknown): AssessmentAnswerValue | null {
  try {
    const row = record(value);
    if (row.kind === 'numeric') {
      fields(row, 'kind', 'value', 'unit');
      const unit = normalizeUnit(row.unit);
      return (typeof row.value === 'number' || typeof row.value === 'string') && numericAnswerRational(row.value) !== null && unit !== undefined ? { kind: 'numeric', value: row.value, unit } : null;
    }
    if (row.kind === 'text') {
      fields(row, 'kind', 'value');
      return typeof row.value === 'string' && row.value.trim() ? { kind: 'text', value: row.value } : null;
    }
    if (row.kind === 'structured') {
      fields(row, 'kind', 'value');
      const s = record(row.value);
      fields(s, 'kind', 'ids');
      const ids = list(s.ids);
      return (s.kind === 'selection' || s.kind === 'breaks') && ids.every(id => typeof id === 'string' && id) && new Set(ids).size === ids.length
        ? { kind: 'structured', value: { kind: s.kind, ids: ids as string[] } } : null;
    }
    if (row.kind !== 'trace') return null;
    fields(row, 'kind', 'steps', 'ref');
    if ((row.steps !== undefined) === (row.ref !== undefined)) return null;
    if (row.steps !== undefined) {
      const rawSteps = list(row.steps);
      if (!rawSteps.length) return null;
      return {
        kind: 'trace',
        steps: rawSteps.map(entry => {
          const item = record(entry);
          fields(item, 'step', 'value');
          if (typeof item.step !== 'string' || !item.step.trim()) throw new Error('bad');
          return item.value === undefined ? { step: item.step } : { step: item.step, value: item.value as Json };
        }),
      };
    }
    const ref = record(row.ref);
    fields(ref, 'id', 'rev');
    return typeof ref.id === 'string' && ref.id && typeof ref.rev === 'number' && Number.isSafeInteger(ref.rev) && ref.rev >= 1
      ? { kind: 'trace', ref: { id: ref.id as FactId, rev: ref.rev as Revision } } : null;
  } catch { return null; }
}

function readMultiSchemeRule(criterion: AssessmentCriterion) {
  const [maximum, params] = [requireCriterionHeader(criterion, multiSchemeBestEvaluator, '多方案择优评估', false), record(criterion.parameters)];
  fields(params, 'schemes', 'diagnosticRules');
  const rows = list(params.schemes);
  if (rows.length < 1 || rows.length > 16) throw new Error('多方案择优评估需要 1–16 套作答方案。');
  const schemeIds = new Set<string>();
  const schemes: SchemePlan[] = rows.map(input => {
    const row = record(input);
    fields(row, 'schemeId', 'weight', 'match', 'answers');
    const schemeId = opt(row.schemeId, id => {
      if (typeof id !== 'string' || !id.trim() || schemeIds.has(id)) throw new Error('方案标识重复或无效。');
      schemeIds.add(id);
      return id;
    });
    const weight = row.weight === undefined ? 1 : finiteNumber(row.weight, '方案权重');
    if (weight <= 0 || weight > 1) throw new Error('方案权重须在 (0, 1] 内。');
    choice(row.match ?? 'all', ['all', 'proportional'] as const, '方案匹配方式');
    const answers = list(row.answers).map(v => {
      const parsed = comparableAnswer(v);
      if (!parsed) throw new Error('方案作答无效，或含附件、轨迹引用。');
      return parsed;
    });
    if (answers.length !== criterion.inputs.length) throw new Error('每套方案须覆盖所有标准输入。');
    return { weight, answers, ...compact({ schemeId }) };
  });
  return { maximum, schemes };
}

function answersEqual(expected: AssessmentAnswerValue, actual: AssessmentAnswerValue): boolean {
  if (expected.kind !== actual.kind) return false;
  if (expected.kind === 'numeric' && actual.kind === 'numeric') {
    const [left, right] = [numericAnswerRational(expected.value), numericAnswerRational(actual.value)];
    return (expected.unit === null || squashUnit(actual.unit) === expected.unit) && left !== null && right !== null && compareRationals(left, right) === 0;
  }
  if (expected.kind === 'text' && actual.kind === 'text') return normSpaces(expected.value) === normSpaces(actual.value);
  if (expected.kind === 'structured' && actual.kind === 'structured' && !Array.isArray(expected.value) && !Array.isArray(actual.value)) {
    const [l, r] = [expected.value, actual.value] as [{ kind?: unknown; ids?: unknown }, { kind?: unknown; ids?: unknown }];
    if ((l.kind !== 'selection' && l.kind !== 'breaks') || l.kind !== r.kind || !Array.isArray(l.ids) || !Array.isArray(r.ids) || l.ids.length !== r.ids.length) return false;
    const req = new Set(l.ids as string[]);
    const seen = new Set(r.ids.filter((id): id is string => typeof id === 'string' && req.has(id)));
    return seen.size === req.size && seen.size === r.ids.length;
  }
  if (expected.kind === 'trace' && actual.kind === 'trace') {
    if (expected.steps && actual.steps) {
      return expected.steps.length === actual.steps.length && expected.steps.every((exp, i) =>
        normSpaces(exp.step) === normSpaces(actual.steps![i]!.step) && JSON.stringify(exp.value ?? null) === JSON.stringify(actual.steps![i]!.value ?? null));
    }
    return Boolean(expected.ref && actual.ref && expected.ref.id === actual.ref.id && expected.ref.rev === actual.ref.rev);
  }
  return false;
}

export function validateMultiSchemeBest(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]): void {
  const { schemes } = readMultiSchemeRule(criterion);
  if (!slots) return;
  const kinds = declaredSlotKinds(criterion, slots);
  if (kinds.includes('attachment')) throw new Error('多方案择优评估不支持附件字段。');
  if (schemes.some(s => s.answers.some((a, i) => a.kind !== kinds[i]))) throw new Error('方案作答类型须与声明的作答字段一致。');
}

export function evaluateMultiSchemeBest(criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[]): ExtendedEvaluationResult {
  const { maximum, schemes } = readMultiSchemeRule(criterion);
  if (!fitsExtendedAnswerBudget(criterion, answers)) return overBudget;
  const bestSchemeIndex = schemes.findIndex(scheme =>
    scheme.weight === 1 && scheme.answers.every((expected, i) => answersEqual(expected, answers[i]!)),
  );
  if (bestSchemeIndex === -1) return { state: 'escalate' };
  return { state: 'scored', matched: true, proportion: 1, earned: maximum, bestSchemeIndex,
    ...compact({ bestSchemeId: schemes[bestSchemeIndex]?.schemeId }) };
}

function readRangeRule(criterion: AssessmentCriterion) {
  const [maximum, params] = [requireCriterionHeader(criterion, rangeConstraintEvaluator, '范围约束评估'), record(criterion.parameters)];
  fields(params, 'min', 'max', 'inclusiveMin', 'inclusiveMax', 'target', 'tolerance', 'unit', 'partialMargin', 'diagnosticRules');
  const [hasInterval, hasTarget] = [params.min !== undefined || params.max !== undefined, params.target !== undefined || params.tolerance !== undefined];
  if (hasInterval === hasTarget) throw new Error('范围约束评估需要区间模式或目标容差模式之一。');
  if ((params.inclusiveMin !== undefined && typeof params.inclusiveMin !== 'boolean') ||
      (params.inclusiveMax !== undefined && typeof params.inclusiveMax !== 'boolean')) throw new Error('区间端点开关须为布尔值。');
  const [inclusiveMin, inclusiveMax] = [!hasInterval || params.inclusiveMin !== false, !hasInterval || params.inclusiveMax !== false];
  let [min, max]: [Rational, Rational] = [rationalOf(0)!, rationalOf(0)!];
  if (hasInterval) {
    if (params.min === undefined || params.max === undefined) throw new Error('区间模式需要上下界。');
    [min, max] = [finiteParam(params.min, '区间下界'), finiteParam(params.max, '区间上界')];
    const cmp = compareRationals(min, max);
    if (cmp > 0) throw new Error('区间下界不能大于上界。');
    if (cmp === 0 && (!inclusiveMin || !inclusiveMax)) throw new Error('区间不能为空。');
  } else {
    if (params.target === undefined || params.tolerance === undefined) throw new Error('目标容差模式需要目标数值与容差。');
    if (params.inclusiveMin !== undefined || params.inclusiveMax !== undefined) throw new Error('目标容差模式不能混用区间端点字段。');
    const [target, tolerance] = [finiteParam(params.target, '目标数值'), finiteParam(params.tolerance, '目标容差')];
    if (tolerance.numerator < 0n) throw new Error('目标容差必须是非负有限数值。');
    [min, max] = [subtractRationals(target, tolerance), addRationals(target, tolerance)];
  }
  const partialMargin = params.partialMargin === undefined ? 0 : rationalToNumber(finiteParam(params.partialMargin, '部分给分宽度'));
  if (!(partialMargin >= 0)) throw new Error('部分给分宽度必须非负。');
  return { maximum, min, max, inclusiveMin, inclusiveMax, accepts: unitRequirement(normalizeUnit(params.unit), []) };
}

export function validateRangeConstraint(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]): void {
  readRangeRule(criterion);
  validateNumericSlot(criterion, slots);
}

export function evaluateRangeConstraint(criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[]): ExtendedEvaluationResult {
  const rule = readRangeRule(criterion);
  if (!fitsExtendedAnswerBudget(criterion, answers)) return overBudget;
  const { actual: value } = readSingleNumeric(answers, rule.accepts);
  if (value === null) return { state: 'escalate' };
  const [cmpMin, cmpMax] = [compareRationals(value, rule.min), compareRationals(value, rule.max)];
  if (cmpMin < 0 || cmpMax > 0 || (cmpMin === 0 && !rule.inclusiveMin) || (cmpMax === 0 && !rule.inclusiveMax)) {
    return { state: 'escalate' };
  }
  return { state: 'scored', matched: true, proportion: 1, earned: rule.maximum };
}

const overBudget = { state: 'ungradable', reason: '作答超出单槽位或单题载荷预算。' } as const;

function fitsExtendedAnswerBudget(criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[]) {
  if (answers.length !== criterion.inputs.length) throw new Error('请提供该标准的全部作答字段。');
  return fitsAssessmentAnswerBudget(answers.map((value, i) => ({ slotId: criterion.inputs[i]!.slotId, value })));
}

export const isExtendedQuestionEvaluator = (evaluator: AssessmentEvaluatorRef): boolean =>
  extendedQuestionEvaluators.some(entry => entry.id === evaluator.id && entry.version === evaluator.version);

function readTopologyCriterion(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  requireCriterionHeader(criterion, topologyEquivalenceEvaluator, '拓扑等价评估');
  if (slots && declaredSlotKinds(criterion, slots)[0] !== 'structured') throw new Error('拓扑等价评估须绑定单个结构化作答字段。');
  return topologyRule(criterion.parameters);
}

const numericDispatch = {
  validate: validateNumericEquivalence,
  evaluate: evaluateNumericEquivalence,
};
const extendedDispatch = {
  [numericEquivalenceEvaluator.id]: numericDispatch,
  [numericToleranceEvaluator.id]: numericDispatch,
  [multiSchemeBestEvaluator.id]: { validate: validateMultiSchemeBest, evaluate: evaluateMultiSchemeBest },
  [rangeConstraintEvaluator.id]: { validate: validateRangeConstraint, evaluate: evaluateRangeConstraint },
  [topologyEquivalenceEvaluator.id]: {
    validate: (c: AssessmentCriterion, s?: readonly AnswerSlot[]) => { readTopologyCriterion(c, s); },
    evaluate: (c: AssessmentCriterion, a: readonly AssessmentAnswerValue[]): ExtendedEvaluationResult => {
      const rule = readTopologyCriterion(c);
      if (!fitsExtendedAnswerBudget(c, a)) return overBudget;
      const matched = a[0]?.kind === 'structured' && matchesTopology(rule, a[0].value);
      return { state: 'scored', matched, proportion: Number(matched), earned: matched ? c.maximum! : 0 };
    },
  },
} as const;

const dispatchOf = (id: string) => {
  if (!Object.hasOwn(extendedDispatch, id)) throw new Error('未知的扩展题目判定器。');
  return extendedDispatch[id as keyof typeof extendedDispatch];
};
export const validateExtendedQuestionCriterion = (criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]): void => dispatchOf(criterion.evaluator.id).validate(criterion, slots);
export const evaluateExtendedQuestionCriterion = (
  criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[],
): ExtendedEvaluationResult => dispatchOf(criterion.evaluator.id).evaluate(criterion, answers);
