import { teachingSkillSections } from '../skill-content.ts';
import { runDualBlindSolve, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { mapAgentErrorToTeachingError, resolveBackgroundProvider, type BackgroundSkillOptions } from '../authoring-shared.ts';
import { answersEquivalent, runIsolatedPythonCheck, type PythonCheckVerifier } from '../python-ast-check.ts';

export { answersEquivalent, numericAnswerValue, runIsolatedPythonCheck, type PythonCheckVerifier } from '../python-ast-check.ts';

export type AuthoredQuestionVerification = {
  readonly status: 'verified' | 'conflict' | 'unverified';
  readonly method: 'dual_solve_and_python' | 'dual_solve' | 'python_only' | 'none';
  readonly solverAnswers: readonly string[]; readonly pythonChecked: boolean;
  readonly pythonPassed?: boolean; readonly notes?: string; readonly summary?: string;
};
export type QuestionVerificationDraft = {
  readonly title: string; readonly prompt: string; readonly answer: string;
  readonly pythonCheck?: string; readonly partAnswers?: readonly string[]; readonly partPythonChecks?: readonly string[];
};
export type QuestionVerificationOptions = Omit<BackgroundSkillOptions, 'maxTokens' | 'now'> & {
  readonly verify?: boolean; readonly pythonVerifier?: PythonCheckVerifier;
};

const SOLVER_TIMEOUT_MS = 45_000;
const verifierText = teachingSkillSections('question-verifier-skill');
const forms = verifierText('answer-forms');

function makeBlindSolver(slot: 1 | 2): StructuredSkillSpec<QuestionVerificationDraft, string> {
  const base = slot === 1
    ? verifierText('forward')
    : verifierText('independent');
  return {
    id: `question-solve-${slot}`, mode: 'background_deep', retryOnEmpty: 1, retryOnTruncated: true, autoRepairRounds: 0,
    buildPrompt: draft => [
      { role: 'system', content: draft.partAnswers ? `${base.replace('{"answer": string}', '{"answer": string[]}')}组合题必须在 answer 中输出各小题最终答案的字符串数组，顺序与题面一致。${forms}` : base + forms },
      { role: 'user', content: `请独立求解下列题目并仅输出 JSON 最终答案：\n${JSON.stringify({ title: draft.title, prompt: draft.prompt })}` },
    ],
    parse(parsed, _raw, draft) {
      if (draft.partAnswers) {
        if (Array.isArray(parsed.answer) && parsed.answer.length === draft.partAnswers.length && parsed.answer.every(a => typeof a === 'string' && a.trim())) {
          return JSON.stringify(parsed.answer);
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
    } catch { incomplete ??= { ran: false, detail: 'Python 验算执行失败。' }; }
  }
  return incomplete ?? { ran: true, passed: true };
}

export async function verifyAuthoredQuestionDraft(
  draft: QuestionVerificationDraft, options: QuestionVerificationOptions = {},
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
      provider, timeoutMs, ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
      ...(options.transport ? { transport: options.transport } : {}), ...(options.signal ? { signal: options.signal } : {}),
    }),
    verifyPythonChecks(expressions, options),
  ]);
  if (options.signal?.aborted) throw new TeachingError('provider_timeout', '后台模型请求已取消。');
  if (dualSettled.status === 'rejected') throw mapAgentErrorToTeachingError(dualSettled.reason);

  const { solverAnswers } = dualSettled.value;
  const ans1 = solverAnswers[0] ?? null, ans2 = solverAnswers[1] ?? null, hasDual = ans1 !== null && ans2 !== null;
  const pythonResult = pythonSettled.status === 'fulfilled' ? pythonSettled.value : { ran: false, detail: 'Python 验算执行失败。' };
  const pythonRan = Boolean(pythonResult?.ran && typeof pythonResult.passed === 'boolean');
  const pythonPassed = pythonRan ? pythonResult?.passed : undefined, pythonFailed = pythonRan && pythonPassed === false;
  const expected = draft.partAnswers ? JSON.stringify(draft.partAnswers) : draft.answer;
  const mismatch = solverAnswers.some(ans => !equivalent(ans, expected));
  const solversDisagree = hasDual && !equivalent(ans1, ans2);
  const pyNote = pythonResult && !pythonResult.ran && pythonResult.detail ? { notes: `Python 验算未运行：${pythonResult.detail}` } : {};

  if (mismatch || solversDisagree || pythonFailed) {
    const reasons = [pythonFailed && 'Python 验算没有通过', mismatch && '重新解题的结果与参考答案不一致', solversDisagree && '两次解题的结果不一致'].filter(Boolean);
    const method: AuthoredQuestionVerification['method'] = hasDual && pythonRan ? 'dual_solve_and_python' : hasDual ? 'dual_solve' : pythonRan ? 'python_only' : 'none';
    return {
      status: 'conflict', method, solverAnswers, pythonChecked: pythonRan,
      ...(pythonPassed !== undefined ? { pythonPassed } : {}), notes: reasons.join('；'), summary: '答案有出入，需要再核对',
    };
  }
  if (hasDual) {
    return pythonRan && pythonPassed === true
      ? { status: 'verified', method: 'dual_solve_and_python', solverAnswers, pythonChecked: true, pythonPassed: true,
          summary: '两次解答一致，已用 Python 验算' }
      : { status: 'verified', method: 'dual_solve', solverAnswers, pythonChecked: false, ...pyNote, summary: '两次解答一致' };
  }
  if (pythonRan && pythonPassed === true) {
    return solverAnswers.length === 0
      ? { status: 'unverified', method: 'python_only', solverAnswers, pythonChecked: true, pythonPassed: true,
          notes: '两次解题都没有得出答案，只靠程序验算还无法确认。' }
      : { status: 'verified', method: 'python_only', solverAnswers, pythonChecked: true, pythonPassed: true, summary: '已用 Python 验算' };
  }
  return { status: 'unverified', method: 'none', solverAnswers, pythonChecked: false, ...pyNote };
}
