import type { FactId, Json, Revision } from '@mangekyo/kernel';
import type { AnswerSlot, AssessmentAnswerValue, AssessmentCriterion, AssessmentEvaluatorRef } from './views/assessment.ts';
import {
  absRational, addRationals, choice, compact, compareRationals, fields, finiteNumber, list, normalizeScientific,
  numericAnswerRational, rationalOf, rationalToNumber, record, subtractRationals, type Rational,
} from './views/parse.ts';
import { matchesTopology, topologyRule } from './topology-equivalence.ts';

export type ExtendedEvaluationResult = {
  readonly matched: boolean; readonly proportion: number; readonly earned: number;
  readonly bestSchemeIndex?: number; readonly bestSchemeId?: string;
};
type PrecisionField = 'significantFigures' | 'decimalPlaces';
type NumericEvaluationResult = ExtendedEvaluationResult & {
  readonly grader_audit?: ExtendedEvaluationResult & {
    readonly precisionMismatches: readonly { readonly field: PrecisionField; readonly expected: number; readonly actual: number | null }[];
  };
};

export const numericEquivalenceEvaluator = { id: 'numeric-equivalence', version: '1' } as const;
export const multiSchemeBestEvaluator = { id: 'multi-scheme-best', version: '1' } as const;
export const rangeConstraintEvaluator = { id: 'range-constraint', version: '1' } as const;
export const topologyEquivalenceEvaluator = { id: 'topology-equivalence', version: '1' } as const;
export const extendedQuestionEvaluators = [
  numericEquivalenceEvaluator, multiSchemeBestEvaluator, rangeConstraintEvaluator, topologyEquivalenceEvaluator,
] as const;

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
    if (unit !== undefined && unit !== null && !acceptedUnits.includes(unit)) throw new Error('答案单位不在接受范围内。');
    return (actual: string | null | undefined) => actual !== undefined && actual !== null && acceptedUnits.includes(actual);
  }
  return unit !== undefined && unit !== null ? (actual: string | null | undefined) => actual === unit : () => true;
}

type NumericInput = { readonly number: number | string; readonly unit: string | null | undefined };
function numericInput(answer: AssessmentAnswerValue): NumericInput | null {
  if (answer.kind === 'numeric') return { number: answer.value, unit: squashUnit(answer.unit) };
  if (answer.kind === 'text') {
    const match = answerNumberPattern.exec(answer.value.normalize('NFKC').replace(/−/gu, '-').trim());
    const spelling = match?.[1];
    const tail = match?.[2];
    if (!spelling || (tail && /^(?:×|\*|·|\\times|\/|\^)/u.test(tail))) return null;
    return { number: normalizeScientific(spelling), unit: tail?.replace(/\s+/gu, ' ') ?? null };
  }
  if (answer.kind === 'structured' && !Array.isArray(answer.value)) {
    const view = answer.value as { readonly kind?: unknown; readonly value?: unknown; readonly unit?: unknown };
    if (view.kind !== 'range' || typeof view.value !== 'number' || !Number.isFinite(view.value)) return null;
    if (view.unit !== undefined && view.unit !== null && typeof view.unit !== 'string') return null;
    return { number: view.value, unit: squashUnit(view.unit as string | null | undefined) };
  }
  return null;
}

export function declaredSlotKinds(criterion: AssessmentCriterion, slots: readonly AnswerSlot[]) {
  return criterion.inputs.map(({ slotId, path }) => {
    const kind = slots.find(slot => slot.slotId === slotId)?.fields.find(field => field.path === path)?.kind;
    if (!kind) throw new Error(`标准 ${criterion.criterionId} 引用了未声明的作答位或路径。`);
    return kind;
  });
}

function validateNumericSlot(criterion: AssessmentCriterion, slots: readonly AnswerSlot[] | undefined) {
  if (!slots) return;
  const [kind] = declaredSlotKinds(criterion, slots);
  if (kind !== 'numeric' && kind !== 'text' && kind !== 'structured') throw new Error('数值评估须绑定数值、文本或结构化字段。');
}

