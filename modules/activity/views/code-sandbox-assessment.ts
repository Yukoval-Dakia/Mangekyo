import { isRecord, type Json } from '@mangekyo/kernel';
import { isolatedCodeSandboxExecutorKind, parseCodeTestSuiteRule, projectCodeSandboxOutcome,
  pythonTemplateSlotIds, replacePythonTemplateSlots, type CodeSandboxRunReport, type CodeSandboxProjection,
} from '@mangekyo/module-content/views/code-sandbox-contract';
import { compact } from '@mangekyo/module-content/views/parse';
import type { AssessmentCriterion, AssessmentCriterionOutcome, AssessmentRelease, AssessmentSubmission } from './assessment-values.ts';
import { diagnosticRules, matchDiagnostic } from './assessment-diagnostics.ts';
import { resolveCriterionEvidence } from './question-assessment.ts';
import { isPositiveRevision } from './validation.ts';
type Item = AssessmentRelease['items'][number];
type Suite = ReturnType<typeof parseCodeTestSuiteRule>;
type SandboxInput = Pick<Suite, 'language' | 'limits' | 'entrypoint'> & {
  readonly sourceCode: string;
  readonly cases: readonly { readonly caseId: string; readonly input: string }[];
};
export type SandboxBatch = { input: SandboxInput; template?: 'public' | 'hidden' };
type SandboxKey = Pick<AssessmentCriterionOutcome, 'itemId' | 'criterionId'>;
export type SandboxPlan = {
  key: SandboxKey; criterion: AssessmentCriterion; evidence: AssessmentCriterion['inputs'];
  diagnostic: ReturnType<typeof matchDiagnostic>;
  rule: Suite; sourceCode: string; batches: readonly SandboxBatch[];
};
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
function bindTemplate(template: string, answer: unknown) {
  if (!isRecord(answer) || !isRecord(answer.slotAnswers) || template.includes('__mangekyo_slot_')) return null;
  if (Object.keys(answer).some(key => key !== 'slotAnswers')) return null;
  const ids = new Map(pythonTemplateSlotIds(template).map((key, index) => [key, `__mangekyo_slot_${index}`]));
  if (!ids.size || ids.size > 20 || Object.keys(answer.slotAnswers).length !== ids.size) return null;
  const expressions: Record<string, string> = {};
  for (const [key, id] of ids) {
    const value = Object.hasOwn(answer.slotAnswers, key) ? answer.slotAnswers[key] : undefined;
    if (typeof value !== 'string' || !value.trim() || value.length > 2_000 || !value.isWellFormed()) return null;
    expressions[id] = value.trim();
  }
  return { source: replacePythonTemplateSlots(template, key => ids.get(key)!), expressions };
}
type TraceFrame = { caseId: string; line: number; event: 'line' | 'return'; variables: Json };
function parseTraceFrames(stderr: string, caseId: string) {
  const markerAt = stderr.lastIndexOf(traceMarker); if (markerAt < 0) return { stderr, frames: [] };
  const diagnostics = stderr.slice(0, markerAt); try {
    const rows: unknown = JSON.parse(stderr.slice(markerAt + traceMarker.length)); if (!Array.isArray(rows) || rows.length > frameLimit) return { stderr: diagnostics, frames: [] };
    const frames: TraceFrame[] = [];
    for (const row of rows as unknown[]) {
      if (!isRecord(row) || !isPositiveRevision(row.line) || (row.event !== 'line' && row.event !== 'return') || !isRecord(row.variables)) return { stderr: diagnostics, frames: [] };
      frames.push({ caseId, line: row.line, event: row.event, variables: row.variables as Json });
    }
    return { stderr: diagnostics, frames };
  } catch (error) { if (error instanceof SyntaxError) return { stderr: diagnostics, frames: [] }; throw error; }
}
const runnerCase = ({ caseId, input }: Suite['cases'][number]) => Object.freeze({ caseId, input });
function templateBatches(rule: Suite, template: string, answer: unknown) {
  const bound = bindTemplate(template, answer);
  if (!bound) return null;
  const batches: SandboxBatch[] = [];
  for (const hidden of [false, true]) {
    const cases = rule.cases.filter(c => (c.hidden === true) === hidden).map(runnerCase);
    if (!cases.length) continue;
    const sourceCode = encodePyHarness(bound.source, bound.expressions, rule, !hidden);
    batches.push({ template: hidden ? 'hidden' : 'public', input: { language: rule.language, limits: rule.limits, sourceCode, cases } });
  }
  return batches;
}

