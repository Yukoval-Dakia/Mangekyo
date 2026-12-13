import { compileAssessmentMathExpr } from '@mangekyo/presentation-runtime/math-expr';
import type { AnswerSlot, AssessmentAnswerValue, AssessmentCriterion } from './assessment.ts';
import {
  boundedList, criterionEvaluator, fastPass, mathVariable, numericBounds, requireInputKinds, structured,
} from './composable-grading.ts';
import { choice, fields, finiteNumber, intInRange, numericAnswerRational, rationalToNumber, record, text } from './parse.ts';

export const statePredicateEvaluator = { id: 'state-predicate', version: '1' } as const;

function assertions(raw: unknown, names: readonly string[], label: string) {
  return boundedList(raw, 16, label).map(entry => {
    const row = record(entry);
    fields(row, 'expression', 'weight');
    const { expression, weight = 1 } = row;
    const score = finiteNumber(weight, '断言权重');
    if (score <= 0) throw new Error('断言权重须为正。');
    return { test: compileAssessmentMathExpr(text(expression, label), names), weight: score };
  });
}

function scalar(value: unknown): number {
  if (typeof value === 'boolean') return Number(value);
  return finiteNumber(value, '快照字段');
}

function stateField(name: string, raw: unknown) {
  if (raw === 'number' || raw === 'boolean') {
    return { names: [name], read(value: unknown) {
      if (typeof value !== raw) throw new Error('快照字段类型无效。');
      return [[name, scalar(value)]] as const;
    } };
  }
  const spec = record(raw);
  fields(spec, 'kind', 'length');
  const kind = choice(spec.kind, ['number-array', 'boolean-array'] as const, '快照数组类型');
  const length = intInRange(spec.length, 1, 32, '快照数组长度');
  const names = Array.from({ length }, (_, i) => `${name}_${i}`);
  return { names, read(value: unknown) {
    if (!Array.isArray(value) || value.length !== length) throw new Error('快照数组长度无效。');
    return names.map((entry, i) => {
      if (typeof value[i] !== (kind === 'number-array' ? 'number' : 'boolean')) throw new Error('快照数组元素类型无效。');
      return [entry, scalar(value[i])] as const;
    });
  } };
}

function simulationInputs(params: Record<string, unknown>, criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  requireInputKinds(criterion, slots, ['structured']);
  const inputs = Object.entries(record(params.inputBounds)).map(([key, range]) => [mathVariable(key), numericBounds(range)] as const);
  const names = inputs.map(([key]) => key);
  if (!names.length || names.length > 128 || names.includes('elapsedSec')) throw new Error('仿真控制变量无效。');
  return { names, read([answer]: readonly AssessmentAnswerValue[]) {
    const sample = record(structured(answer));
    fields(sample, 'kind', 'inputs', 'state', 'elapsedSec');
    if (sample.kind !== 'sim-snapshot') throw new Error('须提交仿真快照。');
    const controls = record(sample.inputs);
    fields(controls, ...names);
    return Object.fromEntries(inputs.map(([key, { min, max }]) => {
      const value = finiteNumber(controls[key], '仿真输入');
      if (value < min || value > max) throw new Error('仿真输入超出边界。');
      return [key, value];
    }));
  } };
}

function snapshotReader(params: Record<string, unknown>, criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  const inputs = simulationInputs(params, criterion, slots);
  const stateFields = Object.entries(record(params.stateFields))
    .map(([name, spec]) => [mathVariable(name), stateField(name, spec)] as const);
  const names = ['elapsedSec', ...inputs.names, ...stateFields.flatMap(([, field]) => field.names)];
  if (!stateFields.length || names.length > 128 || new Set(names).size !== names.length) {
    throw new Error('快照输入或状态字段无效。');
  }
  const invariants = assertions(params.invariants, names, '守恒量断言');
  const controls = new Set(['elapsedSec', ...inputs.names]);
  if (!invariants.some(check => check.test.references.some(name => !controls.has(name)))) {
    throw new Error('守恒量须核验仿真终态。');
  }
  const elapsed = numericBounds(params.elapsedBounds ?? { min: 0, max: 3600 });
  if (elapsed.min < 0) throw new Error('快照时长须为非负数。');
  return {
    names, invariants,
    read(answers: readonly AssessmentAnswerValue[]) {
      const snapshot = record(structured(answers[0]));
      const controls = inputs.read(answers);
      const state = record(snapshot.state);
      fields(state, ...stateFields.map(([key]) => key));
      const elapsedSec = finiteNumber(snapshot.elapsedSec, '快照时长');
      if (elapsedSec < elapsed.min || elapsedSec > elapsed.max) throw new Error('快照时长超出范围。');
      return Object.fromEntries([
        ['elapsedSec', elapsedSec],
        ...Object.entries(controls),
        ...stateFields.flatMap(([key, field]) => field.read(state[key])),
      ]);
    },
  };
}

function controlsReader(params: Record<string, unknown>, criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  const names = boundedList(params.variables, 128, '控制变量').map(mathVariable);
  if (new Set(names).size !== names.length) throw new Error('控制变量重复。');
  requireInputKinds(criterion, slots, names.map(() => 'numeric'));
  return { names, read(answers: readonly AssessmentAnswerValue[]) {
    return Object.fromEntries(names.map((name, i) => {
      const answer = answers[i];
      const rational = answer?.kind === 'numeric' ? numericAnswerRational(answer.value) : null;
      if (!rational) throw new Error('控制变量须为数值。');
      return [name, finiteNumber(rationalToNumber(rational), '控制变量')];
    }));
  } };
}

function readRule(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  const params = record(criterion.parameters);
  const mode = choice(params.mode, ['inputs-only', 'sim-snapshot'] as const, '状态判定模式');
  const snapshot = mode === 'sim-snapshot';
  const base = ['mode', 'assertions', 'diagnosticRules', 'masteryWeightMode'];
  if (snapshot) fields(params, ...base, 'inputBounds', 'stateFields', 'elapsedBounds', 'invariants');
  else fields(params, ...base, params.inputBounds === undefined ? 'variables' : 'inputBounds');
  choice(params.masteryWeightMode ?? 'full', ['full', 'formative-only'] as const, '掌握度计权');
  // A bound Sim contributes one structured answer. Only its bounded inputs enter closed-form expressions.
  const readInputs = params.inputBounds === undefined ? controlsReader : simulationInputs;
  const reader = snapshot ? snapshotReader(params, criterion, slots) : { ...readInputs(params, criterion, slots), invariants: [] };
  const { invariants } = reader;
  const checks = assertions(params.assertions, reader.names, '判定断言');
  if (checks.length + invariants.length > 16) throw new Error('断言超出预算。');
  if (!Number.isFinite(checks.reduce((sum, check) => sum + check.weight, 0))) throw new Error('断言总权重无效。');
  return (answers: readonly AssessmentAnswerValue[]) => {
    const values = reader.read(answers);
    if (!invariants.every(check => check.test(values) === 1)) throw new Error('守恒量核验失败。');
    let matched = true;
    for (const check of checks) {
      const result = check.test(values);
      if (result !== 0 && result !== 1) throw new Error('断言须返回布尔值。');
      if (result === 0) matched = false;
    }
    return fastPass(matched);
  };
}

export const { validate: validateStatePredicate, evaluate: evaluateStatePredicate } =
  criterionEvaluator(statePredicateEvaluator, readRule);
