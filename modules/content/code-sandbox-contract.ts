import type {
  CodeCaseOutcomeWire, CodeCaseStatusWire, CodeLanguageWire, CodeSandboxExecutorKindWire,
  CodeSandboxProjectionWire, CodeSandboxRunReportWire, CodeSandboxRunResultWire,
} from '@mangekyo/kernel';
import type { AnswerSlot, AssessmentCriterion } from './assessment-values.ts';
import {
  absRational, choice, compact, compareRationals, dedupeStrings, fields, intInRange, isPlainObject,
  jsonDeepEqual, list, nonNegativeFinite, rationalOf, record, requireIso, subtractRationals, text,
} from './parse.ts';
import { declaredSlotKinds } from './question-evaluators.ts';

export const codeTestSuiteEvaluator = { id: 'code-test-suite', version: '1' } as const;
export const codeLanguages = ['python', 'javascript', 'typescript'] as const satisfies readonly CodeLanguageWire[];
export const codeCompareModes = ['exact', 'trimmed', 'json_deep', 'numeric_tolerance'] as const;
export const isolatedCodeSandboxExecutorKind: CodeSandboxExecutorKindWire = 'isolated-code-sandbox';
const pythonTemplateSlot = /([①-⑳])|\{\{([A-Za-z][A-Za-z0-9_]{0,63})\}\}/gu;

export const replacePythonTemplateSlots = (template: string, replace: (slotId: string) => string): string =>
  template.replace(pythonTemplateSlot, (_, circled: string | undefined, named: string) => replace(circled ?? named));
export const pythonTemplateSlotIds = (template: string): readonly string[] =>
  [...new Set(Array.from(template.matchAll(pythonTemplateSlot), ([, circled, named]) => circled ?? named ?? ''))];

export class CodeSandboxExecutorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodeSandboxExecutorError';
  }
}

export type CodeLanguage = CodeLanguageWire;
export type CodeCompareMode = (typeof codeCompareModes)[number];
export type CodeTestCase = {
  readonly caseId: string; readonly input: string; readonly expectedOutput: string; readonly weight: number;
  readonly hidden?: boolean; readonly compareMode?: CodeCompareMode; readonly tolerance?: number;
};
export type CodeSandboxLimits = { readonly timeoutMs: number; readonly memoryMb: number; readonly maxOutputBytes: number };
export type CodeTestSuiteRule = {
  readonly language: CodeLanguage; readonly entrypoint?: string; readonly limits: CodeSandboxLimits;
  readonly cases: readonly CodeTestCase[]; readonly qualitativeDimensions: readonly string[]; readonly templateCode?: string;
};
export type CodeCaseRunStatus = Exclude<CodeCaseStatusWire, 'missing'>;
export type CodeCaseRunResult = CodeSandboxRunResultWire;
export type CodeSandboxRunReport = Omit<CodeSandboxRunReportWire, 'executorKind'> & { readonly executorKind: string };
export type CodeQualitativeDimensionAssessment = { readonly dimension: string; readonly state: 'unknown'; readonly countsTowardMastery: false; readonly reason: string };
export type CodeCaseOutcome = CodeCaseOutcomeWire;
export type CodeSandboxProjection = Omit<CodeSandboxProjectionWire, 'qualitativeDimensions'> & { readonly qualitativeDimensions: readonly CodeQualitativeDimensionAssessment[] };

const runStatuses: readonly CodeCaseRunStatus[] = ['passed', 'failed', 'timeout', 'runtime_error', 'syntax_error', 'output_limit_exceeded'];
const statusDiagnostics: Readonly<Record<CodeCaseRunStatus, string>> = {
  passed: '', failed: '用例输出与期望不符。', timeout: '用例执行超时。',
  syntax_error: '代码存在语法错误。', runtime_error: '代码运行时发生异常。', output_limit_exceeded: '代码输出超出最大字节限制。',
};
const dedupeDimensions = (values: readonly unknown[] | undefined): readonly string[] =>
  values === undefined ? [] : dedupeStrings(values.map(entry => text(entry, '定性维度').trim()));