function readNumericRule(criterion: AssessmentCriterion) {
  const maximum = requireCriterionHeader(criterion, numericEquivalenceEvaluator, '数值等价评估');
  const params = record(criterion.parameters);
  fields(params, 'expected', 'tolerance', 'unit', 'acceptedUnits', ...precisionFields);
  if (!Object.hasOwn(params, 'expected') || !Object.hasOwn(params, 'tolerance')) throw new Error('数值等价评估需要期望值与容差。');
  if (typeof params.expected !== 'number' && typeof params.expected !== 'string') throw new Error('期望数值无效。');
  const expected = numericAnswerRational(params.expected);
  if (expected === null) throw new Error('期望数值无效。');
  const tolerance = finiteParam(params.tolerance, '数值容差');
  if (tolerance.numerator < 0n) throw new Error('数值容差必须是非负有限数值。');
  const unit = normalizeUnit(params.unit);
  const acceptedUnits = params.acceptedUnits === undefined ? [] : list(params.acceptedUnits).map(entry => {
    const normalized = normalizeUnit(entry);
    if (normalized === undefined || normalized === null) throw new Error('接受单位必须是非空文字。');
    return normalized;
  });
  if (new Set(acceptedUnits).size !== acceptedUnits.length) throw new Error('接受单位重复。');
  if (unit !== undefined && unit !== null && acceptedUnits.length && !acceptedUnits.includes(unit)) throw new Error('默认单位须在接受范围内。');
  const precision = precisionFields.flatMap(field => {
    const exp = params[field];
    if (exp === undefined) return [];
    if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp < (field === 'decimalPlaces' ? 0 : 1) || exp > 512) {
      throw new Error(`${field} 超出精度范围。`);
    }
    return [{ field, expected: exp }];
  });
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

export function evaluateNumericEquivalence(criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[]): NumericEvaluationResult {
  const rule = readNumericRule(criterion);
  if (answers.length !== 1) throw new Error('请提供该标准的全部作答字段。');
  const input = numericInput(answers[0]!);
  const actual = input !== null && rule.accepts(input.unit) ? numericAnswerRational(input.number) : null;
  const matched = actual !== null && compareRationals(absRational(subtractRationals(actual, rule.expected)), rule.tolerance) <= 0;
  const concept = { matched, proportion: Number(matched), earned: matched ? rule.maximum : 0 };
  if (!rule.precision.length) return concept;
  const precision = matched && input ? writtenPrecision(normalizeScientific(String(input.number))) : null;
  const precisionMismatches = matched ? rule.precision.flatMap(({ field, expected }) => {
    const got = precision?.[field] ?? null;
    return got === expected ? [] : [{ field, expected, actual: got }];
  }) : [];
  const auditMatched = matched && !precisionMismatches.length;
  return { ...concept, grader_audit: { matched: auditMatched, proportion: Number(auditMatched), earned: auditMatched ? rule.maximum : 0, precisionMismatches } };
}

type SchemePlan = { readonly schemeId?: string; readonly weight: number; readonly match: 'all' | 'proportional'; readonly answers: readonly AssessmentAnswerValue[] };

function comparableAnswer(value: unknown): AssessmentAnswerValue | null {
  try {
    const row = record(value);
    switch (row.kind) {
      case 'numeric': {
        fields(row, 'kind', 'value', 'unit');
        const unit = normalizeUnit(row.unit);
        if ((typeof row.value !== 'number' && typeof row.value !== 'string') || numericAnswerRational(row.value) === null || unit === undefined) return null;
        return { kind: 'numeric', value: row.value, unit };
      }
      case 'text':
        fields(row, 'kind', 'value');
        return typeof row.value === 'string' && row.value.trim() ? { kind: 'text', value: row.value } : null;
      case 'structured': {
        fields(row, 'kind', 'value');
        const s = record(row.value);
        fields(s, 'kind', 'ids');
        const ids = list(s.ids);
        if ((s.kind !== 'selection' && s.kind !== 'breaks') || ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) return null;
        return { kind: 'structured', value: { kind: s.kind, ids: ids as string[] } };
      }
      case 'trace': {
        fields(row, 'kind', 'steps', 'ref');
        if ((row.steps !== undefined) === (row.ref !== undefined)) return null;
        if (row.steps !== undefined) {
          const rawSteps = list(row.steps);
          if (!rawSteps.length) return null;
          const steps: { readonly step: string; readonly value?: Json }[] = [];
          for (const entry of rawSteps) {
            const item = record(entry);
            fields(item, 'step', 'value');
            if (typeof item.step !== 'string' || !item.step.trim()) return null;
            steps.push(item.value === undefined ? { step: item.step } : { step: item.step, value: item.value as Json });
          }
          return { kind: 'trace', steps };
        }
        const ref = record(row.ref);
        fields(ref, 'id', 'rev');
        if (typeof ref.id !== 'string' || !ref.id || typeof ref.rev !== 'number' || !Number.isSafeInteger(ref.rev) || ref.rev < 1) return null;
        return { kind: 'trace', ref: { id: ref.id as FactId, rev: ref.rev as Revision } };
      }
      default: return null;
    }
  } catch {
    return null;
  }
}