type SandboxReport = { report: CodeSandboxRunReport; traceFrames?: TraceFrame[] };
export function readCodeSandboxBatch(batch: SandboxBatch, raw: unknown, prior?: SandboxReport): SandboxReport {
  if (!batch.template) return { report: raw as CodeSandboxRunReport };
  const { language, cases } = batch.input;
  if (!isRecord(raw) || raw.executorKind !== isolatedCodeSandboxExecutorKind || raw.language !== language || !Array.isArray(raw.results)
      || (raw.timedOut !== undefined && typeof raw.timedOut !== 'boolean')
      || (raw.compileError !== undefined && typeof raw.compileError !== 'string')) {
    throw new Error('代码模板沙箱报告不可信。');
  }
  const results = [...(prior?.report.results ?? [])];
  const traceFrames = [...(prior?.traceFrames ?? [])];
  const encoder = new TextEncoder();
  let remainingTraceBytes = 48 * 1024;
  const caseIds = new Set(cases.map(row => row.caseId));
  for (const row of (raw as CodeSandboxRunReport).results) {
    if (!caseIds.has(row.caseId)) throw new Error('代码模板沙箱返回了其他批次用例。');
    if (batch.template === 'hidden' || typeof row.stderr !== 'string') {
      results.push(row);
      continue;
    }
    const { frames, stderr } = parseTraceFrames(row.stderr, row.caseId);
    results.push({ ...row, stderr });
    for (const frame of frames) {
      remainingTraceBytes -= encoder.encode(JSON.stringify(frame)).byteLength;
      if (traceFrames.length >= 256 || remainingTraceBytes < 0) break;
      traceFrames.push(frame);
    }
  }
  const timedOut = !!prior?.report.timedOut || raw.timedOut === true;
  const compileError = raw.compileError === undefined ? prior?.report.compileError : '代码模板无法编译。';
  return { report: compact({ executorKind: isolatedCodeSandboxExecutorKind, language, results, timedOut, compileError }), traceFrames };
}
function diagnose(projection: CodeSandboxProjection, source: string) {
  const { compileError, timedOut, caseOutcomes: outcomes, language, passedCount, totalCount } = projection;
  const interrupted = compileError !== undefined || outcomes.some(c =>
    c.status === 'syntax_error' || /SyntaxError|IndentationError/.test(c.stderr ?? ''));
  const stalled = timedOut || outcomes.some(c => c.status === 'timeout' || /TimeoutError/.test(c.stderr ?? ''));
  const at = interrupted || stalled || language !== 'python' ? -1 : source.search(unfinishedMarker);
  const marker = at < 0 ? undefined : source.slice(0, at).split('\n').length;
  const abstainReason = interrupted ? '代码在语法/缩进处中断，无法完成完整追踪：保持 unknown，不判 0 分、不扣掌握度。'
    : stalled ? '执行超时，无法完成完整追踪：保持 unknown，不判 0 分、不扣掌握度。'
    : marker && !passedCount ? '检测到未写完的伪代码标记（TODO/pass/...），无法判定逻辑正误：保持 unknown，不判 0 分、不扣掌握度。' : undefined;
  const verdict = abstainReason ? 'unknown' : passedCount === totalCount ? 'passed' : 'failed';
  const line = diagnosticLine(compileError) ?? diagnosticLine(outcomes.find(c => c.status === 'syntax_error')?.stderr) ?? marker;
  return { verdict, abstainReason, line };
}
// 自由编写 Python 题在最小公开失败反例上补充受控 sys.settrace 采集（仅公开反例，隐藏用例零传入、零泄露）。
function counterexampleInput(rule: Suite, caseId: string, source: string): SandboxInput | undefined {
  const target = rule.cases.find(c => c.caseId === caseId && !c.hidden);
  if (!target || !source || rule.templateCode !== undefined || rule.language !== 'python') return;
  return { language: 'python', limits: rule.limits, sourceCode: encodePyHarness(source, null, rule, true), cases: [runnerCase(target)] };
}
function counterexampleFrames(caseId: string, traced: unknown) {
  if (!isRecord(traced) || traced.executorKind !== isolatedCodeSandboxExecutorKind || !Array.isArray(traced.results)) return;
  const row: unknown = traced.results.find(r => isRecord(r) && r.caseId === caseId);
  if (!isRecord(row) || typeof row.stderr !== 'string') return;
  const { frames } = parseTraceFrames(row.stderr, caseId);
  return frames.length ? frames : undefined;
}
export function untrustedSandboxReport(key: SandboxKey): AssessmentCriterionOutcome {
  return { ...key, state: 'ungradable', reason: '代码沙箱执行未能产生可信报告，此项无法客观评分。' };
}
export function publicSandboxCriterion(criterion: AssessmentCriterion) {
  const suite = parseCodeTestSuiteRule(criterion);
  return { ...criterion, parameters: { ...suite, cases: suite.cases.filter(c => !c.hidden) } };
}
export function planCodeSandboxCriterion(
  item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission, available: boolean,
): SandboxPlan | AssessmentCriterionOutcome {
  const resolved = resolveCriterionEvidence(item, criterion, submission);
  if (!resolved.ready) return resolved.outcome;
  const { key, answers: [answer], evidence } = resolved;
  if (!available) return { ...key, state: 'ungradable', reason: '未配置隔离代码沙箱执行器，此项无法客观评分。' };
  try {
    const rule = parseCodeTestSuiteRule(criterion);
    const diagnostic = matchDiagnostic(diagnosticRules(criterion), resolved.answers);
    const { templateCode, language, limits, cases, entrypoint } = rule;
    let sourceCode = templateCode;
    sourceCode ??= answer?.kind === 'text' ? answer.value : answer?.kind === 'structured' ? JSON.stringify(answer.value) : undefined;
    if (sourceCode === undefined) return { ...key, state: 'ungradable', reason: '作答形态无法作为代码执行。' };
    const batches = templateCode === undefined
      ? [{ input: compact({ language, sourceCode, limits, cases: cases.map(runnerCase), entrypoint }) }]
      : templateBatches(rule, sourceCode, answer?.kind === 'structured' ? answer.value : null);
    if (!batches) {
      return { ...key, state: 'scored', earned: 0, evidence, feedback: '请为冻结模板的各插槽提交表达式。', ...diagnostic };
    }
    return { key, criterion, evidence, rule, sourceCode, batches, diagnostic };
  } catch { return untrustedSandboxReport(key); }
}
export function diagnoseCodeSandbox(plan: SandboxPlan, { report, traceFrames }: SandboxReport) {
  const { key, criterion, evidence, rule, sourceCode } = plan;
  const projection = projectCodeSandboxOutcome(criterion, report);
  const { verdict, abstainReason, line } = diagnose(projection, sourceCode);
  const outcomes = new Map(projection.caseOutcomes.map(c => [c.caseId, c]));
  const frames = Map.groupBy(traceFrames ?? [], f => f.caseId);
  const minimalFailingCaseId = verdict === 'failed' ? selectMinimalFailingCounterexample(rule.cases.map(({ caseId, hidden, input }) => ({
    ...outcomes.get(caseId), caseId, hidden, input: hidden ? undefined : input, frameCount: frames.get(caseId)?.length,
  })))?.caseId : undefined;
  const traceInput = minimalFailingCaseId ? counterexampleInput(rule, minimalFailingCaseId, sourceCode) : undefined;
  const diagnostic = minimalFailingCaseId ? outcomes.get(minimalFailingCaseId)?.stderr : undefined;
  return { key, evidence, projection, verdict, abstainReason, diagnostic: plan.diagnostic, line: line ?? diagnosticLine(diagnostic),
    minimalFailingCaseId, traceFrames, traceInput };
}
export function scoreCodeSandbox(diagnosis: ReturnType<typeof diagnoseCodeSandbox>, trace?: unknown): AssessmentCriterionOutcome {
  const { key, evidence, projection, verdict, abstainReason, minimalFailingCaseId } = diagnosis;
  const traceFrames = minimalFailingCaseId && diagnosis.traceInput
    ? counterexampleFrames(minimalFailingCaseId, trace) : diagnosis.traceFrames;
  const breakpointLine = diagnosis.line ?? traceFrames?.at(-1)?.line;
  const sandboxResult = compact({ ...projection, verdict, abstainReason, breakpointLine, minimalFailingCaseId, traceFrames });
  if (abstainReason) return { ...key, state: 'partial', evidence, reason: abstainReason, sandboxResult };
  if (projection.state === 'ungradable') return { ...key, state: 'ungradable', reason: '沙箱执行未返回任何用例结果，此项无法客观评分。' };
  if (projection.state === 'partial') return { ...key, state: 'partial', evidence, sandboxResult, reason: '沙箱报告缺失部分用例结果，仅能部分评分。' };
  const missing = projection.missingCaseIds.length ? '，另有缺失用例不计入' : '';
  return { ...key, state: 'scored', earned: projection.earned, evidence, sandboxResult,
    feedback: `代码测试通过 ${projection.passedCount}/${projection.totalCount} 个用例${missing}。`,
    ...(projection.earned < projection.maximum ? diagnosis.diagnostic : {}) };
}
