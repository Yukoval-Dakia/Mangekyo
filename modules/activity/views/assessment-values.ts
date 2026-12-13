import type { Json } from '@mangekyo/kernel';
import type { WorkbookCheck } from './workbook-grading-rules.ts';
import {
  isNumericEquivalenceEvaluator, nonEmptyText as text, parseAssessmentJson, pointer, revisionRef, strictRecord as record, token,
  type AssessmentAnswerValue, type AssessmentCriterion, type AssessmentInputAddress, type AssessmentRelease, type AssessmentRevisionRef,
} from '@mangekyo/module-content/views/assessment';
import { fitsAssessmentAnswerBudget } from '@mangekyo/module-content/views/assessment-budget';
import { symbolicEquivalenceEvaluator } from '@mangekyo/module-content/views/symbolic-equivalence';
import { choice, numericAnswerRational } from '@mangekyo/module-content/views/parse';
import { isPlainObject as plainObject, parseFinite, parseUniqueList, sameRevisionRef, scoreReleaseItem } from './validation.ts';

export {
  buildDerivationEcfView, buildStepRepairRevisionInput, type DerivationStepInput, type StepVerdict,
} from './derivation-ecf.ts';

export {
  assessmentPublicationInput, assessmentRelease,
  type AssessmentAnswerValue, type AssessmentCriterion, type AssessmentEvaluatorRef,
  type AssessmentInputAddress, type AssessmentRelease, type AssessmentRevisionRef,
} from '@mangekyo/module-content/views/assessment';

type AnswerKind = AssessmentAnswerValue['kind'];
type AssessmentItem = AssessmentRelease['items'][number];

export const assessmentErrorStages = ['reading', 'modeling', 'strategy', 'execution', 'expression'] as const;
export type AssessmentErrorStage = (typeof assessmentErrorStages)[number];
export const isAssessmentErrorStage = (value: unknown): value is AssessmentErrorStage =>
  typeof value === 'string' && (assessmentErrorStages as readonly string[]).includes(value);

export function formalItemErrorStage(
  outcomes: readonly { readonly itemId: string; readonly errorStage?: AssessmentErrorStage | undefined }[] | undefined,
  itemId: string,
): AssessmentErrorStage | undefined {
  if (!outcomes) return undefined;
  const stages = [...new Set(outcomes.flatMap(e => (e.itemId === itemId && e.errorStage !== undefined ? [e.errorStage] : [])))];
  return stages.length === 1 ? stages[0] : undefined;
}

export type AssessmentSubmission = {
  readonly releaseRef: AssessmentRevisionRef;
  readonly submissionRef: AssessmentRevisionRef;
  readonly overBudgetItems?: readonly string[];
  readonly answers: readonly (AssessmentInputAddress & {
    readonly itemId: string; readonly schemaVersion: string; readonly value: AssessmentAnswerValue;
  })[];
};

const unresolvedStates = ['unsubmitted', 'pending', 'insufficient-evidence', 'blocked', 'failed', 'ungradable'] as const;
const outcomeStates = ['scored', 'qualitative', 'partial', ...unresolvedStates] as const;
const outcomeKeys = ['itemId', 'criterionId', 'state'];
const scoredKeys = ['earned', 'feedback', 'evidence', 'errorStage', 'misconceptionTag', 'sandboxResult', 'grader_audit'];
const precisionFields = ['significantFigures', 'decimalPlaces'] as const;

