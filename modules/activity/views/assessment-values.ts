import { factId, type Json, type JsonObject, type Revision } from '@mangekyo/kernel';
import type {
  AssessmentAnswerValue,
  AssessmentCriterion,
  AssessmentInputAddress,
  AssessmentRelease,
  AssessmentRevisionRef,
} from '@mangekyo/module-content/views/assessment';
import { numericAnswerRational } from '@mangekyo/module-content/views/parse';
import {
  isPlainObject as plainObject,
  isPositiveRevision,
  isStorable as storable,
  parseEnum,
  sameRevisionRef,
  scoreReleaseItem,
  textValue,
} from '../validation.ts';

export {
  assessmentPublicationInput,
  assessmentRelease,
  type AssessmentAnswerValue,
  type AssessmentCriterion,
  type AssessmentEvaluatorRef,
  type AssessmentInputAddress,
  type AssessmentRelease,
  type AssessmentRevisionRef,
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
  readonly answers: readonly (AssessmentInputAddress & {
    readonly itemId: string;
    readonly schemaVersion: string;
    readonly value: AssessmentAnswerValue;
  })[];
};

const unresolvedStates = ['unsubmitted', 'pending', 'insufficient-evidence', 'blocked', 'failed', 'ungradable'] as const;
const outcomeStates = ['scored', 'qualitative', 'partial', ...unresolvedStates] as const;
const outcomeKeys = ['itemId', 'criterionId', 'state'];
const precisionFields = ['significantFigures', 'decimalPlaces'] as const;

type GraderAudit = {
  readonly matched: boolean;
  readonly proportion: number;
  readonly earned: number;
  readonly precisionMismatches: readonly {
    readonly field: (typeof precisionFields)[number];
    readonly expected: number;
    readonly actual: number | null;
  }[];
};
export type AssessmentCriterionOutcome = { readonly itemId: string; readonly criterionId: string } & (
  | {
      readonly state: 'scored';
      readonly earned: number;
      readonly evidence: readonly AssessmentInputAddress[];
      readonly feedback?: string;
      readonly errorStage?: AssessmentErrorStage;
      readonly sandboxResult?: Json;
      readonly grader_audit?: GraderAudit;
    }
  | {
      readonly state: 'qualitative';
      readonly feedback: string;
      readonly evidence: readonly AssessmentInputAddress[];
      readonly errorStage?: AssessmentErrorStage;
    }
  | {
      readonly state: 'partial';
      readonly reason: string;
      readonly evidence: readonly AssessmentInputAddress[];
      readonly errorStage?: AssessmentErrorStage;
      readonly sandboxResult?: Json;
    }
  | { readonly state: (typeof unresolvedStates)[number]; readonly reason: string }
);
export type AssessmentResult = {
  readonly releaseRef: AssessmentRevisionRef;
  readonly submissionRef: AssessmentRevisionRef;
  readonly outcomes: readonly AssessmentCriterionOutcome[];
};
export type FormalAssessmentCriterionValue = Pick<AssessmentCriterion, 'criterionId' | 'evaluator' | 'source' | 'maximum' | 'inputs'> & {
  itemId: string;
  outcome: AssessmentCriterionOutcome['state'] | 'unknown';
  earned?: number;
  evidence?: readonly AssessmentInputAddress[];
  grader_audit?: GraderAudit;
  materialAnchors?: {
    criterionRef: string;
    paragraphId: string;
    charSpan: [number, number];
    excerpt: string;
    quote?: string;
    materialQuote?: string;
  }[];
};
export type FormalAssessmentValue = {
  result: AssessmentResult;
  score: ReturnType<typeof readAssessmentScore>;
  criteria: FormalAssessmentCriterionValue[];
  receipts: { itemId: string; criterionId: string; effectId: string; routeId: string; reportedModel?: string; quote?: string }[];
};

const record = (value: unknown, label: string, fields: readonly string[]): Record<string, unknown> => {
  if (!plainObject(value) || Object.keys(value).some(key => !fields.includes(key))) throw new Error(`${label}字段无效。`);
  return value;
};
const list = (value: unknown, label: string, allowEmpty = false): unknown[] => {
  if (!Array.isArray(value) || (!allowEmpty && !value.length)) throw new Error(`${label}必须是列表。`);
  return Array.from(value);
};
const text = (value: unknown, label: string): string =>
  textValue(value, () => new Error(`${label}必须是非空文字。`), { preserveWhitespace: true, storageBeforeLength: true });
