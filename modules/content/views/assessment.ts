import { factId, type FactId, type Json, type JsonObject, type Revision } from '@mangekyo/kernel';
import { choice, compact, finiteNumber, isStrictPlainObject, opt, storable, uniqueList } from './parse.ts';

export type AssessmentRevisionRef = { readonly id: FactId; readonly rev: Revision };
export type AssessmentEvaluatorRef = { readonly id: string; readonly version: string };
export type TraceStepEntry = { readonly step: string; readonly value?: Json };
export type AssessmentAnswerValue =
  | { readonly kind: 'numeric'; readonly value: number | string; readonly unit: string | null }
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'attachment'; readonly ref: AssessmentRevisionRef }
  | { readonly kind: 'trace'; readonly ref?: AssessmentRevisionRef; readonly steps?: readonly TraceStepEntry[] }
  | { readonly kind: 'structured'; readonly value: JsonObject | readonly Json[] };
type AnswerKind = AssessmentAnswerValue['kind'];
export type AssessmentInputAddress = { readonly slotId: string; readonly path: string };
export type AnswerSlot = {
  readonly slotId: string;
  readonly schemaVersion: string;
  readonly fields: readonly { readonly path: string; readonly kind: AnswerKind; readonly hostTextFallback?: boolean }[];
};
export const assessmentKcLinkRoles = ['target', 'prerequisite'] as const;
export type AssessmentKcLinkRole = (typeof assessmentKcLinkRoles)[number];
export const assessmentKcLinkSources = ['authored', 'verified_edge', 'question_fallback'] as const;
export type AssessmentKcLinkSource = (typeof assessmentKcLinkSources)[number];
export type AssessmentKcLink = { readonly kcId: FactId; readonly weight: number; readonly role: AssessmentKcLinkRole; readonly source: AssessmentKcLinkSource };
export const assessmentInteractions = ['conjunctive', 'compensatory'] as const;
export type AssessmentInteraction = (typeof assessmentInteractions)[number];
export type AssessmentCriterion = {
  readonly criterionId: string; readonly inputs: readonly AssessmentInputAddress[];
  readonly evaluator: AssessmentEvaluatorRef; readonly parameters: Json;
  readonly source: { readonly kind: 'school-rubric' | 'product-rubric'; readonly ref: AssessmentRevisionRef; readonly path?: string };
  readonly maximum: number | null; readonly missingEvidence: 'insufficient-evidence' | 'allow-qualitative';
  readonly kcLinks?: readonly AssessmentKcLink[]; readonly interaction?: AssessmentInteraction;
};
export type AssessmentItem = {
  readonly itemId: string; readonly promptRef?: AssessmentRevisionRef; readonly workRef?: AssessmentRevisionRef;
  readonly slots: readonly AnswerSlot[]; readonly criteria: readonly AssessmentCriterion[];
};
export type AssessmentRelease = { readonly releaseRef: AssessmentRevisionRef; readonly items: readonly AssessmentItem[] };

const answerKinds = ['numeric', 'text', 'attachment', 'trace', 'structured'] as const;

// Publication and submission use the same field grammar.
export function strictRecord(value: unknown, label: string, allowed: readonly string[]): Record<string, unknown> {
  if (!isStrictPlainObject(value) || Object.keys(value).some(k => !allowed.includes(k))) throw new Error(`${label}字段无效。`);
  return value;
}
function nonEmptyList(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || !value.length) throw new Error(`${label}必须是列表。`);
  return Array.from(value);
}
export function nonEmptyText(value: unknown, label: string): string {
  if (!storable(value) || !value.trim()) throw new Error(`${label}必须是非空文字。`);
  return value;
}
export function token(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(value)) throw new Error(`${label}无效。`);
  return value;
}
export function pointer(value: unknown): string {
  if (!storable(value) || !/^(?:\/(?:[^~/]|~0|~1)*)*$/.test(value)) throw new Error('作答或来源路径必须是 JSON Pointer。');
  return value;
}
export function revisionRef(value: unknown, label: string): AssessmentRevisionRef {
  const { id, rev } = strictRecord(value, label, ['id', 'rev']);
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) throw new Error(`${label}须有固定修订。`);
  return { id: factId(nonEmptyText(id, label)), rev: rev as Revision };
}