type GraderAudit = {
  readonly matched: boolean; readonly proportion: number; readonly earned: number;
  readonly precisionMismatches: readonly { readonly field: (typeof precisionFields)[number]; readonly expected: number; readonly actual: number | null }[];
};
type FastPassEscalation = {
  readonly reason: 'fast-pass-miss';
  readonly diagnostic?: {
    readonly errorStage: AssessmentErrorStage;
    readonly misconceptionTag: string;
    readonly feedback?: string;
  };
};
export type AssessmentCriterionOutcome = { readonly itemId: string; readonly criterionId: string } & (
  | {
      readonly state: 'scored'; readonly earned: number; readonly evidence: readonly AssessmentInputAddress[];
      readonly feedback?: string; readonly errorStage?: AssessmentErrorStage; readonly misconceptionTag?: string;
      readonly sandboxResult?: Json; readonly grader_audit?: GraderAudit;
    }
  | { readonly state: 'qualitative'; readonly feedback: string; readonly evidence: readonly AssessmentInputAddress[]; readonly errorStage?: AssessmentErrorStage }
  | {
      readonly state: 'partial'; readonly reason: string; readonly evidence: readonly AssessmentInputAddress[];
      readonly errorStage?: AssessmentErrorStage; readonly sandboxResult?: Json;
    }
  | { readonly state: 'pending'; readonly reason: string; readonly escalation?: FastPassEscalation }
  | { readonly state: Exclude<(typeof unresolvedStates)[number], 'pending'>; readonly reason: string }
);
export type AssessmentResult = {
  readonly releaseRef: AssessmentRevisionRef; readonly submissionRef: AssessmentRevisionRef;
  readonly outcomes: readonly AssessmentCriterionOutcome[];
};
export type FormalAssessmentCriterionValue = Pick<AssessmentCriterion, 'criterionId' | 'evaluator' | 'source' | 'maximum' | 'inputs'> & {
  itemId: string; outcome: AssessmentCriterionOutcome['state'] | 'unknown';
  earned?: number; evidence?: readonly AssessmentInputAddress[]; grader_audit?: GraderAudit;
  materialAnchors?: { criterionRef: string; paragraphId: string; charSpan: [number, number]; excerpt: string; quote?: string; materialQuote?: string }[];
};
export type FormalAssessmentValue = {
  result: AssessmentResult; score: ReturnType<typeof readAssessmentScore>; criteria: FormalAssessmentCriterionValue[];
  receipts: {
    itemId: string; criterionId: string; effectId: string; routeId: string; reportedModel?: string;
    quote?: string; checks?: readonly WorkbookCheck[];
  }[];
};

const finite = (value: unknown, label: string): number => parseFinite(value, () => new Error(`${label}必须是有限数值。`));
const matchRef = (actual: AssessmentRevisionRef, expected: AssessmentRevisionRef, label: string): void => {
  if (!sameRevisionRef(actual, expected)) throw new Error(`${label}修订不匹配。`);
};
const uniqueList = <T>(
  value: unknown, listLabel: string, dupLabel: string, parseItem: (entry: unknown) => T, key: (v: T) => string, allowEmpty = false,
): T[] =>
  parseUniqueList(
    Array.isArray(value) ? Array.from(value) : value, Number.MAX_SAFE_INTEGER, parseItem, key,
    () => new Error(`${listLabel}必须是列表。`), () => new Error(`${dupLabel}重复。`), allowEmpty,
  );

const inputAddress = (value: Record<string, unknown>): AssessmentInputAddress => ({
  slotId: token(value.slotId, '作答位标识'), path: pointer(value.path),
});
const inputKey = ({ slotId, path }: AssessmentInputAddress): string => JSON.stringify([slotId, path]);
const addresses = (value: unknown, label: string): AssessmentInputAddress[] =>
  uniqueList(value, label, label, e => inputAddress(record(e, label, ['slotId', 'path'])), inputKey);

export function answerValue(value: unknown, kind: AnswerKind): AssessmentAnswerValue {
  if (kind === 'numeric') {
    const row = record(value, '数值作答', ['kind', 'value', 'unit']);
    if ((typeof row.value !== 'number' && typeof row.value !== 'string') || numericAnswerRational(row.value) === null) {
      throw new Error('作答数值必须是合法的数字。');
    }
    return { kind, value: row.value, unit: row.unit === null ? null : text(row.unit, '作答单位') };
  }
  if (kind === 'text') return { kind, value: text(record(value, '文字作答', ['kind', 'value']).value, '文字作答') };
  if (kind === 'attachment') return { kind, ref: revisionRef(record(value, '受控引用', ['kind', 'ref']).ref, '受控引用') };
  if (kind === 'trace') {
    const row = record(value, '过程轨迹作答', ['kind', 'ref', 'steps']);
    if (row.steps === undefined) return { kind, ref: revisionRef(row.ref, '受控引用') };
    if (!Array.isArray(row.steps) || !row.steps.length) throw new Error('过程步骤必须是列表。');
    const steps = Array.from(row.steps, entry => {
      const item = record(entry, '过程步骤项', ['step', 'value']);
      return { step: text(item.step, '步骤说明'), ...(item.value === undefined ? {} : { value: parseAssessmentJson(item.value) }) };
    });
    return { kind, steps, ...(row.ref === undefined ? {} : { ref: revisionRef(row.ref, '受控引用') }) };
  }
  const data = record(value, '结构化作答', ['kind', 'value']).value;
  if (!Array.isArray(data) && !plainObject(data)) throw new Error('结构化作答须为 JSON 对象或列表。');
  return { kind, value: parseAssessmentJson(data) };
}

