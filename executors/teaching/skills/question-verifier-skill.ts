import { teachingSkillSections } from '../skill-content.ts';
import {
  runDualBlindSolve, runStructuredSkill, type StructuredRunOptions, type StructuredSkillSpec,
} from '@mangekyo/executor-agent-platform';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { resolveBackgroundProvider, type BackgroundSkillOptions } from '../authoring-shared.ts';
import { hasPythonCalculation, runIsolatedPythonCheck, type PythonCheckVerifier } from '../python-ast-check.ts';
import { assessmentQualityIssues, type QuestionQualityIssue } from './assessment-quality.ts';
import { rigorRules, type QuestionDiscipline } from './question-rigor.ts';
import { sanitizeMkxQuestion, type MkxQuestionFields } from './question-assessment-contract.ts';
import { answerParts, compareAnswers, numberedAnswers } from './question-answer-comparison.ts';

export { answersEquivalent, numericAnswerValue, runIsolatedPythonCheck, type PythonCheckVerifier } from '../python-ast-check.ts';

export type AuthoredQuestionVerification = {
  readonly status: 'verified' | 'conflict' | 'unverified';
  readonly method: 'dual_solve_and_python' | 'dual_solve' | 'python_only' | 'none';
  readonly solverAnswers: readonly string[]; readonly pythonChecked: boolean;
  readonly pythonPassed?: boolean; readonly notes?: string; readonly summary?: string;
};
export function canSaveAuthoredQuestion(verification: AuthoredQuestionVerification | undefined): boolean {
  return (verification?.status === 'verified' || verification?.status === 'unverified') && verification.pythonPassed !== false;
}

type Solution = {
  readonly answer: string;
  readonly rubric?: string | readonly string[];
  readonly explanation?: string;
};
export type QuestionVerificationDraft = Solution & MkxQuestionFields & {
  readonly title: string; readonly prompt: string;
  readonly topic?: string;
  readonly discipline_context?: QuestionDiscipline;
  readonly parts?: readonly (Solution & { readonly label: string; readonly prompt: string })[];
  readonly pythonCheck?: string; readonly partAnswers?: readonly string[]; readonly partPythonChecks?: readonly string[];
};
export type QuestionVerificationOptions = Omit<BackgroundSkillOptions, 'maxTokens' | 'now'> & {
  readonly verify?: boolean; readonly pythonVerifier?: PythonCheckVerifier;
};

const SOLVER_TIMEOUT_MS = 45_000;
const SEMANTIC_TIMEOUT_MS = 12_000;
const verifierText = teachingSkillSections('question-verifier-skill');
const forms = verifierText('answer-forms');

function makeBlindSolver(slot: 1 | 2): StructuredSkillSpec<QuestionVerificationDraft, string> {
  const base = slot === 1
    ? verifierText('forward')
    : verifierText('independent');
  return {
    id: `question-solve-${slot}`, mode: 'background_light', autoRepairRounds: 0,
    buildPrompt: ({ title, prompt, partAnswers, discipline_context, mkx }) => {
      const instruction = partAnswers
        ? base.replace('{"answer": string}', '{"answer": string[]}') +
          '组合题在 answer 中依题面顺序逐项输出最终答案，每项保留必要单位与条件。'
        : base;
      const problem = { title, prompt, ...(mkx && { mkx }), calculatorAllowed: discipline_context?.calculatorAllowed };
      return [
        { role: 'system', content: instruction + '\n' + forms },
        { role: 'user', content: `请独立求解以下题目。\n${JSON.stringify(problem)}` },
      ];
    },
    parse(parsed, _raw, { partAnswers }) {
      if (partAnswers && Array.isArray(parsed.answer) && parsed.answer.length === partAnswers.length &&
          parsed.answer.every(a => typeof a === 'string' && a.trim())) return JSON.stringify(parsed.answer);
      const answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
      if (!answer) throw new Error('blind solver missing answer');
      return answer;
    },
  };
}

export const QuestionVerifierSolvers: readonly [
  StructuredSkillSpec<QuestionVerificationDraft, string>, StructuredSkillSpec<QuestionVerificationDraft, string>,
] = [
  makeBlindSolver(1), makeBlindSolver(2),
];

async function verifyPythonChecks(expressions: readonly string[], options: QuestionVerificationOptions) {
  const checks = expressions.filter(hasPythonCalculation);
  if (!checks.length) return undefined;
  const verify = options.pythonVerifier ?? runIsolatedPythonCheck;
  let incomplete: Awaited<ReturnType<PythonCheckVerifier>> | undefined;
  for (const expr of checks) {
    if (options.signal?.aborted) return { ran: false };
    try {
      const result = await verify(expr, options.signal);
      if (result.ran && result.passed === false) return result;
      if (!result.ran || result.passed !== true) incomplete ??= { ran: false, detail: result.detail ?? '验算未返回布尔结果。' };
    } catch { incomplete ??= { ran: false, detail: '数值验算未完成。' }; }
  }
  return incomplete ?? { ran: true, passed: true };
}