const token = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(value)) throw new Error(`${label}无效。`);
  return value;
};
const choice = <T extends string>(value: unknown, choices: readonly T[], label: string): T =>
  parseEnum(value, choices, () => new Error(`${label}无效。`));
const finite = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label}必须是有限数值。`);
  return value;
};
const pointer = (value: unknown): string => {
  if (typeof value !== 'string' || !storable(value) || !/^(?:\/(?:[^~/]|~0|~1)*)*$/.test(value))
    throw new Error('作答或来源路径必须是 JSON Pointer。');
  return value;
};
const revisionRef = (value: unknown, label: string): AssessmentRevisionRef => {
  const { id, rev } = record(value, label, ['id', 'rev']);
  if (!isPositiveRevision(rev)) throw new Error(`${label}须有固定修订。`);
  return { id: factId(text(id, label)), rev: rev as Revision };
};
const matchRef = (actual: AssessmentRevisionRef, expected: AssessmentRevisionRef, label: string): void => {
  if (!sameRevisionRef(actual, expected)) throw new Error(`${label}修订不匹配。`);
};
const unique = <T>(values: T[], key: (value: T) => string, label: string): T[] => {
  if (new Set(values.map(key)).size !== values.length) throw new Error(`${label}重复。`);
  return values;
};

function json(value: readonly unknown[], ancestors?: Set<object>): readonly Json[];
function json(value: Record<string, unknown>, ancestors?: Set<object>): JsonObject;
function json(value: unknown, ancestors?: Set<object>): Json;
function json(value: unknown, ancestors = new Set<object>()): Json {
  if (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && storable(value)) ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value;
  if (!plainObject(value) && !Array.isArray(value)) throw new Error('须提供可保存的 JSON 值。');
  if (ancestors.has(value)) throw new Error('JSON 值不能循环引用。');
  ancestors.add(value);
  const parsed = Array.isArray(value)
    ? Array.from(value, entry => json(entry, ancestors))
    : Object.fromEntries(
        Object.entries(value).map(([k, entry]) => {
          if (!storable(k)) throw new Error('JSON 字段名无效。');
          return [k, json(entry, ancestors)];
        }),
      );
  ancestors.delete(value);
  return parsed;
}

const inputAddress = (value: Record<string, unknown>): AssessmentInputAddress => ({
  slotId: token(value.slotId, '作答位标识'),
  path: pointer(value.path),
});
const inputKey = ({ slotId, path }: AssessmentInputAddress): string => JSON.stringify([slotId, path]);
const addresses = (value: unknown, label: string): AssessmentInputAddress[] =>
  unique(
    list(value, label).map(e => inputAddress(record(e, label, ['slotId', 'path']))),
    inputKey,
    label,
  );

function answerValue(value: unknown, kind: AnswerKind): AssessmentAnswerValue {
  if (kind === 'numeric') {
    const row = record(value, '数值作答', ['kind', 'value', 'unit']);
    if ((typeof row.value !== 'number' && typeof row.value !== 'string') || numericAnswerRational(row.value) === null)
      throw new Error('作答数值必须是合法的数字。');
    return { kind, value: row.value, unit: row.unit === null ? null : text(row.unit, '作答单位') };
  }
  if (kind === 'text') return { kind, value: text(record(value, '文字作答', ['kind', 'value']).value, '文字作答') };
  if (kind === 'attachment') return { kind, ref: revisionRef(record(value, '受控引用', ['kind', 'ref']).ref, '受控引用') };
  if (kind === 'trace') {
    const row = record(value, '过程轨迹作答', ['kind', 'ref', 'steps']);
    if (row.steps === undefined) return { kind, ref: revisionRef(row.ref, '受控引用') };
    const steps = list(row.steps, '过程步骤').map(entry => {
      const item = record(entry, '过程步骤项', ['step', 'value']);
      return { step: text(item.step, '步骤说明'), ...(item.value === undefined ? {} : { value: json(item.value) }) };
    });
    return { kind, steps, ...(row.ref === undefined ? {} : { ref: revisionRef(row.ref, '受控引用') }) };
  }
  const data = record(value, '结构化作答', ['kind', 'value']).value;
  if (!Array.isArray(data) && !plainObject(data)) throw new Error('结构化作答须为 JSON 对象或列表。');
  return { kind, value: Array.isArray(data) ? json(data) : json(data) };
}

export function assessmentSubmission(
  value: unknown,
  release: {
    readonly releaseRef: AssessmentRevisionRef;
    readonly items: readonly Pick<AssessmentItem, 'itemId' | 'slots'>[];
  },
): AssessmentSubmission {
  const row = record(value, '提交', ['releaseRef', 'submissionRef', 'answers']);
  const releaseRef = revisionRef(row.releaseRef, '提交的发放');
  matchRef(releaseRef, release.releaseRef, '提交的发放');
  const answers = unique(
    list(row.answers, '提交作答', true).map(entry => {
      const answer = record(entry, '作答', ['itemId', 'slotId', 'path', 'schemaVersion', 'value']);
      const [itemId, address] = [token(answer.itemId, '题目标识'), inputAddress(answer)];
      const slot = release.items.find(item => item.itemId === itemId)?.slots.find(s => s.slotId === address.slotId);
      const field = slot?.fields.find(f => f.path === address.path);
      if (!slot || !field) throw new Error(`题目 ${itemId} 的作答位或路径未声明。`);
      if (answer.schemaVersion !== slot.schemaVersion) throw new Error(`作答位 ${slot.slotId} 的 schema 版本不匹配。`);
      if (!plainObject(answer.value) || answer.value.kind !== field.kind) throw new Error(`作答位 ${slot.slotId} 的字段类型不匹配。`);
      return { itemId, ...address, schemaVersion: slot.schemaVersion, value: answerValue(answer.value, field.kind) };
    }),
    a => JSON.stringify([a.itemId, a.slotId, a.path]),
    '提交作答地址',
  );
  return { releaseRef, submissionRef: revisionRef(row.submissionRef, '提交'), answers };
}

function graderAudit(value: unknown, criterion: AssessmentCriterion, conceptEarned: number, maximum: number): GraderAudit {
  const row = record(value, '阅卷核验', ['matched', 'proportion', 'earned', 'precisionMismatches']);
  const params = criterion.parameters;
  if (
    criterion.evaluator.id !== 'numeric-equivalence' ||
    criterion.evaluator.version !== '1' ||
    !plainObject(params) ||
    !precisionFields.some(f => Object.hasOwn(params, f)) ||
    typeof row.matched !== 'boolean'
  )
    throw new Error('阅卷核验须对应冻结的数值精度标准。');
  const mismatches = unique(
    list(row.precisionMismatches, '精度差异', true).map(entry => {
      const m = record(entry, '精度差异', ['field', 'expected', 'actual']);
      const field = choice(m.field, precisionFields, '精度项');
      const { expected, actual } = m;
      if (
        typeof expected !== 'number' ||
        !Number.isSafeInteger(expected) ||
        expected !== params[field] ||
        (actual !== null && (typeof actual !== 'number' || !Number.isSafeInteger(actual) || actual < 0 || actual === expected))
      )
        throw new Error('精度差异须与冻结要求一致。');
      return { field, expected, actual };
    }),
    entry => entry.field,
    '精度差异项目',
  );
  const matched = conceptEarned === maximum && !mismatches.length;
  const earned = matched ? maximum : 0;
  if (
    row.matched !== matched ||
    row.proportion !== Number(matched) ||
    row.earned !== earned ||
    (mismatches.length && conceptEarned !== maximum)
  )
    throw new Error('阅卷核验得分无效。');
  return { matched, proportion: Number(matched), earned, precisionMismatches: mismatches };
}

function outcome(value: unknown, release: AssessmentRelease, submission: AssessmentSubmission): AssessmentCriterionOutcome {
  const row = record(value, '评估结果', [
    ...outcomeKeys,
    'earned',
    'feedback',
    'evidence',
    'reason',
    'errorStage',
    'sandboxResult',
    'grader_audit',
  ]);
  const key = { itemId: token(row.itemId, '题目标识'), criterionId: token(row.criterionId, '标准标识') };
  const criterion = release.items.find(i => i.itemId === key.itemId)?.criteria.find(c => c.criterionId === key.criterionId);
  if (!criterion) throw new Error(`题目 ${key.itemId} 的标准 ${key.criterionId} 未声明。`);
  const state = choice(row.state, outcomeStates, '结果状态');
  const submitted = new Set(submission.answers.filter(a => a.itemId === key.itemId).map(inputKey));
  const available = new Set(criterion.inputs.map(inputKey).filter(k => submitted.has(k)));
  if (state !== 'scored' && state !== 'qualitative' && state !== 'partial') {
    record(row, '未完成的评估结果', [...outcomeKeys, 'reason']);
    if (state === 'unsubmitted' && available.size > 0) throw new Error('已有标准输入，不能标为未交。');
    return { ...key, state, reason: text(row.reason, '结果原因') };
  }
  const evidence = addresses(row.evidence, '作答证据');
  if (!evidence.every(e => available.has(inputKey(e)))) throw new Error('证据须指向该标准已提交的输入。');
  const inputsComplete = available.size === criterion.inputs.length;
  const sandbox = row.sandboxResult === undefined ? {} : { sandboxResult: json(row.sandboxResult) };
  const stageOf = (fullCredit: boolean) => {
    if (row.errorStage === undefined) return {};
    if (fullCredit || !evidence.length) throw new Error('错步分类须有错答的作答见证。');
    return { errorStage: choice(row.errorStage, assessmentErrorStages, '错步分类') };
  };
  if (state === 'scored') {
    record(row, '评分结果', [...outcomeKeys, 'earned', 'evidence', 'feedback', 'errorStage', 'sandboxResult', 'grader_audit']);
    if (!inputsComplete || criterion.maximum === null) throw new Error('正式计分须有完整标准输入及冻结满分。');
    const earned = finite(row.earned, '得分');
    if (earned < 0 || earned > criterion.maximum) throw new Error('得分超出冻结标准的分界。');
    return {
      ...key,
      state,
      earned,
      evidence,
      ...(row.feedback === undefined ? {} : { feedback: text(row.feedback, '评语') }),
      ...stageOf(earned === criterion.maximum),
      ...sandbox,
      ...(row.grader_audit === undefined ? {} : { grader_audit: graderAudit(row.grader_audit, criterion, earned, criterion.maximum) }),
    };
  }
  if (state === 'qualitative') {
    record(row, '证据质评', [...outcomeKeys, 'feedback', 'evidence', 'errorStage']);
    if ((criterion.maximum !== null || !inputsComplete) && criterion.missingEvidence !== 'allow-qualitative')
      throw new Error('冻结标准未允许此证据质评。');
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
  const outcomes = unique(
    list(result.outcomes, '评估结果').map(e => outcome(e, release, submission)),
    e => JSON.stringify([e.itemId, e.criterionId]),
    '题目与标准的结果',
  );
  if (outcomes.length !== release.items.reduce((count, item) => count + item.criteria.length, 0))
    throw new Error('每项冻结标准都需要明确的结果状态。');
  return { releaseRef, submissionRef, outcomes };
}

export function readAssessmentScore(
  value: unknown,
  release: AssessmentRelease,
  submission: AssessmentSubmission,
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
  release: AssessmentRelease,
  submission: AssessmentSubmission,
  result: AssessmentResult,
  receipts: FormalAssessmentValue['receipts'],
): FormalAssessmentValue {
  const outcomes = new Map(result.outcomes.map(o => [JSON.stringify([o.itemId, o.criterionId]), o]));
  const criteria = release.items.flatMap(({ itemId, criteria }) =>
    criteria.map(c => {
      const o = outcomes.get(JSON.stringify([itemId, c.criterionId]));
      return {
        itemId,
        criterionId: c.criterionId,
        evaluator: c.evaluator,
        source: c.source,
        maximum: c.maximum,
        inputs: c.inputs,
        outcome: (o?.state ?? 'unknown') as FormalAssessmentCriterionValue['outcome'],
        ...(o && 'evidence' in o ? { evidence: o.evidence } : {}),
        ...(o?.state === 'scored' && o.grader_audit ? { grader_audit: o.grader_audit } : {}),
        ...(o?.state === 'scored' ? { earned: o.earned } : {}),
      };
    }),
  );
  return { result, score: readAssessmentScore(result, release, submission), criteria, receipts };
}