export function assessmentSubmission(
  value: unknown,
  release: { readonly releaseRef: AssessmentRevisionRef; readonly items: readonly Pick<AssessmentItem, 'itemId' | 'slots'>[] },
): AssessmentSubmission {
  const row = record(value, '提交', ['releaseRef', 'submissionRef', 'answers', 'overBudgetItems']);
  const releaseRef = revisionRef(row.releaseRef, '提交的发放');
  matchRef(releaseRef, release.releaseRef, '提交的发放');
  const overBudgetItems = new Set(row.overBudgetItems === undefined ? [] : uniqueList(
    row.overBudgetItems, '超量题目', '超量题目', entry => {
      const itemId = token(entry, '超量题目标识');
      if (!release.items.some(item => item.itemId === itemId)) throw new Error('超量题目未声明。');
      return itemId;
    }, id => id,
  ));
  const rawAnswers = uniqueList(
    row.answers, '提交作答', '提交作答地址',
    entry => {
      const answer = record(entry, '作答', ['itemId', 'slotId', 'path', 'schemaVersion', 'value']);
      const [itemId, address] = [token(answer.itemId, '题目标识'), inputAddress(answer)];
      const slot = release.items.find(item => item.itemId === itemId)?.slots.find(s => s.slotId === address.slotId);
      const field = slot?.fields.find(f => f.path === address.path);
      if (!slot || !field) throw new Error(`题目 ${itemId} 的作答位或路径未声明。`);
      if (answer.schemaVersion !== slot.schemaVersion) throw new Error(`作答位 ${slot.slotId} 的 schema 版本不匹配。`);
      if (!plainObject(answer.value) || answer.value.kind !== field.kind) throw new Error(`作答位 ${slot.slotId} 的字段类型不匹配。`);
      return { itemId, ...address, schemaVersion: slot.schemaVersion, value: answer.value as AssessmentAnswerValue };
    },
    a => JSON.stringify([a.itemId, a.slotId, a.path]), true,
  );
  for (const [itemId, entries] of Map.groupBy(rawAnswers, answer => answer.itemId)) {
    if (!fitsAssessmentAnswerBudget(entries)) overBudgetItems.add(itemId);
  }
  const answers = rawAnswers.filter(a => !overBudgetItems.has(a.itemId))
    .map(a => ({ ...a, value: answerValue(a.value, a.value.kind) }));
  return {
    releaseRef, submissionRef: revisionRef(row.submissionRef, '提交'), answers,
    ...(overBudgetItems.size ? { overBudgetItems: [...overBudgetItems] } : {}),
  };
}

function graderAudit(value: unknown, criterion: AssessmentCriterion, conceptEarned: number, maximum: number): GraderAudit {
  const row = record(value, '阅卷核验', ['matched', 'proportion', 'earned', 'precisionMismatches']);
  const params = criterion.parameters;
  if (criterion.evaluator.id === symbolicEquivalenceEvaluator.id && criterion.evaluator.version === symbolicEquivalenceEvaluator.version) {
    if (!plainObject(params) || typeof params.formalExpected !== 'string' || typeof row.matched !== 'boolean' ||
        !Array.isArray(row.precisionMismatches) || row.precisionMismatches.length !== 0 ||
        row.proportion !== Number(row.matched) || row.earned !== (row.matched ? maximum : 0) ||
        (row.matched && conceptEarned !== maximum)) throw new Error('符号形式核验结果无效。');
    return { matched: row.matched, proportion: row.proportion, earned: row.earned, precisionMismatches: [] };
  }
  if (
    !isNumericEquivalenceEvaluator(criterion.evaluator) ||
    !plainObject(params) || !precisionFields.some(f => Object.hasOwn(params, f)) || typeof row.matched !== 'boolean'
  ) throw new Error('阅卷核验须对应冻结的数值精度标准。');
  const mismatches = uniqueList(
    row.precisionMismatches, '精度差异', '精度差异项目',
    entry => {
      const m = record(entry, '精度差异', ['field', 'expected', 'actual']);
      const field = choice(m.field, precisionFields, '精度项');
      const { expected, actual } = m;
      if (
        typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected !== params[field] ||
        (actual !== null && (typeof actual !== 'number' || !Number.isSafeInteger(actual) || actual < 0 || actual === expected))
      ) throw new Error('精度差异须与冻结要求一致。');
      return { field, expected, actual };
    },
    entry => entry.field, true,
  );
  const matched = conceptEarned === maximum && !mismatches.length;
  const earned = matched ? maximum : 0;
  if (row.matched !== matched || row.proportion !== Number(matched) || row.earned !== earned || (mismatches.length && conceptEarned !== maximum)) {
    throw new Error('阅卷核验得分无效。');
  }
  return { matched, proportion: Number(matched), earned, precisionMismatches: mismatches };
}