type AnswerPair = { readonly part: number; readonly left: string; readonly right: string };
type SemanticReview = {
  readonly draft: QuestionVerificationDraft; readonly pairs: readonly AnswerPair[];
};
type SemanticVerdict = 'equivalent' | 'conflict' | 'unknown';

type ReviewResult = {
  readonly verdicts: readonly SemanticVerdict[];
  readonly issues: readonly QuestionQualityIssue[] | undefined;
};

const semanticJudge: StructuredSkillSpec<SemanticReview, ReviewResult> = {
  id: 'question-answer-equivalence',
  mode: 'background_light',
  maxTokens: 1_000,
  autoRepairRounds: 0,
  buildPrompt: ({ draft, pairs }) => [
    { role: 'system', content: [rigorRules, verifierText('semantic-review'),
      ...(draft.mkx ? [verifierText('mkx')] : [])].join('\n') },
    { role: 'user', content: JSON.stringify({
      title: draft.title, prompt: draft.prompt, topic: draft.topic, discipline_context: draft.discipline_context,
      ...(draft.mkx && { mkx: draft.mkx, response_schema: draft.response_schema, assessment_contract: draft.assessment_contract }),
      answer: draft.answer, rubric: draft.rubric, explanation: draft.explanation,
      parts: draft.parts?.map(({ label, prompt, answer, rubric, explanation }) => ({ label, prompt, answer, rubric, explanation })),
      comparisons: pairs.map((pair, index) => ({ ...pair, pair: index + 1 })),
    }) },
  ],
  parse({ comparisons, qualitySignals }, _raw, { pairs }) {
    const issues = assessmentQualityIssues(qualitySignals);
    if (!Array.isArray(comparisons)) return { verdicts: [], issues };
    const verdicts = pairs.map<SemanticVerdict>((_, index) => {
      const matches = comparisons.filter(comparison => comparison?.pair === index + 1);
      if (matches.length !== 1) return 'unknown';
      const { verdict, reason } = matches[0];
      if (verdict === 'conflict' && typeof reason === 'string' && reason.trim()) return 'conflict';
      return verdict === 'equivalent' ? 'equivalent' : 'unknown';
    });
    return { verdicts, issues };
  },
};

function verificationRun(options: QuestionVerificationOptions): StructuredRunOptions | undefined {
  try {
    const { provider } = resolveBackgroundProvider(options.provider);
    return {
      provider: { ...provider, reasoningEffort: 'low' },
      timeoutMs: Math.min(SOLVER_TIMEOUT_MS, options.timeoutMs ?? SOLVER_TIMEOUT_MS),
      maxRetries: 0,
      ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };
  } catch {
    return undefined;
  }
}

function unpackAnswer(answer: string, count: number): readonly (string | undefined)[] {
  // The blind parser encodes arrays of the expected length to keep the solver receipt compatible.
  if (answer.startsWith('["')) {
    try {
      const array: unknown = JSON.parse(answer);
      if (Array.isArray(array) && array.length === count && array.every(a => typeof a === 'string' && a.trim())) return array;
    } catch { /* Numbered text remains eligible for comparison. */ }
  }
  if (count === 1) return [answer];
  const parts = numberedAnswers(answer);
  return Array.from({ length: count }, (_, i) => parts.get(i + 1));
}

function compareSolves(expected: readonly string[], solverAnswers: readonly string[]) {
  const solves = solverAnswers.map(answer => unpackAnswer(answer, expected.length));
  const unknown: AnswerPair[] = [];
  const conflicts = new Set<number>();
  let incomplete = false;
  for (const [index, reference] of expected.entries()) {
    const answers = [reference, ...solves.map(solve => solve[index])];
    for (const [i, left] of answers.entries()) {
      if (!left) {
        incomplete = true;
        continue;
      }
      for (const right of answers.slice(i + 1)) {
        if (!right) continue;
        const verdict = compareAnswers(left, right);
        const part = index + 1;
        if (verdict === 'conflict') conflicts.add(part);
        if (verdict === 'unknown') unknown.push({ part, left, right });
      }
    }
  }
  return { unknown, conflicts, incomplete };
}

