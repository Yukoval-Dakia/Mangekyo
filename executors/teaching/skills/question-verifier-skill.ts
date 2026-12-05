import { runDualBlindSolve, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import {
  mapAgentErrorToTeachingError, resolveBackgroundProvider,
  type BackgroundLlmProvider, type BackgroundLlmTransport,
} from '../authoring-shared.ts';
import { answersEquivalent, runIsolatedPythonCheck, type PythonCheckVerifier } from '../python-ast-check.ts';

export { answersEquivalent, numericAnswerValue, runIsolatedPythonCheck, type PythonCheckVerifier } from '../python-ast-check.ts';

export type AuthoredQuestionVerification = {
  readonly status: 'verified' | 'conflict' | 'unverified';
  readonly method: 'dual_solve_and_python' | 'dual_solve' | 'python_only' | 'none';
  readonly solverAnswers: readonly string[];
  readonly pythonChecked: boolean;
  readonly pythonPassed?: boolean;
  readonly notes?: string;
  readonly summary?: string;
};
export type QuestionVerificationDraft = {
  readonly title: string; readonly prompt: string; readonly answer: string;
  readonly pythonCheck?: string; readonly partAnswers?: readonly string[]; readonly partPythonChecks?: readonly string[];
};
export type QuestionVerificationOptions = {
  readonly verify?: boolean; readonly provider?: BackgroundLlmProvider | null;
  readonly requestId?: string; readonly timeoutMs?: number;
  readonly transport?: BackgroundLlmTransport; readonly signal?: AbortSignal; readonly pythonVerifier?: PythonCheckVerifier;
};

const SOLVER_MAX_TOKENS = 700;
const SOLVER_TIMEOUT_MS = 25_000;

function makeBlindSolver(slot: 1 | 2): StructuredSkillSpec<QuestionVerificationDraft, string> {
  const base = slot === 1
    ? '你是独立解题验证器。仅根据题干独立正向求解，不要编造或参考外部答案。仅输出严格 JSON 对象：{"answer": string}。'
    : '你是独立复核解题器。请换用另一独立解法或逆向校验重新求解此题。仅输出严格 JSON 对象：{"answer": string}。';
  const forms = '若最终答案有多个离散解，用 {a,b} 表示完整解集；若是数值区间，保留开闭端点并用 ∪ 连接；若要求定性误差原因，用 A→B→C 从原因到结果写出因果步骤。';
  return {
    id: `question-solve-${slot}`,
    mode: 'background_deep',
    maxTokens: SOLVER_MAX_TOKENS,
    autoRepairRounds: 0,
    buildPrompt: draft => [
      { role: 'system', content: draft.partAnswers
        ? `${base.replace('{"answer": string}', '{"answer": string[]}')}组合题必须在 answer 中输出各小题最终答案的字符串数组，顺序与题面一致。${forms}`
        : base + forms },
      { role: 'user', content: `请独立求解下列题目并仅输出 JSON 最终答案：\n${JSON.stringify({ title: draft.title, prompt: draft.prompt })}` },
    ],
    parse(parsed, _raw, draft) {
      if (draft.partAnswers) {
        const answers = parsed.answer;
        if (Array.isArray(answers) && answers.length === draft.partAnswers.length && answers.every(a => typeof a === 'string' && a.trim())) {
          return JSON.stringify(answers);
        }
        throw new Error('blind solver missing part answers');
      }
      const answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
      if (!answer) throw new Error('blind solver missing answer');
      return answer;
    },
  };
}

export const QuestionVerifierSolvers: readonly [StructuredSkillSpec<QuestionVerificationDraft, string>, StructuredSkillSpec<QuestionVerificationDraft, string>] = [
  makeBlindSolver(1), makeBlindSolver(2),
];

async function verifyPythonChecks(expressions: readonly string[], options: QuestionVerificationOptions) {
  if (!expressions.length) return undefined;
  const verify = options.pythonVerifier ?? runIsolatedPythonCheck;
  let incomplete: Awaited<ReturnType<PythonCheckVerifier>> | undefined;
  for (const expr of expressions) {
    if (options.signal?.aborted) return { ran: false };
    try {
      const result = await verify(expr, options.signal);
      if (result.ran && result.passed === false) return result;
      if (!result.ran || result.passed !== true) incomplete ??= { ran: false, detail: result.detail ?? '验算未返回布尔结果。' };
    } catch {
      incomplete ??= { ran: false, detail: 'Python 验算执行失败。' };
    }
  }
  return incomplete ?? { ran: true, passed: true };
}

/** Run answer-stripped blind dual-solving and optional isolated Python verification on a draft question. */
export async function verifyAuthoredQuestionDraft(
  draft: QuestionVerificationDraft,
  options: QuestionVerificationOptions = {},
): Promise<AuthoredQuestionVerification> {
  if (options.verify === false) return { status: 'unverified', method: 'none', solverAnswers: [], pythonChecked: false };
  if (options.signal?.aborted) throw new TeachingError('provider_timeout', '后台模型请求已取消。');

  const equivalent = draft.partAnswers
    ? (left: string, right: string) => (JSON.parse(left) as string[]).every((a, i) => answersEquivalent(a, JSON.parse(right)[i]))
    : answersEquivalent;
  const expressions = [draft.pythonCheck ?? '', ...(draft.partPythonChecks ?? [])].map(e => e.trim()).filter(Boolean);
  const timeoutMs = options.timeoutMs !== undefined ? Math.min(SOLVER_TIMEOUT_MS, options.timeoutMs) : SOLVER_TIMEOUT_MS;
  const { provider } = resolveBackgroundProvider(options.provider);

  const [dualSettled, pythonSettled] = await Promise.allSettled([
    runDualBlindSolve({ draft, solvers: QuestionVerifierSolvers, equivalent }, {
      provider, timeoutMs,
      ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }),
    verifyPythonChecks(expressions, options),
  ]);
  if (options.signal?.aborted) throw new TeachingError('provider_timeout', '后台模型请求已取消。');
  if (dualSettled.status === 'rejected') throw mapAgentErrorToTeachingError(dualSettled.reason);

  const { solverAnswers } = dualSettled.value;
  const ans1 = solverAnswers[0] ?? null, ans2 = solverAnswers[1] ?? null;
  const pythonResult = pythonSettled.status === 'fulfilled' ? pythonSettled.value : { ran: false, detail: 'Python 验算执行失败。' };
  const pythonRan = Boolean(pythonResult?.ran && typeof pythonResult.passed === 'boolean');
  const pythonPassed = pythonRan ? pythonResult?.passed : undefined;
  const pythonFailed = pythonRan && pythonPassed === false;

  const expected = draft.partAnswers ? JSON.stringify(draft.partAnswers) : draft.answer;
  const mismatch = solverAnswers.some(ans => !equivalent(ans, expected));
  const solversDisagree = ans1 !== null && ans2 !== null && !equivalent(ans1, ans2);
  const hasDual = ans1 !== null && ans2 !== null;

  if (mismatch || solversDisagree || pythonFailed) {
    const reasons: string[] = [];
    if (pythonFailed) reasons.push('Python 验算结果为假');
    if (mismatch) reasons.push('独立盲解结果与参考答案不一致');
    if (solversDisagree) reasons.push('两路独立盲解结果不一致');
    const method: AuthoredQuestionVerification['method'] = hasDual && pythonRan ? 'dual_solve_and_python' : hasDual ? 'dual_solve' : pythonRan ? 'python_only' : 'none';
    return { status: 'conflict', method, solverAnswers, pythonChecked: pythonRan, ...(pythonPassed !== undefined ? { pythonPassed } : {}), notes: reasons.join('；'), summary: '独立验算发现冲突' };
  }
  if (hasDual) {
    if (pythonRan && pythonPassed === true) return { status: 'verified', method: 'dual_solve_and_python', solverAnswers, pythonChecked: true, pythonPassed: true, summary: '已通过独立双解与 Python 验算' };
    return { status: 'verified', method: 'dual_solve', solverAnswers, pythonChecked: false, ...(pythonResult && !pythonResult.ran && pythonResult.detail ? { notes: `Python 验算未运行：${pythonResult.detail}` } : {}), summary: '已通过独立双解验算' };
  }
  if (pythonRan && pythonPassed === true) {
    if (solverAnswers.length === 0) return { status: 'unverified', method: 'python_only', solverAnswers, pythonChecked: true, pythonPassed: true, notes: '两路独立盲解均未返回答案，仅凭自产验算不予采信。' };
    return { status: 'verified', method: 'python_only', solverAnswers, pythonChecked: true, pythonPassed: true, summary: '已通过隔离 Python 验算' };
  }
  return { status: 'unverified', method: 'none', solverAnswers, pythonChecked: false, ...(pythonResult && !pythonResult.ran && pythonResult.detail ? { notes: `Python 验算未运行：${pythonResult.detail}` } : {}) };
}