export function parseAssessmentJson(value: readonly unknown[] | Record<string, unknown>): readonly Json[] | JsonObject;
export function parseAssessmentJson(value: unknown): Json;
export function parseAssessmentJson(value: unknown): Json {
  return parseJson(value, new Set());
}

function parseJson(value: unknown, ancestors: Set<object>): Json {
  if (value === null || typeof value === 'boolean' || storable(value) || (typeof value === 'number' && Number.isFinite(value))) return value;
  if (!isStrictPlainObject(value) && !Array.isArray(value)) throw new Error('须提供可保存的 JSON 值。');
  if (ancestors.has(value)) throw new Error('JSON 值不能循环引用。');
  ancestors.add(value);
  const parsed = Array.isArray(value) ? Array.from(value, e => parseJson(e, ancestors))
    : Object.fromEntries(Object.entries(value).map(([k, e]) => {
      if (!storable(k)) throw new Error('JSON 字段名无效。');
      return [k, parseJson(e, ancestors)];
    }));
  ancestors.delete(value);
  return parsed;
}

function parseSlot(value: unknown): AnswerSlot {
  const { slotId, schemaVersion, fields } = strictRecord(value, '作答位', ['slotId', 'schemaVersion', 'fields']);
  return {
    slotId: token(slotId, '作答位标识'), schemaVersion: token(schemaVersion, '作答位 schema 版本'),
    fields: uniqueList(nonEmptyList(fields, '作答字段').map(entry => {
      const { path, kind, hostTextFallback } = strictRecord(entry, '作答字段', ['path', 'kind', 'hostTextFallback']);
      if (hostTextFallback !== undefined) {
        if (kind !== 'text' || typeof hostTextFallback !== 'boolean') throw new Error('仅文本字段可声明标准输入框。');
        return { path: pointer(path), kind, hostTextFallback } as const;
      }
      return { path: pointer(path), kind: choice(kind, answerKinds, '作答字段类型') };
    }), f => f.path, '作答字段路径'),
  };
}

export function parseAssessmentKcLinks(value: unknown): readonly AssessmentKcLink[] {
  const links = uniqueList(nonEmptyList(value, '知识点映射').map(entry => {
    const row = strictRecord(entry, '知识点映射', ['kcId', 'weight', 'role', 'source']);
    const weight = finiteNumber(row.weight, '知识点权重');
    if (weight <= 0 || weight > 1) throw new Error('知识点权重必须在 (0, 1] 之间。');
    return { kcId: factId(nonEmptyText(row.kcId, '知识点标识')), weight, role: choice(row.role, assessmentKcLinkRoles, '知识点角色'), source: choice(row.source, assessmentKcLinkSources, '知识点映射来源') };
  }), l => l.kcId, '知识点映射标识');
  if (Math.abs(links.reduce((sum, link) => sum + link.weight, 0) - 1) > 1e-6) throw new Error('同一评估标准的知识点权重之和必须等于 1。');
  return links;
}

export function assessmentSlots(responseSchema: unknown) {
  return uniqueList(nonEmptyList(responseSchema, '作答位').map(parseSlot), e => e.slotId, '作答位标识');
}

export function criterionInputs(value: unknown) {
  return uniqueList(nonEmptyList(value, '标准输入').map(entry => {
    const addr = strictRecord(entry, '标准输入', ['slotId', 'path']);
    return { slotId: token(addr.slotId, '作答位标识'), path: pointer(addr.path) };
  }), ({ slotId, path }) => JSON.stringify([slotId, path]), '标准输入');
}

