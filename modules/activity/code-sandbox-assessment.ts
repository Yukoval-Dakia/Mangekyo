import { isRecord, type Json } from '@mangekyo/kernel';
import {
  isolatedCodeSandboxExecutorKind, parseCodeTestSuiteRule, projectCodeSandboxOutcome, replacePythonTemplateSlots,
  type CodeLanguage, type CodeSandboxRunReport,
} from '@mangekyo/module-content/facts/code-sandbox-contract';
import type { AssessmentCriterion, AssessmentCriterionOutcome, AssessmentRelease, AssessmentSubmission } from './assessment-values.ts';
import { criterionAnswers, isCodeTestSuiteCriterion } from './question-assessment.ts';

/**
 * Pure glue between frozen `code-test-suite@1` criteria and the injected isolated sandbox runner.
 * Expectations and hidden flags are stripped before execution; hidden-case diagnostics stay generic,
 * qualitative dimensions never count toward mastery, and a missing executor fails closed as ungradable.
 */

export type CodeSandboxRunnerInput = {
  readonly language: CodeLanguage;
  readonly sourceCode: string;
  readonly limits: { readonly timeoutMs: number; readonly memoryMb: number; readonly maxOutputBytes: number };
  readonly cases: readonly { readonly caseId: string; readonly input: string }[];
  readonly entrypoint?: string;
  readonly mode?: 'process' | 'container';
  readonly containerImage?: string;
  readonly totalTimeoutMs?: number;
  readonly signal?: AbortSignal;
};
export type CodeSandboxRunner = (input: CodeSandboxRunnerInput) => Promise<unknown>;

type Item = AssessmentRelease['items'][number];
type Suite = ReturnType<typeof parseCodeTestSuiteRule>;

const traceMarker = '\nMANGEKYO_TRACE_FRAMES_V1=';
const frameLimit = 64;

// This program runs as student-source input to the existing sandbox in both
// modes. It parses each slot as an expression and substitutes AST nodes only.
const templateHarness = String.raw`
import ast, contextlib, io, json, math, sys

template, answers, entrypoint, trace, byte_limit, frame_limit, marker = json.loads(PAYLOAD)
safe_calls = {'abs', 'all', 'any', 'bool', 'enumerate', 'float', 'int', 'len', 'list',
              'max', 'min', 'range', 'round', 'set', 'sorted', 'str', 'sum', 'tuple', 'zip'}
allowed = (ast.Constant, ast.Name, ast.Load, ast.BinOp, ast.UnaryOp, ast.BoolOp,
           ast.Compare, ast.IfExp, ast.List, ast.Tuple, ast.Dict, ast.Set, ast.Subscript,
           ast.Slice, ast.Call, ast.keyword, ast.operator, ast.unaryop, ast.boolop, ast.cmpop)

def expression(text):
    tree = ast.parse(text, mode='eval').body
    nodes = list(ast.walk(tree))
    if len(nodes) > 128:
        raise ValueError('Slot expression is too complex')
    for node in nodes:
        if not isinstance(node, allowed):
            raise ValueError('Slot must be a restricted expression')
        if isinstance(node, ast.Name) and node.id.startswith('_'):
            raise ValueError('Private slot name')
        if isinstance(node, ast.Call) and (not isinstance(node.func, ast.Name) or node.func.id not in safe_calls):
            raise ValueError('Unsupported function in slot expression')
        if isinstance(node, ast.keyword) and (node.arg is None or node.arg.startswith('_')):
            raise ValueError('Unsupported keyword in slot expression')
    return tree

seen = set()
class FillSlots(ast.NodeTransformer):
    def visit_Name(self, node):
        if node.id not in answers:
            return node
        if not isinstance(node.ctx, ast.Load):
            raise ValueError('Slot must be in an expression position')
        seen.add(node.id)
        replacement = expression(answers[node.id])
        for child in ast.walk(replacement):
            if hasattr(child, 'lineno'):
                ast.copy_location(child, node)
        return replacement

code = FillSlots().visit(ast.parse(template, '<template>', 'exec'))
if seen != answers.keys():
    raise ValueError('Every template slot must occur as an expression')

frames = []
def trace_value(value, depth=0):
    if value is None or type(value) is bool:
        return value
    if type(value) is int:
        return value if abs(value) <= 9007199254740991 else '<large integer>'
    if type(value) is float:
        return value if math.isfinite(value) else '<non-finite>'
    if type(value) is str:
        return value[:80].replace('\x00', '\ufffd').encode('utf-8', 'replace').decode('utf-8')
    if type(value) in (tuple, list) and depth < 2:
        return [trace_value(item, depth + 1) for item in value[:8]]
    return '<unsupported>'

def snapshot(frame, event, arg):
    if frame.f_code.co_filename != '<template>':
        return None
    if event in ('line', 'return') and len(frames) < frame_limit:
        # Exclude non-data locals such as functions and imported modules.
        keys = sorted(key for key, value in frame.f_locals.items() if not key.startswith('_')
                      and type(value) in (type(None), bool, int, float, str, tuple, list))
        variables = {key: trace_value(frame.f_locals[key]) for key in keys[:12]}
        frames.append({'line': frame.f_lineno, 'event': event, 'variables': variables})
    return snapshot if len(frames) < frame_limit else None

namespace = {'__name__': '<student>' if entrypoint else '__main__'}
if not trace:
    exec(compile(code, '<template>', 'exec'), namespace)
    if entrypoint:
        result = namespace[entrypoint](sys.stdin.read())
        if result is not None:
            print(result if isinstance(result, str) else json.dumps(result), end='')
else:
    class BoundedOutput(io.StringIO):
        bytes = 0
        def write(self, text):
            self.bytes += len(text.encode('utf-8', errors='replace'))
            if self.bytes > byte_limit:
                raise ValueError('Output limit exceeded')
            return super().write(text)

    out, err = BoundedOutput(), BoundedOutput()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            sys.settrace(snapshot)
            try:
                exec(compile(code, '<template>', 'exec'), namespace)
                if entrypoint:
                    result = namespace[entrypoint](sys.stdin.read())
                    if result is not None:
                        print(result if isinstance(result, str) else json.dumps(result), end='')
            finally:
                sys.settrace(None)
    finally:
        sys.stdout.write(out.getvalue())
        sys.stderr.write(err.getvalue())
    remaining = byte_limit - out.bytes - err.bytes - len(marker)
    encoded = []
    for frame in frames:
        row = json.dumps(frame, separators=(',', ':'), ensure_ascii=True)
        remaining -= len(row) + 1
        if remaining < 2:
            break
        encoded.append(row)
    if encoded:
        sys.stderr.write(marker + '[' + ','.join(encoded) + ']')
`.trim();