async function reviewQuestion(draft: QuestionVerificationDraft, pairs: readonly AnswerPair[], run?: StructuredRunOptions) {
  if (!run) return;
  try {
    const { output, truncated } = await runStructuredSkill(semanticJudge, { draft, pairs }, {
      ...run, timeoutMs: Math.min(SEMANTIC_TIMEOUT_MS, run.timeoutMs ?? SEMANTIC_TIMEOUT_MS),
    });
    return truncated ? undefined : output;
  } catch {
    return;
  }
}

export async function verifyAuthoredQuestionDraft(
  draft: QuestionVerificationDraft, options: QuestionVerificationOptions = {},
): Promise<AuthoredQuestionVerification> {
  if (draft.mkx !== undefined && !sanitizeMkxQuestion(draft)) {
    return { status: 'conflict', method: 'none', solverAnswers: [], pythonChecked: false, summary: '交互题面或判定契约无效。' };
  }
  if (options.verify === false) {
    return { status: 'unverified', method: 'none', solverAnswers: [], pythonChecked: false, summary: '尚未核对' };
  }
  if (options.signal?.aborted) throw new TeachingError('provider_timeout', '后台模型请求已取消。');
  const parts = draft.partAnswers ?? answerParts(draft.answer);
  const solverDraft = parts ? { ...draft, partAnswers: parts } : draft;
  const expressions = [draft.pythonCheck ?? '', ...(draft.partPythonChecks ?? [])].map(e => e.trim()).filter(Boolean);
  const run = verificationRun(options);
  const [dual, python] = await Promise.all([
    run && runDualBlindSolve({
      draft: solverDraft, solvers: QuestionVerifierSolvers, allowUnavailableSolver: true,
      equivalent: (left, right) => compareAnswers(left, right) === 'equivalent',
    }, run),
    verifyPythonChecks(expressions, options),
  ]);
  if (options.signal?.aborted) throw new TeachingError('provider_timeout', '后台模型请求已取消。');
  const solverAnswers = dual?.solverAnswers ?? [];
  const hasDual = solverAnswers.length === 2;
  const pythonPassed = python?.ran ? python.passed : undefined;
  const pythonChecked = typeof pythonPassed === 'boolean';
  const method = hasDual ? (pythonChecked ? 'dual_solve_and_python' : 'dual_solve') : pythonChecked ? 'python_only' : 'none';
  const evidence = { method, solverAnswers, pythonChecked, ...(pythonChecked ? { pythonPassed } : {}) } as const;
  const { unknown, conflicts, incomplete } = compareSolves(parts ?? [draft.answer], solverAnswers);
  // Answer-only comparisons keep the two-solve fast path. Authored drafts also need an independent premise audit.
  const audit = draft.rubric !== undefined || draft.explanation !== undefined ||
    !!draft.mkx || !!draft.parts || !!draft.discipline_context || !!draft.topic;
  const review = !conflicts.size && pythonPassed !== false && (audit || unknown.length)
    ? await reviewQuestion(draft, unknown, run) : undefined;
  const reviewed = review?.verdicts ?? [];
  if (options.signal?.aborted) throw new TeachingError('provider_timeout', '后台模型请求已取消。');
  for (const [index, verdict] of reviewed.entries()) {
    if (verdict === 'conflict') conflicts.add(unknown[index]!.part);
  }
  if (conflicts.size || pythonPassed === false || review?.issues?.length) {
    const reasons = [
      pythonPassed === false && '数值验算未通过',
      review?.issues?.length && '题干缺少必要条件或与评分要求冲突',
      conflicts.size && (parts ? `第 ${[...conflicts].join('、')} 问存在答案冲突` : '答案核对存在冲突'),
    ].filter(Boolean);
    return { ...evidence, status: 'conflict', summary: reasons.join('；'), notes: reasons.join('；') };
  }
  const pythonNote = pythonPassed ? '数值验算已通过' : python ? '数值验算未完成' : '';
  const auditMissing = audit && review?.issues === undefined;
  if (!auditMissing && hasDual && !unknown.length && !incomplete && (!python || pythonPassed === true)) {
    const summary = pythonPassed ? '答案已核对，数值验算已通过' : '答案已核对';
    return { ...evidence, status: 'verified', summary };
  }
  const reasons = [
    auditMissing && '题干与评分要求仍需复核',
    !hasDual && `已完成 ${solverAnswers.length}/2 次答案核对`,
    incomplete && '部分小题缺少可比对的答案',
    unknown.length && (reviewed.length === unknown.length && reviewed.every(v => v === 'equivalent')
      ? '语义复核未发现实质矛盾' : '答案的表述或条件仍需复核'),
    pythonNote,
  ].filter(Boolean);
  return { ...evidence, status: 'unverified', summary: `${reasons.join('；')}。待人工核验。` };
}
