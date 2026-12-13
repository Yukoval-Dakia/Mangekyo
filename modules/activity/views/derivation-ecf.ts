import { factId, type FactId } from '@mangekyo/kernel';
import { isPlainObject, isStorable } from './validation.ts';

/** 多步数理推导的首断点钉死 × 顺错续推免冤（ECF）。纯投影：不判分、不改事实。 */
export const derivationStepStatuses = ['valid', 'first_divergence', 'carried_forward_valid', 'unknown'] as const;
export type DerivationStepStatus = (typeof derivationStepStatuses)[number];

export type StepVerdict = {
  readonly stepIndex: number;
  readonly stepText: string;
  readonly status: DerivationStepStatus;
  readonly tentative?: boolean;
  readonly minimalQuestion?: string | undefined;
  readonly affectedByStep?: number | undefined;
};

/** ECF 只在提交含 ≥2 步显式推导且链中段出现分歧时生效。 */
export const derivationEcfMinSteps = 2;

/** 单一学习者的原始步骤文本（保留原声，不改写）。 */
export type DerivationStepInput = { readonly step: string; readonly valid?: boolean | undefined };

export const carriedForwardFootnote = (divergenceStep: number) =>
  `此步推演手法正确，仅受第 ${divergenceStep + 1} 步牵连（顺错续推，不重复扣过程分）`;

const MAX_STEP_TEXT = 2000;
const MAX_QUESTION = 120;

export function submittedSteps(answer: unknown): DerivationStepInput[] {
  if (typeof answer !== 'string') return [];
  const lines = answer.split(/\r\n?|\n/u).map(line => line.trim()).filter(Boolean);
  if (lines.some(line => line.length > MAX_STEP_TEXT || !isStorable(line))) return [];
  return lines.map(step => ({ step }));
}

/** 剧透护栏：出现这些片段即视为泄露完整解答/最终答案。 */
const SPOILER_PATTERN = /(?:答案|正解|最终结果|所以[=＝]|因此[=＝]|=[=＝]>?|完整解|参考解|正确答案|最终答|综上[，,]?\s*[=＝])/u;
const EQUATION_CHAIN_PATTERN = /(?:=>|⇒|=\s*=|∴)/u;

const cleanText = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim() || !isStorable(value)) throw new Error('推导步骤须为非空文字。');
  const trimmed = value.trim();
  if (trimmed.length > MAX_STEP_TEXT) throw new Error('推导步骤过长。');
  return trimmed;
};

export function derivationSteps(value: unknown): DerivationStepInput[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('推导步骤须为列表。');
  return value.map(entry => {
    if (!isPlainObject(entry)) throw new Error('推导步骤须为对象。');
    const valid = entry.valid;
    if (valid !== undefined && typeof valid !== 'boolean') throw new Error('步骤判定须为布尔值。');
    return { step: cleanText(entry.step), ...(valid === undefined ? {} : { valid }) };
  });
}

/**
 * 非剧透最小问题：只指向首断点这一步，不给出正确写法。
 * 护栏：拒绝含等式链/结论词/最终答案的提问（任何完整解泄露直接剔除）。
 */
export function nonSpoilerMinimalQuestion(question: unknown): string | undefined {
  if (question === undefined || question === null) return undefined;
  if (typeof question !== 'string') throw new Error('最小问题须为文字。');
  const trimmed = question.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_QUESTION || SPOILER_PATTERN.test(trimmed) || EQUATION_CHAIN_PATTERN.test(trimmed)) return undefined;
  return trimmed.endsWith('？') || trimmed.endsWith('?') ? trimmed : `${trimmed}？`;
}

/**
 * 把学习者原始步骤与每步判定归一为 stepVerdicts：
 * - 至多一个 first_divergence（取最早分歧 k）；
 * - k 之前的步骤为 valid（平静绿）；
 * - k 之后、手法本身成立（valid=true）的步骤为 carried_forward_valid，并标记 affectedByStep=k；
 * - 判定缺失（valid 未提供）的步骤为 unknown（诚实中性）。
 */
export function normalizeStepVerdicts(steps: readonly DerivationStepInput[]): StepVerdict[] {
  if (steps.length < derivationEcfMinSteps) return [];
  const divergence = steps.findIndex(step => step.valid === false);
  if (divergence < 0) return [];
  const k = divergence;
  return steps.map((step, index) => {
    if (index < k) return { stepIndex: index, stepText: step.step, status: 'valid' };
    if (index === k) return { stepIndex: k, stepText: step.step, status: 'first_divergence' };
    if (step.valid === true) return { stepIndex: index, stepText: step.step, status: 'carried_forward_valid', affectedByStep: k };
    return { stepIndex: index, stepText: step.step, status: 'unknown' };
  });
}

export type DerivationEcfView = {
  readonly parentSubmissionId?: FactId | undefined;
  readonly stepVerdicts: readonly StepVerdict[];
  readonly firstDivergenceStep?: number | undefined;
  readonly minimalQuestion?: string | undefined;
  readonly repairedStepIndex?: number | undefined;
  readonly assistedAfterFeedback: boolean;
};