function fastPassEscalation(value: unknown): FastPassEscalation {
  const { reason, diagnostic } = record(value, '升格信息', ['reason', 'diagnostic']);
  if (reason !== 'fast-pass-miss') throw new Error('未知 Fast-Pass 升格原因。');
  if (diagnostic === undefined) return { reason };
  const row = record(diagnostic, '升格诊断', ['errorStage', 'misconceptionTag', 'feedback']);
  return { reason, diagnostic: {
    errorStage: choice(row.errorStage, assessmentErrorStages, '错步分类'),
    misconceptionTag: text(row.misconceptionTag, '错因标签'),
    ...(row.feedback === undefined ? {} : { feedback: text(row.feedback, '评语') }),
  } };
}

function outcome(value: unknown, release: AssessmentRelease, submission: AssessmentSubmission): AssessmentCriterionOutcome {
  const row = record(value, '评估结果', [...outcomeKeys, ...scoredKeys, 'reason', 'escalation']);
  const key = { itemId: token(row.itemId, '题目标识'), criterionId: token(row.criterionId, '标准标识') };
  const criterion = release.items.find(i => i.itemId === key.itemId)?.criteria.find(c => c.criterionId === key.criterionId);
  if (!criterion) throw new Error(`题目 ${key.itemId} 的标准 ${key.criterionId} 未声明。`);
  const state = choice(row.state, outcomeStates, '结果状态');
  if (submission.overBudgetItems?.includes(key.itemId) && state !== 'ungradable') throw new Error('超量作答须标为无法评分。');
  const submitted = new Set(submission.answers.filter(a => a.itemId === key.itemId).map(inputKey));
  const available = new Set(criterion.inputs.map(inputKey).filter(k => submitted.has(k)));
  const inputsComplete = available.size === criterion.inputs.length;
  // 硬守卫：无冻结满分的条目（主观/审美维度）永不接受 scored 结果，杜绝伪总分流入掌握度折算。
  if (state === 'scored' && criterion.maximum === null) throw new Error('无冻结满分的标准禁止 scored，必须如实保持 unknown。');
  if (state !== 'scored' && state !== 'qualitative' && state !== 'partial') {
    if (state === 'pending' && row.escalation !== undefined) {
      record(row, '待复核的评估结果', [...outcomeKeys, 'reason', 'escalation']);
      if (!inputsComplete || criterion.maximum === null) throw new Error('升格复核须有完整标准输入及冻结满分。');
      return { ...key, state, reason: text(row.reason, '结果原因'), escalation: fastPassEscalation(row.escalation) };
    }
    record(row, '未完成的评估结果', [...outcomeKeys, 'reason']);
    if (state === 'unsubmitted' && available.size > 0) throw new Error('已有标准输入，不能标为未交。');
    return { ...key, state, reason: text(row.reason, '结果原因') };
  }
  const evidence = addresses(row.evidence, '作答证据');
  if (!evidence.every(e => available.has(inputKey(e)))) throw new Error('证据须指向该标准已提交的输入。');
  const sandbox = row.sandboxResult === undefined ? {} : { sandboxResult: parseAssessmentJson(row.sandboxResult) };
  const stageOf = (fullCredit: boolean) => {
    if (row.errorStage === undefined) return {};
    if (fullCredit || !evidence.length) throw new Error('错步分类须有错答的作答见证。');
    return { errorStage: choice(row.errorStage, assessmentErrorStages, '错步分类') };
  };
  if (state === 'scored') {
    record(row, '评分结果', [...outcomeKeys, ...scoredKeys]);
    if (!inputsComplete || criterion.maximum === null) throw new Error('正式计分须有完整标准输入及冻结满分。');
    const earned = finite(row.earned, '得分');
    if (earned < 0 || earned > criterion.maximum) throw new Error('得分超出冻结标准的分界。');
    const misconceptionTag = row.misconceptionTag === undefined ? undefined : text(row.misconceptionTag, '错因标签');
    if (misconceptionTag !== undefined && row.errorStage === undefined) throw new Error('错因标签须绑定错步分类。');
    return {
      ...key, state, earned, evidence,
      ...(misconceptionTag === undefined ? {} : { misconceptionTag }),
      ...(row.feedback === undefined ? {} : { feedback: text(row.feedback, '评语') }),
      ...stageOf(earned === criterion.maximum), ...sandbox,
      ...(row.grader_audit === undefined ? {} : { grader_audit: graderAudit(row.grader_audit, criterion, earned, criterion.maximum) }),
    };
  }
  if (state === 'qualitative') {
    record(row, '证据质评', [...outcomeKeys, 'feedback', 'evidence', 'errorStage']);
    if ((criterion.maximum !== null || !inputsComplete) && criterion.missingEvidence !== 'allow-qualitative') {
      throw new Error('冻结标准未允许此证据质评。');
    }
    return { ...key, state, feedback: text(row.feedback, '评语'), evidence, ...stageOf(false) };
  }
  record(row, '部分结果', [...outcomeKeys, 'reason', 'evidence', 'errorStage', 'sandboxResult']);
  return { ...key, state, reason: text(row.reason, '结果原因'), evidence, ...stageOf(false), ...sandbox };
}

