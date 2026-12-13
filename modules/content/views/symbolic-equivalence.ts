import { compileAssessmentMathExpr } from '@mangekyo/presentation-runtime/math-expr';
import type { AnswerSlot, AssessmentAnswerValue, AssessmentCriterion } from './assessment.ts';
import { criterionEvaluator, mathVariable, nonNegative, numericBounds, requireInputKinds } from './composable-grading.ts';
import { fields, intInRange, record, text } from './parse.ts';

export const symbolicEquivalenceEvaluator = { id: 'symbolic-equivalence', version: '1' } as const;

const MAX_VARIABLES = 16;

function hashUint32(seed: number): number {
  let state = seed >>> 0;
  state = Math.imul(state ^ (state >>> 16), 0x85ebca6b) >>> 0;
  state = Math.imul(state ^ (state >>> 13), 0xc2b2ae35) >>> 0;
  return (state ^ (state >>> 16)) >>> 0;
}

function variableSamples(count: number, dimension: number): readonly number[] {
  const strata = Array.from({ length: count }, (_, i) => i);
  for (let i = count - 1; i > 0; i--) {
    const swap = hashUint32(Math.imul(dimension + 1, 0x9e3779b1) ^ Math.imul(i + 1, 0x7f4a7c15)) % (i + 1);
    [strata[i], strata[swap]] = [strata[swap]!, strata[i]!];
  }
  return strata.map((stratum, i) => {
    const u = hashUint32(Math.imul(dimension + 1, 0x517cc1b7) ^ Math.imul(i + 1, 0x27d4eb2d)) / 4_294_967_296;
    return (stratum + 0.05 + 0.9 * u) / count;
  });
}

function readRule(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  requireInputKinds(criterion, slots, ['text']);
  const params = record(criterion.parameters);
  fields(params, 'expected', 'variables', 'probeCount', 'tolerance', 'relativeTolerance', 'formalExpected', 'diagnosticRules');
  const variables = Object.entries(record(params.variables ?? {}));
  if (variables.length > MAX_VARIABLES) throw new Error('符号变量超出预算。');
  const bounds = variables.map(([name, range]) => [mathVariable(name), numericBounds(range)] as const);
  if (bounds.some(([, { min, max }]) => min === max)) throw new Error('探针区间须有非零宽度。');
  const names = bounds.map(([name]) => name);
  const count = intInRange(params.probeCount ?? 16, bounds.length ? 4 : 1, 16, '探针数');
  const tolerance = nonNegative(params.tolerance ?? 1e-9, '绝对容差');
  const relative = nonNegative(params.relativeTolerance ?? 1e-8, '相对容差');
  const expected = compileAssessmentMathExpr(text(params.expected, '参考表达式'), names);
  const formal = params.formalExpected === undefined ? undefined : text(params.formalExpected, '形式核验表达式');
  if (formal !== undefined) compileAssessmentMathExpr(formal, names);
  const probeCount = names.length ? count : 1;
  const coordinates = bounds.map((_, j) => variableSamples(probeCount, j));
  const probes = Array.from({ length: probeCount }, (_, i) => {
    const vars = Object.fromEntries(bounds.map(([name, { min, max }], j) =>
      [name, min + (max - min) * coordinates[j]![i]!],
    ));
    return { vars, expected: expected(vars) };
  }).filter(probe => Number.isFinite(probe.expected));
  if (probes.length < (names.length ? 4 : 1)) throw new Error('参考表达式缺少足够的有限探针。');
  return ([answer]: readonly AssessmentAnswerValue[]) => {
    if (answer?.kind !== 'text') throw new Error('符号判定须绑定文字作答。');
    const actual = compileAssessmentMathExpr(answer.value, names);
    const matched = probes.every(probe => {
      const result = actual(probe.vars);
      const scale = Math.max(Math.abs(result), Math.abs(probe.expected));
      return Number.isFinite(result) && (result === probe.expected ||
        Math.abs(result - probe.expected) <= tolerance || Math.abs(result / scale - probe.expected / scale) <= relative);
    });
    const normalize = (source: string) => source.replace(/\s+/gu, '');
    return {
      state: 'scored' as const, proportion: Number(matched),
      ...(formal === undefined ? {} : { formalMatch: matched && normalize(answer.value) === normalize(formal) }),
    };
  };
}

export const { validate: validateSymbolicEquivalence, evaluate: evaluateSymbolicEquivalence } =
  criterionEvaluator(symbolicEquivalenceEvaluator, readRule);