function readMultiSchemeRule(criterion: AssessmentCriterion) {
  const maximum = requireCriterionHeader(criterion, multiSchemeBestEvaluator, '多方案择优评估', false);
  const params = record(criterion.parameters);
  fields(params, 'schemes');
  const rows = list(params.schemes);
  if (rows.length < 1 || rows.length > 16) throw new Error('多方案择优评估需要 1–16 套作答方案。');
  const schemeIds = new Set<string>();
  const schemes: SchemePlan[] = rows.map(input => {
    const row = record(input);
    fields(row, 'schemeId', 'weight', 'match', 'answers');
    const schemeId = row.schemeId;
    if (schemeId !== undefined) {
      if (typeof schemeId !== 'string' || !schemeId.trim() || schemeIds.has(schemeId)) throw new Error('方案标识重复或无效。');
      schemeIds.add(schemeId);
    }
    const weight = row.weight === undefined ? 1 : finiteNumber(row.weight, '方案权重');
    if (weight <= 0 || weight > 1) throw new Error('方案权重须在 (0, 1] 内。');
    const match = choice(row.match ?? 'all', ['all', 'proportional'] as const, '方案匹配方式');
    const answers = list(row.answers).map(v => {
      const parsed = comparableAnswer(v);
      if (!parsed) throw new Error('方案作答无效，或含附件、轨迹引用。');
      return parsed;
    });
    if (answers.length !== criterion.inputs.length) throw new Error('每套方案须覆盖所有标准输入。');
    return compact({ schemeId, weight, match, answers });
  });
  return { maximum, schemes };
}

function answersEqual(expected: AssessmentAnswerValue, actual: AssessmentAnswerValue): boolean {
  if (expected.kind !== actual.kind) return false;
  if (expected.kind === 'numeric' && actual.kind === 'numeric') {
    const left = numericAnswerRational(expected.value);
    const right = numericAnswerRational(actual.value);
    return (expected.unit === null || squashUnit(actual.unit) === expected.unit) && left !== null && right !== null && compareRationals(left, right) === 0;
  }
  if (expected.kind === 'text' && actual.kind === 'text') return normSpaces(expected.value) === normSpaces(actual.value);
  if (expected.kind === 'structured' && actual.kind === 'structured' && !Array.isArray(expected.value) && !Array.isArray(actual.value)) {
    const l = expected.value as { kind?: unknown; ids?: unknown };
    const r = actual.value as { kind?: unknown; ids?: unknown };
    if ((l.kind !== 'selection' && l.kind !== 'breaks') || l.kind !== r.kind || !Array.isArray(l.ids) || !Array.isArray(r.ids) || l.ids.length !== r.ids.length) return false;
    const req = new Set(l.ids as string[]);
    const seen = new Set<string>();
    for (const id of r.ids) {
      if (typeof id !== 'string' || !req.has(id) || seen.has(id)) return false;
      seen.add(id);
    }
    return seen.size === req.size;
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
  if (kinds.some(kind => kind === 'attachment')) throw new Error('多方案择优评估不支持附件字段。');
  if (schemes.some(s => s.answers.some((a, i) => a.kind !== kinds[i]))) throw new Error('方案作答类型须与声明的作答字段一致。');
}

export function evaluateMultiSchemeBest(criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[]): ExtendedEvaluationResult {
  const { maximum, schemes } = readMultiSchemeRule(criterion);
  if (answers.length !== criterion.inputs.length) throw new Error('请提供该标准的全部作答字段。');
  let bestProportion = 0;
  let bestIndex = -1;
  for (const [index, scheme] of schemes.entries()) {
    const hits = scheme.answers.filter((exp, i) => answersEqual(exp, answers[i]!)).length;
    if (scheme.match === 'all' && hits !== scheme.answers.length) continue;
    const proportion = scheme.weight * (scheme.match === 'all' ? 1 : hits / scheme.answers.length);
    if (proportion > bestProportion + 1e-12) {
      bestProportion = proportion;
      bestIndex = index;
    }
  }
  return compact({
    matched: bestProportion > 0, proportion: bestProportion, earned: maximum * bestProportion,
    bestSchemeIndex: bestIndex >= 0 ? bestIndex : undefined,
    bestSchemeId: bestIndex >= 0 ? schemes[bestIndex]?.schemeId : undefined,
  });
}

function readRangeRule(criterion: AssessmentCriterion) {
  const maximum = requireCriterionHeader(criterion, rangeConstraintEvaluator, '范围约束评估');
  const params = record(criterion.parameters);
  fields(params, 'min', 'max', 'inclusiveMin', 'inclusiveMax', 'target', 'tolerance', 'unit', 'partialMargin');
  const hasInterval = params.min !== undefined || params.max !== undefined;
  const hasTarget = params.target !== undefined || params.tolerance !== undefined;
  if (hasInterval === hasTarget) throw new Error('范围约束评估需要区间模式或目标容差模式之一。');
  if ((params.inclusiveMin !== undefined && typeof params.inclusiveMin !== 'boolean') ||
      (params.inclusiveMax !== undefined && typeof params.inclusiveMax !== 'boolean')) throw new Error('区间端点开关须为布尔值。');
  let min: Rational;
  let max: Rational;
  let inclusiveMin = true;
  let inclusiveMax = true;
  if (hasInterval) {
    if (params.min === undefined || params.max === undefined) throw new Error('区间模式需要上下界。');
    min = finiteParam(params.min, '区间下界');
    max = finiteParam(params.max, '区间上界');
    if (compareRationals(min, max) > 0) throw new Error('区间下界不能大于上界。');
    inclusiveMin = params.inclusiveMin !== false;
    inclusiveMax = params.inclusiveMax !== false;
    if (compareRationals(min, max) === 0 && (!inclusiveMin || !inclusiveMax)) throw new Error('区间不能为空。');
  } else {
    if (params.target === undefined || params.tolerance === undefined) throw new Error('目标容差模式需要目标数值与容差。');
    if (params.inclusiveMin !== undefined || params.inclusiveMax !== undefined) throw new Error('目标容差模式不能混用区间端点字段。');
    const target = finiteParam(params.target, '目标数值');
    const tolerance = finiteParam(params.tolerance, '目标容差');
    if (tolerance.numerator < 0n) throw new Error('目标容差必须是非负有限数值。');
    min = subtractRationals(target, tolerance);
    max = addRationals(target, tolerance);
  }
  const partialMargin = params.partialMargin === undefined ? 0 : rationalToNumber(finiteParam(params.partialMargin, '部分给分宽度'));
  if (!(partialMargin >= 0)) throw new Error('部分给分宽度必须非负。');
  return { maximum, min, max, inclusiveMin, inclusiveMax, partialMargin, accepts: unitRequirement(normalizeUnit(params.unit), []) };
}

export function validateRangeConstraint(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]): void {
  readRangeRule(criterion);
  validateNumericSlot(criterion, slots);
}