function buildTemplateSource(template: string, answer: unknown, rule: Suite, trace: boolean): string | null {
  if (!isRecord(answer) || !isRecord(answer.slotAnswers) || Object.keys(answer).some(key => key !== 'slotAnswers')) return null;
  const slots = answer.slotAnswers;
  const expressions: Record<string, string> = {};
  const names = new Map<string, string>();
  if (template.includes('__mangekyo_slot_')) return null;
  const substituted = replacePythonTemplateSlots(template, key => {
    let id = names.get(key);
    if (id === undefined) {
      id = `__mangekyo_slot_${names.size}`;
      names.set(key, id);
      const value = Object.hasOwn(slots, key) ? slots[key] : undefined;
      if (typeof value === 'string' && value.trim() && value.length <= 2_000 && value.isWellFormed()) expressions[id] = value.trim();
    }
    return id;
  });
  if (!names.size || names.size > 20 || Object.keys(expressions).length !== names.size ||
      Object.keys(slots).length !== names.size) return null;
  // Encode source and slot inputs as string data. Python never sees learner
  // characters as harness syntax.
  const data = [substituted, expressions, rule.entrypoint ?? null, trace, rule.limits.maxOutputBytes, frameLimit, traceMarker];
  const payload = JSON.stringify(JSON.stringify(data)).replace(/[\u2028\u2029]/gu, character =>
    character === '\u2028' ? '\\u2028' : '\\u2029');
  return templateHarness.replace('PAYLOAD', () => payload);
}

function parseTraceFrames(stderr: string, caseId: string) {
  const markerAt = stderr.lastIndexOf(traceMarker);
  if (markerAt < 0) return { stderr, frames: [] };
  const payload = stderr.slice(markerAt + traceMarker.length);
  const diagnostics = stderr.slice(0, markerAt);
  try {
    const rows: unknown = JSON.parse(payload);
    if (!Array.isArray(rows) || rows.length > frameLimit) return { stderr: diagnostics, frames: [] };
    const frames: Json[] = [];
    for (const row of rows as unknown[]) {
      if (!isRecord(row) || typeof row.line !== 'number' || !Number.isSafeInteger(row.line) || row.line < 1 ||
          (row.event !== 'line' && row.event !== 'return') || !isRecord(row.variables)) return { stderr: diagnostics, frames: [] };
      frames.push({ caseId, line: row.line, event: row.event, variables: row.variables as Json });
    }
    return { stderr: diagnostics, frames };
  } catch (error) {
    if (error instanceof SyntaxError) return { stderr: diagnostics, frames: [] };
    throw error;
  }
}