function outputMatches(testCase: CodeTestCase, actualOutput: string): boolean {
  const mode = testCase.compareMode ?? 'trimmed';
  if (mode === 'exact') return actualOutput === testCase.expectedOutput;
  if (mode === 'trimmed') return actualOutput.trim() === testCase.expectedOutput.trim();
  if (mode === 'json_deep') {
    try {
      return jsonDeepEqual(JSON.parse(actualOutput), JSON.parse(testCase.expectedOutput));
    } catch {
      return false;
    }
  }
  const actual = rationalOf(actualOutput.trim());
  const expected = rationalOf(testCase.expectedOutput.trim());
  return actual !== null && expected !== null && compareRationals(absRational(subtractRationals(actual, expected)), rationalOf(testCase.tolerance ?? 0)!) <= 0;
}

export function parseCodeTestSuiteRule(criterion: AssessmentCriterion): CodeTestSuiteRule {
  if (criterion.evaluator.id !== codeTestSuiteEvaluator.id || criterion.evaluator.version !== codeTestSuiteEvaluator.version) {
    throw new Error('代码测试套件评估必须使用 code-test-suite@1 判定器。');
  }
  if (criterion.maximum === null || !Number.isFinite(criterion.maximum) || criterion.maximum <= 0) throw new Error('代码测试套件评估需要正数冻结满分。');
  if (criterion.inputs.length !== 1) throw new Error('代码测试套件评估只支持单个作答字段。');
  const params = record(criterion.parameters);
  fields(params, 'language', 'entrypoint', 'limits', 'cases', 'qualitativeDimensions', 'templateCode');
  const language = choice(params.language, codeLanguages, '代码语言');
  const entrypoint = params.entrypoint === undefined ? undefined : text(params.entrypoint, '代码入口点');
  const templateCode = params.templateCode === undefined ? undefined : text(params.templateCode, '冻结代码模板');
  if (templateCode !== undefined && (language !== 'python' || templateCode.length > 16_000 || !pythonTemplateSlotIds(templateCode).length)) {
    throw new Error('代码模板须为带表达式插槽的 Python 源码。');
  }
  const rawLimits = record(params.limits);
  fields(rawLimits, 'timeoutMs', 'memoryMb', 'maxOutputBytes');
  const limits: CodeSandboxLimits = Object.freeze({
    timeoutMs: intInRange(rawLimits.timeoutMs, 100, 15000, '超时限制'),
    memoryMb: intInRange(rawLimits.memoryMb, 32, 512, '内存限制'),
    maxOutputBytes: intInRange(rawLimits.maxOutputBytes, 256, 65536, '输出字节限制'),
  });
  const rawCases = list(params.cases);
  if (rawCases.length < 1 || rawCases.length > 64) throw new Error('代码测试套件需要 1..64 个测试用例。');
  const seenIds = new Set<string>();
  const cases: CodeTestCase[] = rawCases.map(entry => {
    const row = record(entry);
    fields(row, 'caseId', 'input', 'expectedOutput', 'weight', 'hidden', 'compareMode', 'tolerance');
    const caseId = text(row.caseId, '用例标识').trim();
    if (seenIds.has(caseId)) throw new Error(`用例标识重复：${caseId}。`);
    seenIds.add(caseId);
    const input = text(row.input, '用例输入', true);
    const expectedOutput = text(row.expectedOutput, '期望输出', true);
    if (typeof row.weight !== 'number' || !Number.isFinite(row.weight) || row.weight <= 0) throw new Error('用例权重必须是正有限数值。');
    if (row.hidden !== undefined && typeof row.hidden !== 'boolean') throw new Error('用例隐藏开关须为布尔值。');
    const compareMode = row.compareMode === undefined ? undefined : choice(row.compareMode, codeCompareModes, '输出比较模式');
    let tolerance: number | undefined;
    if (compareMode === 'numeric_tolerance') tolerance = nonNegativeFinite(row.tolerance, '数值比较容差');
    else if (row.tolerance !== undefined) throw new Error('tolerance 仅适用于 numeric_tolerance 比较模式。');
    if (compareMode === 'json_deep') {
      try {
        JSON.parse(expectedOutput);
      } catch {
        throw new Error('json_deep 比较模式的期望输出必须是合法 JSON。');
      }
    }
    if (compareMode === 'numeric_tolerance' && rationalOf(expectedOutput.trim()) === null) throw new Error('numeric_tolerance 比较模式的期望输出必须是有限数值。');
    return Object.freeze(compact({ caseId, input, expectedOutput, weight: row.weight, hidden: row.hidden, compareMode, tolerance }));
  });
  if (!Number.isFinite(cases.reduce((sum, item) => sum + item.weight, 0))) throw new Error('测试用例总权重无效。');
  const qualitativeDimensions = Object.freeze(dedupeDimensions(params.qualitativeDimensions === undefined ? undefined : list(params.qualitativeDimensions)));
  return Object.freeze(compact({ language, entrypoint, limits, cases: Object.freeze(cases), qualitativeDimensions, templateCode }));
}