export function assessmentResult(value: unknown, release: AssessmentRelease, submission: AssessmentSubmission): AssessmentResult {
  const result = record(value, '评估', ['releaseRef', 'submissionRef', 'outcomes']);
  const releaseRef = revisionRef(result.releaseRef, '评估的发放');
  const submissionRef = revisionRef(result.submissionRef, '评估的提交');
  matchRef(releaseRef, release.releaseRef, '评估的发放');
  matchRef(releaseRef, submission.releaseRef, '提交的发放');
  matchRef(submissionRef, submission.submissionRef, '评估的提交');
  const outcomes = uniqueList(
    result.outcomes, '评估结果', '题目与标准的结果',
    e => outcome(e, release, submission), e => JSON.stringify([e.itemId, e.criterionId]),
  );
  if (outcomes.length !== release.items.reduce((count, item) => count + item.criteria.length, 0)) {
    throw new Error('每项冻结标准都需要明确的结果状态。');
  }
  return { releaseRef, submissionRef, outcomes };
}

export function readAssessmentScore(
  value: unknown, release: AssessmentRelease, submission: AssessmentSubmission,
): { readonly earned: number; readonly maximum: number } | null {
  const { outcomes } = assessmentResult(value, release, submission);
  let [earned, maximum] = [0, 0];
  for (const item of release.items) {
    const scored = scoreReleaseItem(item.criteria, outcomes, item.itemId, 'strict');
    if (!scored) return null;
    earned += scored.earned;
    maximum += scored.maximum;
  }
  return maximum > 0 ? { earned, maximum } : null;
}

export const settledAssessmentState = ({ result: { outcomes } }: FormalAssessmentValue) =>
  outcomes.some(({ state }) => state === 'failed')
    ? 'failed'
    : outcomes.some(({ state }) => state === 'blocked')
      ? 'blocked'
      : outcomes.every(({ state }) => state === 'scored' || state === 'qualitative')
        ? 'complete'
        : 'incomplete';

export function formalAssessmentValue(
  release: AssessmentRelease, submission: AssessmentSubmission, result: AssessmentResult, receipts: FormalAssessmentValue['receipts'],
): FormalAssessmentValue {
  const outcomes = new Map(result.outcomes.map(o => [JSON.stringify([o.itemId, o.criterionId]), o]));
  const criteria = release.items.flatMap(({ itemId, criteria }) =>
    criteria.map(c => {
      const o = outcomes.get(JSON.stringify([itemId, c.criterionId]));
      return {
        itemId, criterionId: c.criterionId, evaluator: c.evaluator, source: c.source, maximum: c.maximum, inputs: c.inputs,
        outcome: (o?.state ?? 'unknown') as FormalAssessmentCriterionValue['outcome'],
        ...(o && 'evidence' in o ? { evidence: o.evidence } : {}),
        ...(o?.state === 'scored' && o.grader_audit ? { grader_audit: o.grader_audit } : {}),
        ...(o?.state === 'scored' ? { earned: o.earned } : {}),
      };
    }),
  );
  return { result, score: readAssessmentScore(result, release, submission), criteria, receipts };
}