/**
 * 构造推导 ECF 视图。首断点处至多挂一个非剧透最小问题；
 * 任何含完整解答的提问会被剔除（视为剧透，不展示）。
 */
export function buildDerivationEcfView(input: {
  readonly steps: unknown;
  readonly minimalQuestion?: unknown;
  readonly parentSubmissionId?: unknown;
  readonly repairedStepIndex?: unknown;
  readonly assistedAfterFeedback?: unknown;
}): DerivationEcfView {
  const stepVerdicts = normalizeStepVerdicts(derivationSteps(input.steps));
  const assisted = input.assistedAfterFeedback === true;
  if (!stepVerdicts.length) return { stepVerdicts, assistedAfterFeedback: assisted };
  const k = stepVerdicts.findIndex(v => v.status === 'first_divergence');
  const minimalQuestion = nonSpoilerMinimalQuestion(input.minimalQuestion);
  return {
    stepVerdicts: minimalQuestion === undefined
      ? stepVerdicts
      : stepVerdicts.map(v => (v.stepIndex === k ? { ...v, minimalQuestion } : v)),
    firstDivergenceStep: k,
    ...(minimalQuestion === undefined ? {} : { minimalQuestion }),
    ...(input.parentSubmissionId === undefined ? {} : { parentSubmissionId: factId(String(input.parentSubmissionId)) }),
    ...(typeof input.repairedStepIndex === 'number' && Number.isSafeInteger(input.repairedStepIndex) ? { repairedStepIndex: input.repairedStepIndex } : {}),
    assistedAfterFeedback: assisted,
  };
}

export const stepRepairEvidenceTrack = 'assisted_weak' as const;

export type StepRepairRevisionInput = {
  readonly parentSubmissionId: FactId;
  readonly repairedStepIndex: number;
  readonly revisionText: string;
  readonly evidenceTrack: typeof stepRepairEvidenceTrack;
  readonly assistedAfterFeedback: true;
  readonly independentStrongEvidence: false;
};

/**
 * 原位单步修补：只替换第 repairedStepIndex 步，保留其余原始步骤与学习者原声。
 * 该修补发生在反馈之后，证据轨道固定为 assisted_weak，永不抬高独立强掌握（PRD 承诺 #9）。
 */
export function buildStepRepairRevisionInput(params: {
  readonly parentSubmissionId: string | FactId;
  readonly repairedStepIndex: number;
  readonly originalSteps: readonly DerivationStepInput[];
  readonly revisedStepText: string;
}): StepRepairRevisionInput {
  const index = params.repairedStepIndex;
  if (!Number.isSafeInteger(index) || index < 0 || index >= params.originalSteps.length) throw new Error('修补步骤越界。');
  const revised = cleanText(params.revisedStepText);
  if (/[\r\n]/u.test(revised)) throw new Error('单步修补只能提交一行。');
  const steps = params.originalSteps.map((step, i) => (i === index ? revised : step.step));
  return {
    parentSubmissionId: factId(String(params.parentSubmissionId)),
    repairedStepIndex: index,
    revisionText: steps.join('\n'),
    evidenceTrack: stepRepairEvidenceTrack,
    assistedAfterFeedback: true,
    independentStrongEvidence: false,
  };
}

/**
 * 以冻结的参考步骤逐步比对，确定每一步是否成立：
 * 与参考步一致则 valid=true；首个不一致即 first_divergence（valid=false），其后步骤交由 normalizeStepVerdicts 顺错续推判定。
 * 参考缺失（无冻结过程标准）时不做猜测，全部留空判定 → normalizeStepVerdicts 归为 unknown（承诺 #4）。
 */
export function stepValidityAgainstReference(
  steps: readonly DerivationStepInput[], referenceSteps: readonly { readonly step: string }[],
  sameStep: (learnerStep: string, referenceStep: string) => boolean,
): DerivationStepInput[] {
  if (!referenceSteps.length || steps.length < derivationEcfMinSteps) return [...steps];
  let diverged = false;
  return steps.map((step, index) => {
    const expected = referenceSteps[index];
    if (diverged || expected === undefined) return { ...step, ...(step.valid === undefined ? {} : {}) };
    const ok = sameStep(step.step, expected.step);
    if (!ok) diverged = true;
    return { ...step, valid: ok };
  });
}

/**
 * 修补后重验：被修补步通过则整链解钉（其后顺错续推的步骤不再是「被牵连」，回归 unknown 待重判），
 * 未通过则仍钉死在该步，绝不顺带抬高其他步骤。
 */
export function revalidateRepairedChain(
  stepVerdicts: readonly StepVerdict[], repairedStepIndex: number, repairedValid: boolean,
): StepVerdict[] {
  return stepVerdicts.map(v => {
    if (v.stepIndex !== repairedStepIndex) {
      return repairedValid && v.status === 'carried_forward_valid' ? { stepIndex: v.stepIndex, stepText: v.stepText, status: 'unknown' } : v;
    }
    return repairedValid
      ? { stepIndex: v.stepIndex, stepText: v.stepText, status: 'valid' }
      : { ...v, status: 'first_divergence' };
  });
}