export function validateCodeTestSuiteCriterion(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]): void {
  const rule = parseCodeTestSuiteRule(criterion);
  if (!slots) return;
  const [kind] = declaredSlotKinds(criterion, slots);
  if (rule.templateCode !== undefined && kind !== 'structured') throw new Error('代码模板须绑定结构化插槽作答。');
  if (kind !== 'text' && kind !== 'structured') throw new Error('代码测试套件评估仅允许绑定 text 或 structured 作答字段。');
}

export function projectCodeSandboxOutcome(criterion: AssessmentCriterion, report: CodeSandboxRunReport): CodeSandboxProjection {
  if (!isPlainObject(report) || report.executorKind !== isolatedCodeSandboxExecutorKind) {
    throw new CodeSandboxExecutorError(`拒绝非隔离代码沙箱执行报告（executorKind=${isPlainObject(report) ? String(report.executorKind) : 'unknown'}），必须为 ${isolatedCodeSandboxExecutorKind}。`);
  }
  const rule = parseCodeTestSuiteRule(criterion);
  const maximum = criterion.maximum!;
  if (report.language !== rule.language) throw new Error(`执行报告语言（${report.language}）与规则语言（${rule.language}）不一致。`);
  if (report.executedAtIso !== undefined) requireIso(report.executedAtIso, '沙箱执行时间');
  if (report.totalDurationMs !== undefined && nonNegativeFinite(report.totalDurationMs, '总执行耗时') > rule.limits.timeoutMs * (rule.cases.length + 1)) throw new Error('总执行耗时超出沙箱超时上限范围。');
  if (report.peakMemoryMb !== undefined && nonNegativeFinite(report.peakMemoryMb, '峰值内存') > rule.limits.memoryMb * 2) throw new Error('峰值内存超出沙箱内存上限范围。');
  if (report.compileError !== undefined) text(report.compileError, '编译错误', true);
  if (report.timedOut !== undefined && typeof report.timedOut !== 'boolean') throw new Error('超时标记须为布尔值。');
  const caseById = new Map(rule.cases.map(item => [item.caseId, item]));
  const resultById = new Map<string, CodeCaseRunResult>();
  for (const entry of list(report.results)) {
    const row = record(entry);
    const caseId = text(row.caseId, '结果用例标识').trim();
    if (!caseById.has(caseId)) throw new Error(`执行报告包含未声明的用例标识：${caseId}。`);
    if (resultById.has(caseId)) throw new Error(`执行报告包含重复的用例标识：${caseId}。`);
    if (row.exitCode !== undefined && (typeof row.exitCode !== 'number' || !Number.isInteger(row.exitCode))) throw new Error('退出码必须是整数。');
    resultById.set(caseId, compact({
      caseId, status: choice(row.status, runStatuses, '用例执行状态'),
      actualOutput: row.actualOutput === undefined ? undefined : text(row.actualOutput, '实际输出', true),
      durationMs: row.durationMs === undefined ? undefined : nonNegativeFinite(row.durationMs, '用例耗时'),
      stderr: row.stderr === undefined ? undefined : text(row.stderr, '标准错误输出', true), exitCode: row.exitCode,
    }));
  }
  const timedOut = report.timedOut === true;
  const hasCompileError = report.compileError !== undefined && report.compileError.trim().length > 0;
  const missingCaseIds: string[] = [];
  const caseOutcomes: CodeCaseOutcome[] = rule.cases.map(testCase => {
    const res = resultById.get(testCase.caseId);
    const hidden = testCase.hidden === true;
    if (!res) {
      missingCaseIds.push(testCase.caseId);
      const diagnostic = hasCompileError ? '因编译/语法错误未执行该用例。' : timedOut ? '因沙箱整体超时未执行该用例。' : '执行报告缺失该用例结果。';
      return Object.freeze({ caseId: testCase.caseId, hidden, weight: testCase.weight, passed: false, status: 'missing' as const, diagnostic });
    }
    let passed = res.status === 'passed';
    let status: CodeCaseRunStatus = res.status;
    let diagnostic: string | undefined;
    if (passed && res.actualOutput === undefined) {
      passed = false;
      status = 'failed';
      diagnostic = '缺少实际输出，无法核验通过状态。';
    } else if (passed && !outputMatches(testCase, res.actualOutput!)) {
      passed = false;
      status = 'failed';
      diagnostic = `输出核验未通过（模式：${testCase.compareMode ?? 'trimmed'}）。`;
    } else if (!passed) diagnostic = statusDiagnostics[res.status];
    if (passed && hasCompileError) {
      passed = false;
      status = 'syntax_error';
      diagnostic = '代码存在语法错误。';
    }
    if (hidden && !passed) diagnostic = status === 'timeout' ? '隐藏用例执行超时。' : '隐藏用例未通过。';
    return Object.freeze(compact({ caseId: testCase.caseId, hidden, weight: testCase.weight, passed, status, durationMs: res.durationMs, stderr: hidden ? undefined : res.stderr, diagnostic }));
  });
  const totalWeight = rule.cases.reduce((sum, item) => sum + item.weight, 0);
  const proportion = caseOutcomes.reduce((sum, item) => sum + (item.passed ? item.weight : 0), 0) / totalWeight;
  const state: 'scored' | 'partial' | 'ungradable' = resultById.size === 0 && !hasCompileError ? 'ungradable' : !hasCompileError && !timedOut && missingCaseIds.length > 0 ? 'partial' : 'scored';
  const qualitativeDimensions: readonly CodeQualitativeDimensionAssessment[] = Object.freeze(
    dedupeDimensions([...rule.qualitativeDimensions, ...(report.qualitativeDimensions === undefined ? [] : list(report.qualitativeDimensions))]).map(dimension =>
      Object.freeze({ dimension, state: 'unknown' as const, countsTowardMastery: false as const, reason: '代码沙箱仅产出客观测试结果，定性维度保持 unknown 且不计入掌握度。' })),
  );
  return Object.freeze(compact({
    criterionId: criterion.criterionId, executorKind: isolatedCodeSandboxExecutorKind, language: rule.language, state, proportion, earned: maximum * proportion, maximum,
    passedCount: caseOutcomes.filter(item => item.passed).length, failedCount: caseOutcomes.filter(item => !item.passed && item.status !== 'missing').length,
    totalCount: rule.cases.length, missingCaseIds: Object.freeze(missingCaseIds), compileError: report.compileError, timedOut,
    totalDurationMs: report.totalDurationMs, peakMemoryMb: report.peakMemoryMb, caseOutcomes: Object.freeze(caseOutcomes), qualitativeDimensions,
  }));
}