function parseCriterion(value: unknown, slots: readonly AnswerSlot[]): AssessmentCriterion {
  const row = strictRecord(value, '评估标准', [
    'criterionId', 'inputs', 'evaluator', 'parameters', 'source', 'maximum', 'missingEvidence', 'kcLinks', 'interaction',
  ]);
  const criterionId = token(row.criterionId, '标准标识');
  const inputs = criterionInputs(row.inputs);
  if (inputs.some(({ slotId, path }) => !slots.find(s => s.slotId === slotId)?.fields.some(f => f.path === path))) {
    throw new Error(`标准 ${criterionId} 引用了未声明的作答位或路径。`);
  }
  const evaluator = strictRecord(row.evaluator, '判定器', ['id', 'version']);
  const source = strictRecord(row.source, '规则来源', ['kind', 'ref', 'path']);
  const maximum = row.maximum === null ? null : finiteNumber(row.maximum, '标准满分');
  if (maximum !== null && maximum <= 0) throw new Error('标准满分必须为正数，无分值标准须明确为 null。');
  return compact({
    criterionId, inputs, evaluator: { id: token(evaluator.id, '判定器标识'), version: token(evaluator.version, '判定器版本') },
    parameters: parseAssessmentJson(row.parameters),
    source: compact({ kind: choice(source.kind, ['school-rubric', 'product-rubric'] as const, '规则来源类型'), ref: revisionRef(source.ref, '规则来源'), path: opt(source.path, pointer) }),
    maximum, missingEvidence: choice(row.missingEvidence, ['insufficient-evidence', 'allow-qualitative'] as const, '缺证据政策'),
    kcLinks: opt(row.kcLinks, parseAssessmentKcLinks),
    interaction: opt(row.interaction, v => choice(v, assessmentInteractions, '知识点交互方式')),
  });
}

export function assessmentQuestionContract(responseSchema: unknown, assessmentContract: unknown) {
  const slots = assessmentSlots(responseSchema);
  const criteria = uniqueList(nonEmptyList(assessmentContract, '冻结评估标准').map(e => parseCriterion(e, slots)), e => e.criterionId, '标准标识');
  finiteNumber(criteria.reduce((total, e) => total + (e.maximum ?? 0), 0), '契约总分');
  return { slots, criteria };
}

export const bindQuestionAssessment = (responseSchema: unknown, assessmentContract: unknown, questionRef: AssessmentRevisionRef) =>
  assessmentQuestionContract(responseSchema, nonEmptyList(assessmentContract, '题目评估标准').map((entry, index) => {
    if (!isStrictPlainObject(entry) || Object.hasOwn(entry, 'source')) throw new Error('评分依据由系统绑定到固定题版。');
    return { ...entry, source: { kind: 'product-rubric', ref: questionRef, path: `/assessment_contract/${index}` } };
  }));

export function assessmentRelease(value: unknown): AssessmentRelease {
  const release = strictRecord(value, '发放契约', ['releaseRef', 'items']);
  const items = uniqueList(nonEmptyList(release.items, '发放题目').map(entry => {
    const item = strictRecord(entry, '发放题目', ['itemId', 'promptRef', 'workRef', 'slots', 'criteria']);
    return compact({
      itemId: token(item.itemId, '题目标识'),
      promptRef: opt(item.promptRef, v => revisionRef(v, '题面')),
      workRef: opt(item.workRef, v => revisionRef(v, '作品')),
      ...assessmentQuestionContract(item.slots, item.criteria),
    });
  }), item => item.itemId, '题目标识');
  finiteNumber(items.flatMap(item => item.criteria).reduce((total, e) => total + (e.maximum ?? 0), 0), '契约总分');
  return { releaseRef: revisionRef(release.releaseRef, '发放'), items };
}

export function assessmentPublicationInput(value: unknown, registered: readonly AssessmentEvaluatorRef[]): AssessmentRelease {
  const release = assessmentRelease(value);
  const bad = release.items.flatMap(i => i.criteria.map(c => ({ itemId: i.itemId, ...c })))
    .find(({ evaluator }) => !registered.some(e => e.id === evaluator.id && e.version === evaluator.version));
  if (bad) throw new Error(`题目 ${bad.itemId} 的标准 ${bad.criterionId} 使用了未注册的判定器 ${bad.evaluator.id}@${bad.evaluator.version}。`);
  return release;
}

export { selectionConstraintEvaluator, validateSelectionConstraint, matchesSelectionConstraint } from './selection-constraint.ts';
export {
  numericEquivalenceEvaluator, multiSchemeBestEvaluator, rangeConstraintEvaluator, extendedQuestionEvaluators,
  validateNumericEquivalence, evaluateNumericEquivalence, isNumericEquivalenceEvaluator,
  validateMultiSchemeBest, evaluateMultiSchemeBest,
  validateRangeConstraint, evaluateRangeConstraint, isExtendedQuestionEvaluator,
  validateExtendedQuestionCriterion, evaluateExtendedQuestionCriterion, type ExtendedEvaluationResult,
} from './question-evaluators.ts';