// —— 开放论述 / 实验设计「可核验事实 × unknown 诚实分轨」原位批注契约 ——
// 完全数据驱动（核查维度由题目/语境配置传入，0 行学科硬编码），且永远不折算假总分：
// 本契约不携带任何 numeric score，ungradable 维度强制 unknown 且不计入掌握度。
export const critiqueAnchorCap = 3;
export const critiqueRewriteRatioLimit = 0.25;
export const critiqueBannedPhrases = ['以下是为您重写', '修改后的完整版本', '完整改写稿', 'here is the rewritten'] as const;
export const verifiableCheckStates = ['met', 'gap', 'unknown'] as const;
export type VerifiableCheckState = (typeof verifiableCheckStates)[number];
export type VerifiableCheckAnchor = { readonly quote: string };
export type VerifiableCheck = {
  readonly checkId: string; readonly label: string; readonly state: VerifiableCheckState;
  readonly observation: string; readonly anchor?: VerifiableCheckAnchor; readonly followUpPrompt?: string;
};
export type UngradableDimension = {
  readonly dimension: string; readonly state: 'unknown'; readonly countsTowardMastery: false; readonly reason: string;
};
export type CritiqueRecheck = {
  readonly previousQuote?: string;
  readonly checkId: string; readonly revisedQuote: string; readonly state: VerifiableCheckState;
  readonly observation: string; readonly followUpPrompt?: string; readonly checkedAt: string;
};
export type OpenCritique = {
  readonly verifiableChecks: readonly VerifiableCheck[]; readonly ungradableDimensions: readonly UngradableDimension[];
  readonly rechecks?: readonly CritiqueRecheck[];
};

const charLen = (value: string) => Array.from(value).length;
const critiqueText = (value: unknown, label: string, limit: number): string => {
  const parsed = text(value, label);
  if (charLen(parsed) > limit) throw new Error(`${label}过长。`);
  return parsed;
};
const assertNoGhostwriting = (draft: string | undefined, pieces: readonly string[]): void => {
  const joined = pieces.join('');
  if (critiqueBannedPhrases.some(phrase => joined.toLowerCase().includes(phrase))) throw new Error('检测到全文代写倾向，请改为锚点诊断与追问。');
  if (draft !== undefined && charLen(joined) > Math.floor(charLen(draft) * critiqueRewriteRatioLimit)) {
    throw new Error('批注总量超过原稿 25% 上限，严禁全文代写。');
  }
  if (pieces.some(piece => piece.split(/\r?\n\s*\r?\n+/).filter(p => charLen(p.trim()) >= 20).length > 1 && charLen(piece) >= 80)) {
    throw new Error('单条批注不得超过一个自然段，严禁整段代写。');
  }
};