async function evaluateTemplate(rule: Suite, template: string, answer: unknown, run: CodeSandboxRunner) {
  const batches = [false, true].flatMap(hidden => {
    const cases = rule.cases.filter(testCase => (testCase.hidden === true) === hidden)
      .map(({ caseId, input }) => Object.freeze({ caseId, input }));
    return cases.length ? [{ cases, hidden, sourceCode: buildTemplateSource(template, answer, rule, !hidden) }] : [];
  });
  if (batches.some(batch => batch.sourceCode === null)) return null;
  const results: CodeSandboxRunReport['results'][number][] = [];
  const traceFrames: Json[] = [];
  const encoder = new TextEncoder();
  let remainingTraceBytes = 48 * 1024;
  let compileError: string | undefined, timedOut = false;
  for (const { cases, hidden, sourceCode } of batches) {
    if (sourceCode === null) return null;
    const raw = await run({ language: rule.language, limits: rule.limits, sourceCode, cases });
    if (!isRecord(raw) || raw.executorKind !== isolatedCodeSandboxExecutorKind || raw.language !== rule.language || !Array.isArray(raw.results) ||
        (raw.timedOut !== undefined && typeof raw.timedOut !== 'boolean') ||
        (raw.compileError !== undefined && typeof raw.compileError !== 'string'))
      throw new Error('代码模板沙箱报告不可信。');
    const report = raw as CodeSandboxRunReport;
    timedOut ||= report.timedOut === true;
    if (report.compileError !== undefined) compileError = '代码模板无法编译。';
    const caseIds = new Set(cases.map(row => row.caseId));
    for (const row of report.results) {
      if (!caseIds.has(row.caseId)) throw new Error('代码模板沙箱返回了其他批次用例。');
      if (hidden || typeof row.stderr !== 'string') {
        results.push(row);
        continue;
      }
      const { frames, stderr } = parseTraceFrames(row.stderr, row.caseId);
      results.push({ ...row, stderr });
      if (row.status === 'passed') for (const frame of frames) {
        remainingTraceBytes -= encoder.encode(JSON.stringify(frame)).byteLength;
        if (traceFrames.length >= 256 || remainingTraceBytes < 0) break;
        traceFrames.push(frame);
      }
    }
  }
  return { report: { executorKind: isolatedCodeSandboxExecutorKind, language: rule.language, results, timedOut,
    ...(compileError ? { compileError } : {}) }, traceFrames };
}

const ungradable = (key: { itemId: string; criterionId: string }, reason: string): AssessmentCriterionOutcome =>
  ({ ...key, state: 'ungradable', reason });

/** Evaluate one frozen code-test-suite criterion against the learner's submitted source. */
export async function evaluateCodeSandboxCriterion(
  item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission, run?: CodeSandboxRunner,
): Promise<AssessmentCriterionOutcome> {
  const key = { itemId: item.itemId, criterionId: criterion.criterionId };
  const answers = criterionAnswers(item, criterion, submission);
  const evidence = criterion.inputs.filter((_, index) => answers[index] !== undefined);
  if (!evidence.length) return { ...key, state: 'unsubmitted', reason: '未交此标准的作答。' };
  if (evidence.length !== answers.length) return { ...key, state: 'partial', evidence, reason: '此标准仍缺部分作答。' };
  if (!run) return ungradable(key, '未配置隔离代码沙箱执行器，此项无法客观评分。');
  const rule = parseCodeTestSuiteRule(criterion);
  const answer = answers[0]!;
  let projection: ReturnType<typeof projectCodeSandboxOutcome>;
  let traceFrames: Json[] | undefined;
  try {
    if (rule.templateCode !== undefined) {
      const template = await evaluateTemplate(rule, rule.templateCode, answer.kind === 'structured' ? answer.value : null, run);
      if (!template) return { ...key, state: 'scored', earned: 0, evidence, feedback: '请为冻结模板的各插槽提交表达式。' };
      projection = projectCodeSandboxOutcome(criterion, template.report);
      traceFrames = template.traceFrames;
    } else {
      const sourceCode = answer.kind === 'text' ? answer.value
        : answer.kind === 'structured' ? JSON.stringify(answer.value) : undefined;
      if (sourceCode === undefined) return ungradable(key, '作答形态无法作为代码执行。');
      const report = await run({ language: rule.language, sourceCode, limits: rule.limits,
        cases: rule.cases.map(({ caseId, input }) => Object.freeze({ caseId, input })),
        ...(rule.entrypoint === undefined ? {} : { entrypoint: rule.entrypoint }),
      });
      projection = projectCodeSandboxOutcome(criterion, report as CodeSandboxRunReport);
    }
  } catch {
    return ungradable(key, '代码沙箱执行未能产生可信报告，此项无法客观评分。');
  }
  const sandboxResult = { ...projection, ...(traceFrames === undefined ? {} : { traceFrames }) } as unknown as Json;
  if (projection.state === 'ungradable') return ungradable(key, '沙箱执行未返回任何用例结果，此项无法客观评分。');
  if (projection.state === 'partial')
    return { ...key, state: 'partial', evidence, sandboxResult, reason: '沙箱报告缺失部分用例结果，仅能部分评分。' };
  const passed = projection.passedCount, total = projection.totalCount;
  return { ...key, state: 'scored', earned: projection.earned, evidence, sandboxResult,
    feedback: `代码测试通过 ${passed}/${total} 个用例${projection.missingCaseIds.length ? '，另有缺失用例不计入' : ''}。` };
}

/** Bank-policy dispatch: sandbox criteria evaluate asynchronously, everything else stays synchronous. */
export function isSandboxBankCriterion(criterion: AssessmentCriterion): boolean {
  return isCodeTestSuiteCriterion(criterion);
}