export function evaluateRangeConstraint(criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[]): ExtendedEvaluationResult {
  const rule = readRangeRule(criterion);
  if (answers.length !== 1) throw new Error('请提供该标准的全部作答字段。');
  const input = numericInput(answers[0]!);
  const value = input !== null && rule.accepts(input.unit) ? numericAnswerRational(input.number) : null;
  let proportion = 0;
  if (value !== null) {
    const cmpMin = compareRationals(value, rule.min);
    const cmpMax = compareRationals(value, rule.max);
    if (cmpMin < 0 || cmpMax > 0) {
      if (rule.partialMargin > 0) {
        const distance = rationalToNumber(absRational(subtractRationals(value, cmpMin < 0 ? rule.min : rule.max)));
        proportion = Math.max(0, 1 - Math.max(0, distance) / rule.partialMargin);
      }
    } else if ((cmpMin !== 0 || rule.inclusiveMin) && (cmpMax !== 0 || rule.inclusiveMax)) {
      proportion = 1;
    }
  }
  return { matched: proportion > 0, proportion, earned: rule.maximum * proportion };
}

export const isExtendedQuestionEvaluator = (evaluator: AssessmentEvaluatorRef): boolean =>
  extendedQuestionEvaluators.some(entry => entry.id === evaluator.id && entry.version === evaluator.version);

function readTopologyCriterion(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  requireCriterionHeader(criterion, topologyEquivalenceEvaluator, '拓扑等价评估');
  if (slots && declaredSlotKinds(criterion, slots)[0] !== 'structured') throw new Error('拓扑等价评估须绑定单个结构化作答字段。');
  return topologyRule(criterion.parameters);
}

export function validateExtendedQuestionCriterion(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]): void {
  switch (criterion.evaluator.id) {
    case numericEquivalenceEvaluator.id: return validateNumericEquivalence(criterion, slots);
    case multiSchemeBestEvaluator.id: return validateMultiSchemeBest(criterion, slots);
    case rangeConstraintEvaluator.id: return validateRangeConstraint(criterion, slots);
    case topologyEquivalenceEvaluator.id:
      readTopologyCriterion(criterion, slots);
      return;
    default: throw new Error('未知的扩展题目判定器。');
  }
}

export function evaluateExtendedQuestionCriterion(criterion: AssessmentCriterion, answers: readonly AssessmentAnswerValue[]): number {
  switch (criterion.evaluator.id) {
    case numericEquivalenceEvaluator.id: return evaluateNumericEquivalence(criterion, answers).proportion;
    case multiSchemeBestEvaluator.id: return evaluateMultiSchemeBest(criterion, answers).proportion;
    case rangeConstraintEvaluator.id: return evaluateRangeConstraint(criterion, answers).proportion;
    case topologyEquivalenceEvaluator.id: {
      const rule = readTopologyCriterion(criterion);
      if (answers.length !== 1) throw new Error('请提供该标准的全部作答字段。');
      return Number(answers[0]?.kind === 'structured' && matchesTopology(rule, answers[0].value));
    }
    default: throw new Error('未知的扩展题目判定器。');
  }
}