export function openCritiqueValue(value: unknown, draft?: string): OpenCritique {
  const row = record(value, '开放作答双轨批注', ['verifiableChecks', 'ungradableDimensions', 'rechecks']);
  const verifiableChecks = uniqueList(
    row.verifiableChecks, '可核验硬核查', '核查标识',
    entry => {
      const item = record(entry, '可核验硬核查', ['checkId', 'label', 'state', 'observation', 'anchor', 'followUpPrompt']);
      const state = choice(item.state, verifiableCheckStates, '核查状态');
      const check: VerifiableCheck = {
        checkId: token(item.checkId, '核查标识'), label: critiqueText(item.label, '核查项名称', 120), state,
        observation: critiqueText(item.observation, '客观观察', 320),
        ...(item.followUpPrompt === undefined ? {} : { followUpPrompt: critiqueText(item.followUpPrompt, '改法追问', 240) }),
      };
      if (item.anchor === undefined) return check;
      const anchor = record(item.anchor, '原稿锚点', ['quote']);
      const quote = critiqueText(anchor.quote, '锚点原文摘录', 500);
      if (draft !== undefined && !draft.includes(quote)) throw new Error('锚点必须是原稿中的逐字句段。');
      return { ...check, anchor: { quote } };
    },
    check => check.checkId, true,
  );
  const ungradableDimensions = uniqueList(
    row.ungradableDimensions, '保持 unknown 维度', '维度名称',
    entry => {
      const item = record(entry, '保持 unknown 维度', ['dimension', 'state', 'countsTowardMastery', 'reason']);
      const dimension = critiqueText(item.dimension, '维度名称', 120);
      const reason = critiqueText(item.reason, '无法判分原因', 320);
      if (item.state !== 'unknown' || item.countsTowardMastery !== false) {
        throw new Error(`维度「${dimension}」必须保持 unknown 且永不计入掌握度。`);
      }
      return { dimension, state: 'unknown' as const, countsTowardMastery: false as const, reason };
    },
    dim => dim.dimension, true,
  );
  if (!verifiableChecks.length && !ungradableDimensions.length) throw new Error('开放作答双轨批注不能为空。');
  if (verifiableChecks.length > 8 || ungradableDimensions.length > 8) throw new Error('开放作答双轨批注条目过多。');
  if (verifiableChecks.filter(check => check.anchor !== undefined).length > critiqueAnchorCap) {
    throw new Error(`每轮最多 ${critiqueAnchorCap} 处原稿锚点批注。`);
  }
  if (verifiableChecks.some(check => check.anchor !== undefined && !check.followUpPrompt?.trim())) {
    throw new Error('每处锚点批注必须带 1 个指向具体改法的追问。');
  }
  const rechecks = row.rechecks === undefined
    ? undefined
    : uniqueList(
        row.rechecks, '单点复核记录', '复核记录',
        entry => {
          const item = record(entry, '单点复核记录', [
            'checkId', 'previousQuote', 'revisedQuote', 'state', 'observation', 'followUpPrompt', 'checkedAt',
          ]);
          const checkId = token(item.checkId, '复核核查标识');
          if (!verifiableChecks.some(check => check.checkId === checkId)) throw new Error('复核记录必须指向已声明的核查项。');
          const checkedAt = critiqueText(item.checkedAt, '复核时间', 40);
          if (!Number.isFinite(Date.parse(checkedAt))) throw new Error('复核时间无效。');
          return {
            ...(item.previousQuote === undefined ? {} : { previousQuote: critiqueText(item.previousQuote, '修改前原稿句段', 500) }),
            checkId, revisedQuote: critiqueText(item.revisedQuote, '复核后的原稿句段', 500),
            state: choice(item.state, verifiableCheckStates, '核查状态'), observation: critiqueText(item.observation, '客观观察', 320),
            ...(item.followUpPrompt === undefined ? {} : { followUpPrompt: critiqueText(item.followUpPrompt, '改法追问', 240) }),
            checkedAt,
          };
        },
        recheck => JSON.stringify([recheck.checkId, recheck.checkedAt]), true,
      );
  assertNoGhostwriting(undefined, ungradableDimensions.map(item => item.reason));
  assertNoGhostwriting(draft, verifiableChecks.flatMap(check => [check.observation, check.followUpPrompt ?? '']));
  return {
    verifiableChecks, ungradableDimensions,
    ...(rechecks?.length ? { rechecks } : {}),
  };
}

/** 单句修改「只复核这处修改」：仅更新被复核的那一条可证伪核查，留存修订轨迹，其余核查与 unknown 维度原样保留。 */
export function applyOpenCritiqueRecheck(critique: OpenCritique, recheck: unknown): OpenCritique {
  const entry = openCritiqueValue(
    {
      verifiableChecks: critique.verifiableChecks, ungradableDimensions: critique.ungradableDimensions,
      rechecks: [recheck],
    },
  ).rechecks?.[0];
  if (!entry) throw new Error('单点复核记录无效。');
  return {
    verifiableChecks: critique.verifiableChecks.map(check =>
      check.checkId !== entry.checkId
        ? check
        : {
            ...check, state: entry.state, observation: entry.observation,
            ...(entry.followUpPrompt === undefined ? {} : { followUpPrompt: entry.followUpPrompt }),
            ...(check.anchor === undefined ? {} : { anchor: { quote: entry.revisedQuote } }),
          },
    ),
    ungradableDimensions: critique.ungradableDimensions,
    rechecks: [...(critique.rechecks ?? []), entry],
  };
}

/** 硬阻断内核规则：ungradable 维度永不携带任何分数/掌握度输入。 */
export function assertUngradableDimensionsMasteryFree(dimensions: readonly UngradableDimension[]): void {
  for (const dimension of dimensions) {
    if (dimension.state !== 'unknown' || dimension.countsTowardMastery !== false) {
      throw new Error(`维度「${dimension.dimension}」禁止进入 cognition@6.1 掌握度折算。`);
    }
  }
}
