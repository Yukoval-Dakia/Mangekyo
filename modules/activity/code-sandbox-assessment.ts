import { isRecord, type Json } from '@mangekyo/kernel';
import { isolatedCodeSandboxExecutorKind, parseCodeTestSuiteRule, projectCodeSandboxOutcome, replacePythonTemplateSlots,
  type CodeLanguage, type CodeSandboxRunReport } from '@mangekyo/module-content/views/code-sandbox-contract';
import type { AssessmentCriterion, AssessmentCriterionOutcome, AssessmentRelease, AssessmentSubmission } from './views/assessment-values.ts';
import { isCodeTestSuiteCriterion, resolveCriterionEvidence } from './question-assessment.ts';
import { isPositiveRevision } from './validation.ts';
export type CodeSandboxRunnerInput = {
  readonly language: CodeLanguage; readonly sourceCode: string; readonly entrypoint?: string; readonly mode?: 'process' | 'container';
  readonly limits: { readonly timeoutMs: number; readonly memoryMb: number; readonly maxOutputBytes: number };
  readonly cases: readonly { readonly caseId: string; readonly input: string }[];
  readonly containerImage?: string; readonly totalTimeoutMs?: number; readonly signal?: AbortSignal;
};
export type CodeSandboxRunner = (input: CodeSandboxRunnerInput) => Promise<unknown>;
type Item = AssessmentRelease['items'][number]; type Suite = ReturnType<typeof parseCodeTestSuiteRule>;
export type FailingCounterexampleCase = {
  readonly caseId: string; readonly input?: string | undefined; readonly inputBytes?: number | undefined;
  readonly frameCount?: number | undefined; readonly hidden?: boolean | undefined; readonly passed?: boolean | undefined; readonly status?: string | undefined;
};
export type MinimalFailingCounterexample = { readonly caseId: string; readonly inputBytes: number; readonly frameCount: number };
// 纯确定性最小失败反例：输入字节最短 → 轨迹帧数最少 → 用例原顺序；隐藏用例与语法中断/超时/缺失一律不作逻辑反例。
export function selectMinimalFailingCounterexample(cases: readonly FailingCounterexampleCase[]): MinimalFailingCounterexample | null {
  const encoder = new TextEncoder(); let best: MinimalFailingCounterexample | null = null;
  for (const row of cases) {
    const failed = row.passed === undefined ? row.status !== 'passed' : !row.passed;
    if (row.hidden === true || !failed || row.status === 'missing' || row.status === 'timeout' || row.status === 'syntax_error') continue;
    const inputBytes = row.inputBytes ?? (typeof row.input === 'string' ? encoder.encode(row.input).byteLength : Number.MAX_SAFE_INTEGER);
    const frameCount = row.frameCount ?? 0;
    if (best && (inputBytes > best.inputBytes || (inputBytes === best.inputBytes && frameCount >= best.frameCount))) continue;
    best = { caseId: row.caseId, inputBytes, frameCount };
  }
  return best;
}
const unfinishedMarker = /^[ \t]*(?:#[^\n]*\bTODO\b|pass|\.\.\.)[ \t]*(?:#[^\n]*)?$/m;
function firstMarkerLine(source: string | undefined): number | undefined {
  if (!source) return undefined; const at = source.search(unfinishedMarker);
  return at < 0 ? undefined : source.slice(0, at).split('\n').length;
}
function diagnosticLine(text: string | undefined): number | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && isPositiveRevision(parsed.lineno)) return parsed.lineno;
  } catch { /* 纯文本诊断继续用正则提取行号 */ }
  let found: number | undefined; for (const match of text.matchAll(/line (\d+)/g)) found = Number(match[1]);
  return found;
}
const traceMarker = '\nMANGEKYO_TRACE_FRAMES_V1='; const frameLimit = 64;
const pythonHarness = String.raw`
import ast, contextlib, io, json, math, sys; source, answers, entrypoint, trace, byte_limit, frame_limit, marker = json.loads(PAYLOAD)
safe_calls = {'abs', 'all', 'any', 'bool', 'enumerate', 'float', 'int', 'len', 'list', 'max', 'min', 'range', 'round', 'set', 'sorted', 'str', 'sum', 'tuple', 'zip'}
allowed = (ast.Constant, ast.Name, ast.Load, ast.BinOp, ast.UnaryOp, ast.BoolOp, ast.Compare, ast.IfExp, ast.List, ast.Tuple, ast.Dict, ast.Set, ast.Subscript, ast.Slice, ast.Call, ast.keyword, ast.operator, ast.unaryop, ast.boolop, ast.cmpop)
def expression(text):
    tree = ast.parse(text, mode='eval').body; nodes = list(ast.walk(tree))
    if len(nodes) > 128: raise ValueError('Slot expression is too complex')
    for node in nodes:
        if not isinstance(node, allowed): raise ValueError('Slot must be a restricted expression')
        if isinstance(node, ast.Name) and node.id.startswith('_'): raise ValueError('Private slot name')
        if isinstance(node, ast.Call) and (not isinstance(node.func, ast.Name) or node.func.id not in safe_calls): raise ValueError('Unsupported function in slot expression')
        if isinstance(node, ast.keyword) and (node.arg is None or node.arg.startswith('_')): raise ValueError('Unsupported keyword in slot expression')
    return tree
if answers is not None:
    seen = set()
    class FillSlots(ast.NodeTransformer):
        def visit_Name(self, node):
            if node.id not in answers: return node
            if not isinstance(node.ctx, ast.Load): raise ValueError('Slot must be in an expression position')
            seen.add(node.id); replacement = expression(answers[node.id])
            for child in ast.walk(replacement):
                if hasattr(child, 'lineno'): ast.copy_location(child, node)
            return replacement
    target_file = '<template>'; code = FillSlots().visit(ast.parse(source, target_file, 'exec'))
    if seen != answers.keys(): raise ValueError('Every template slot must occur as an expression')
else:
    target_file = '<student>'; code = source
frames = []
def trace_value(value, depth=0):
    t = type(value)
    if value is None or t is bool: return value
    if t is int: return value if abs(value) <= 9007199254740991 else '<large integer>'
    if t is float: return value if math.isfinite(value) else '<non-finite>'
    if t is str: return value[:80].replace('\x00', '\ufffd').encode('utf-8', 'replace').decode('utf-8')
    if t in (tuple, list) and depth < 2: return [trace_value(item, depth + 1) for item in value[:8]]
    return '<unsupported>'
def snapshot(frame, event, arg):
    if frame.f_code.co_filename != target_file: return None
    if event in ('line', 'return') and len(frames) < frame_limit:
        keys = sorted(k for k, v in frame.f_locals.items() if not k.startswith('_') and type(v) in (type(None), bool, int, float, str, tuple, list))
        frames.append({'line': frame.f_lineno, 'event': event, 'variables': {k: trace_value(frame.f_locals[k]) for k in keys[:12]}})
    return snapshot if len(frames) < frame_limit else None
namespace = {'__name__': '<student>' if entrypoint else '__main__'}
def run_body():
    exec(compile(code, target_file, 'exec'), namespace)
    if entrypoint:
        result = namespace[entrypoint](sys.stdin.read())
        if result is not None: print(result if isinstance(result, str) else json.dumps(result), end='')
if not trace:
    run_body()
else:
    class BoundedOutput(io.StringIO):
        bytes = 0
        def write(self, text):
            self.bytes += len(text.encode('utf-8', errors='replace'))
            if self.bytes > byte_limit: raise ValueError('Output limit exceeded')
            return super().write(text)
    out, err = BoundedOutput(), BoundedOutput()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            sys.settrace(snapshot)
            try: run_body()
            finally: sys.settrace(None)
    finally:
        sys.stdout.write(out.getvalue()); sys.stderr.write(err.getvalue())
        remaining = byte_limit - out.bytes - err.bytes - len(marker); encoded = []
        for frame in frames:
            row = json.dumps(frame, separators=(',', ':'), ensure_ascii=True); remaining -= len(row) + 1
            if remaining < 2: break
            encoded.append(row)
        if encoded: sys.stderr.write(marker + '[' + ','.join(encoded) + ']')
`.trim();
const encodePyHarness = (source: string, answers: Record<string, string> | null, rule: Suite, trace: boolean): string => {
  const payload = JSON.stringify(JSON.stringify([source, answers, rule.entrypoint ?? null, trace, rule.limits.maxOutputBytes, frameLimit, traceMarker]))
    .replace(/[\u2028\u2029]/gu, ch => (ch === '\u2028' ? '\\u2028' : '\\u2029'));
  return pythonHarness.replace('PAYLOAD', () => payload);
};
function buildTemplateSource(template: string, answer: unknown, rule: Suite, trace: boolean): string | null {
  if (!isRecord(answer) || !isRecord(answer.slotAnswers) || Object.keys(answer).some(key => key !== 'slotAnswers') || template.includes('__mangekyo_slot_')) return null;
  const slots = answer.slotAnswers; const expressions: Record<string, string> = {};
  const names = new Map<string, string>(); const substituted = replacePythonTemplateSlots(template, key => {
    let id = names.get(key);
    if (id === undefined) {
      id = `__mangekyo_slot_${names.size}`; names.set(key, id);
      const value = Object.hasOwn(slots, key) ? slots[key] : undefined;
      if (typeof value === 'string' && value.trim() && value.length <= 2_000 && value.isWellFormed()) expressions[id] = value.trim();
    }
    return id;
  });
  if (!names.size || names.size > 20 || Object.keys(expressions).length !== names.size || Object.keys(slots).length !== names.size) return null;
  return encodePyHarness(substituted, expressions, rule, trace);
}
function parseTraceFrames(stderr: string, caseId: string) {
  const markerAt = stderr.lastIndexOf(traceMarker); if (markerAt < 0) return { stderr, frames: [] };
  const diagnostics = stderr.slice(0, markerAt); try {
    const rows: unknown = JSON.parse(stderr.slice(markerAt + traceMarker.length)); if (!Array.isArray(rows) || rows.length > frameLimit) return { stderr: diagnostics, frames: [] };
    const frames: Json[] = []; for (const row of rows as unknown[]) {
      if (!isRecord(row) || !isPositiveRevision(row.line) || (row.event !== 'line' && row.event !== 'return') || !isRecord(row.variables)) return { stderr: diagnostics, frames: [] };
      frames.push({ caseId, line: row.line, event: row.event, variables: row.variables as Json });
    }
    return { stderr: diagnostics, frames };
  } catch (error) { if (error instanceof SyntaxError) return { stderr: diagnostics, frames: [] }; throw error; }
}
async function evaluateTemplate(rule: Suite, template: string, answer: unknown, run: CodeSandboxRunner) {
  const batches = [false, true].flatMap(hidden => {
    const cases = rule.cases.filter(c => (c.hidden === true) === hidden).map(({ caseId, input }) => Object.freeze({ caseId, input }));
    return cases.length ? [{ cases, hidden, sourceCode: buildTemplateSource(template, answer, rule, !hidden) }] : [];
  });
  if (batches.some(b => b.sourceCode === null)) return null;
  const results: CodeSandboxRunReport['results'][number][] = []; const traceFrames: Json[] = [];
  const encoder = new TextEncoder(); let remainingTraceBytes = 48 * 1024;
  let compileError: string | undefined; let timedOut = false;
  for (const { cases, hidden, sourceCode } of batches) {
    if (sourceCode === null) return null;
    const raw = await run({ language: rule.language, limits: rule.limits, sourceCode, cases });
    if (!isRecord(raw) || raw.executorKind !== isolatedCodeSandboxExecutorKind || raw.language !== rule.language || !Array.isArray(raw.results) ||
        (raw.timedOut !== undefined && typeof raw.timedOut !== 'boolean') || (raw.compileError !== undefined && typeof raw.compileError !== 'string')) {
      throw new Error('代码模板沙箱报告不可信。');
    }
    const report = raw as CodeSandboxRunReport; timedOut ||= report.timedOut === true;
    if (report.compileError !== undefined) compileError = '代码模板无法编译。'; const caseIds = new Set(cases.map(row => row.caseId));
    for (const row of report.results) {
      if (!caseIds.has(row.caseId)) throw new Error('代码模板沙箱返回了其他批次用例。');
      if (hidden || typeof row.stderr !== 'string') { results.push(row); continue; }
      const { frames, stderr } = parseTraceFrames(row.stderr, row.caseId); results.push({ ...row, stderr });
      for (const frame of frames) {
        remainingTraceBytes -= encoder.encode(JSON.stringify(frame)).byteLength;
        if (traceFrames.length >= 256 || remainingTraceBytes < 0) break;
        traceFrames.push(frame);
      }
    }
  }
  return { report: { executorKind: isolatedCodeSandboxExecutorKind, language: rule.language, results, timedOut, ...(compileError ? { compileError } : {}) }, traceFrames };
}
const ungradable = (key: { itemId: string; criterionId: string }, reason: string): AssessmentCriterionOutcome => ({ ...key, state: 'ungradable', reason });
export async function evaluateCodeSandboxCriterion(
  item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission, run?: CodeSandboxRunner,
): Promise<AssessmentCriterionOutcome> {
  const resolved = resolveCriterionEvidence(item, criterion, submission); if (!resolved.ready) return resolved.outcome;
  const { key, answers, evidence } = resolved;
  if (!run) return ungradable(key, '未配置隔离代码沙箱执行器，此项无法客观评分。'); const rule = parseCodeTestSuiteRule(criterion);
  const answer = answers[0]!; let projection: ReturnType<typeof projectCodeSandboxOutcome>;
  let traceFrames: Json[] | undefined; let sourceText: string | undefined;
  try {
    if (rule.templateCode !== undefined) {
      sourceText = rule.templateCode;
      const template = await evaluateTemplate(rule, rule.templateCode, answer.kind === 'structured' ? answer.value : null, run);
      if (!template) return { ...key, state: 'scored', earned: 0, evidence, feedback: '请为冻结模板的各插槽提交表达式。' };
      projection = projectCodeSandboxOutcome(criterion, template.report); traceFrames = template.traceFrames;
    } else {
      sourceText = answer.kind === 'text' ? answer.value : answer.kind === 'structured' ? JSON.stringify(answer.value) : undefined;
      if (sourceText === undefined) return ungradable(key, '作答形态无法作为代码执行。');
      const report = await run({ language: rule.language, sourceCode: sourceText, limits: rule.limits,
        cases: rule.cases.map(({ caseId, input }) => Object.freeze({ caseId, input })), ...(rule.entrypoint === undefined ? {} : { entrypoint: rule.entrypoint }) });
      projection = projectCodeSandboxOutcome(criterion, report as CodeSandboxRunReport);
    }
  } catch { return ungradable(key, '代码沙箱执行未能产生可信报告，此项无法客观评分。'); }
  const outcomes = projection.caseOutcomes;
  const interrupted = projection.compileError !== undefined || outcomes.some(c => c.status === 'syntax_error' || /SyntaxError|IndentationError/.test(c.stderr ?? ''));
  const stalled = projection.timedOut === true || outcomes.some(c => c.status === 'timeout' || /TimeoutError/.test(c.stderr ?? ''));
  const unfinishedAt = interrupted || stalled || rule.language !== 'python' ? undefined : firstMarkerLine(sourceText);
  const unfinished = unfinishedAt !== undefined && projection.passedCount === 0;
  const verdict = interrupted || stalled || unfinished ? 'unknown' : projection.passedCount === projection.totalCount ? 'passed' : 'failed';
  const abstainReason = interrupted ? '代码在语法/缩进处中断，无法完成完整追踪：保持 unknown，不判 0 分、不扣掌握度。'
    : stalled ? '执行超时，无法完成完整追踪：保持 unknown，不判 0 分、不扣掌握度。'
    : unfinished ? '检测到未写完的伪代码标记（TODO/pass/...），无法判定逻辑正误：保持 unknown，不判 0 分、不扣掌握度。' : undefined;
  let frames = traceFrames ?? [];
  const minimal = verdict === 'unknown' ? null : selectMinimalFailingCounterexample(rule.cases.map(testCase => {
    const outcome = outcomes.find(c => c.caseId === testCase.caseId);
    return { caseId: testCase.caseId, hidden: testCase.hidden, passed: outcome?.passed, status: outcome?.status,
      input: testCase.hidden === true ? undefined : testCase.input, frameCount: frames.filter(f => isRecord(f) && f.caseId === testCase.caseId).length };
  }));
  // 自由编写 Python 题在最小公开失败反例上补充受控 sys.settrace 采集（仅公开反例，隐藏用例零传入、零泄露）。
  const targetCase = rule.templateCode === undefined && rule.language === 'python' && verdict === 'failed' && minimal && sourceText
    ? rule.cases.find(c => c.caseId === minimal.caseId && c.hidden !== true) : undefined;
  if (targetCase && sourceText) {
    const traced = await run({
      language: 'python', limits: rule.limits, sourceCode: encodePyHarness(sourceText, null, rule, true),
      cases: [Object.freeze({ caseId: targetCase.caseId, input: targetCase.input })],
    }).catch(() => null);
    const rows = isRecord(traced) && traced.executorKind === isolatedCodeSandboxExecutorKind && Array.isArray(traced.results) ? traced.results : [];
    const row = rows.find(r => isRecord(r) && r.caseId === targetCase.caseId);
    const parsed = isRecord(row) && typeof row.stderr === 'string' ? parseTraceFrames(row.stderr, targetCase.caseId).frames : [];
    if (parsed.length > 0) { frames = parsed; traceFrames = parsed; }
  }
  const lastFrame = frames.at(-1);
  const breakpointLine = diagnosticLine(projection.compileError) ?? diagnosticLine(outcomes.find(c => c.status === 'syntax_error')?.stderr)
    ?? unfinishedAt ?? diagnosticLine(outcomes.find(c => c.caseId === minimal?.caseId)?.stderr)
    ?? (isRecord(lastFrame) && isPositiveRevision(lastFrame.line) ? lastFrame.line : undefined);
  const sandboxResult = { ...projection, verdict, ...(abstainReason === undefined ? {} : { abstainReason }),
    ...(breakpointLine === undefined ? {} : { breakpointLine }), ...(minimal === null ? {} : { minimalFailingCaseId: minimal.caseId }),
    ...(traceFrames === undefined ? {} : { traceFrames }) } as unknown as Json;
  if (verdict === 'unknown') return { ...key, state: 'partial', evidence, reason: abstainReason!, sandboxResult };
  if (projection.state === 'ungradable') return ungradable(key, '沙箱执行未返回任何用例结果，此项无法客观评分。');
  if (projection.state === 'partial') return { ...key, state: 'partial', evidence, sandboxResult, reason: '沙箱报告缺失部分用例结果，仅能部分评分。' };
  return { ...key, state: 'scored', earned: projection.earned, evidence, sandboxResult,
    feedback: `代码测试通过 ${projection.passedCount}/${projection.totalCount} 个用例${projection.missingCaseIds.length ? '，另有缺失用例不计入' : ''}。` };
}
export const isSandboxBankCriterion = (criterion: AssessmentCriterion): boolean => isCodeTestSuiteCriterion(criterion);
