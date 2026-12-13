import { isRecord } from '@mangekyo/kernel';
import { isAssessmentErrorStage, type AssessmentErrorStage, type AssessmentCriterion, type AssessmentRelease } from './assessment-values.ts';
import { isStorable, isValidScore, sameJsonValue } from './validation.ts';

export const workbookTextEvaluator = { id: 'workbook-text-rubric', version: '1' } as const;

export const gradingText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit && isStorable(value);

export type WorkbookCheck = {
  criterion: string; status: 'met' | 'unmet' | 'partial' | 'pending'; evidence: string; stepIndex?: number;
  quote?: string; reference?: string; earned?: number; possible?: number; stepRef?: string; errorStage?: AssessmentErrorStage;
};

/** 保留判定与原答摘录的对应关系。旧批改只保存了去重后的摘录，不能按数组下标配对。 */
export function workbookChecks(value: unknown): readonly WorkbookCheck[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 12) return;
  const checks: WorkbookCheck[] = [];
  for (const row of value) {
    if (!isRecord(row)) return;
    const { criterion = '', quote, evidence = quote ?? '', stepIndex, earned, maximum, possible, reference, stepRef, errorStage } = row;
    if (criterion !== '' && !gradingText(criterion, 100)) return;
    if (evidence !== '' && !gradingText(evidence, 500)) return;
    if (stepIndex !== undefined && (typeof stepIndex !== 'number' || !Number.isSafeInteger(stepIndex) || stepIndex < 0)) return;
    if (quote !== undefined && quote !== evidence) return;
    if (reference !== undefined && !gradingText(reference, 320)) return;
    if (stepRef !== undefined && !gradingText(stepRef, 100)) return;
    if (errorStage !== undefined && !isAssessmentErrorStage(errorStage)) return;
    const points = { earned, maximum: possible };
    if (possible !== undefined && !isValidScore(points)) return;
    const score = { earned, maximum };
    const status = row.status ?? row.state ?? (isValidScore(score) ? score.earned === score.maximum ? 'met' : 'unmet' : undefined);
    if (status !== 'met' && status !== 'unmet' && status !== 'partial' && status !== 'pending') return;
    if (isValidScore(points) && ((status === 'met' && points.earned !== points.maximum) ||
        (status === 'unmet' && points.earned !== 0))) return;
    checks.push({
      criterion, evidence, status, ...(stepIndex === undefined ? {} : { stepIndex }),
      ...(typeof quote === 'string' && { quote }), ...(reference !== undefined && { reference }),
      ...(stepRef !== undefined && { stepRef }), ...(errorStage !== undefined && { errorStage }),
      ...(isValidScore(points) && { earned: points.earned, possible: points.maximum }),
    });
  }
  return checks;
}

type CriterionRef = { paragraphId: string; charSpan: [number, number] };
export type GradingConstraints = {
  moduleScope?: string;
  requiredActor?: string;
  criterionRef?: Record<string, CriterionRef>;
  paragraphs?: Record<string, string>;
};

export function workbookGradingConstraints(criteria: readonly AssessmentCriterion[], prompt: string): GradingConstraints {
  const constraints: GradingConstraints = {};
  const refs = new Map<string, CriterionRef>();
  const passages = new Map<string, string>();
  function bindReference(id: string, ref: unknown, paragraphs: Record<string, unknown>) {
    if (!gradingText(id, 100) || !isRecord(ref) || !gradingText(ref.paragraphId, 100) ||
        !Array.isArray(ref.charSpan) || ref.charSpan.length !== 2) throw new Error('原文引用无效。');
    const { paragraphId, charSpan: [start, end] } = ref;
    const passage = paragraphs[paragraphId];
    const prior = refs.get(id);
    if (!gradingText(passage, 16_000) || !prompt.includes(passage) ||
        typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || start >= end || end > passage.length || !passage.slice(start, end).trim() ||
        (passages.get(paragraphId) ?? passage) !== passage || (prior && !sameJsonValue(prior, ref))) {
      throw new Error('评分项与本卷原文范围不匹配。');
    }
    refs.set(id, { paragraphId, charSpan: [start, end] });
    passages.set(paragraphId, passage);
  }
  for (const { parameters } of criteria) {
    if (!isRecord(parameters)) continue;
    for (const key of ['moduleScope', 'requiredActor'] as const) {
      const value = parameters[key];
      if (value === undefined) continue;
      if (!gradingText(value, 100) || (constraints[key] !== undefined && constraints[key] !== value)) {
        throw new Error('同题评分标准的模块或主体要求无效或冲突。');
      }
      constraints[key] = value;
    }
    const { criterionRef, paragraphs } = parameters;
    if (criterionRef === undefined && paragraphs === undefined) continue;
    if (!isRecord(criterionRef) || !isRecord(paragraphs)) throw new Error('评分项须绑定原文段落。');
    for (const [id, ref] of Object.entries(criterionRef)) bindReference(id, ref, paragraphs);
  }
  if (!refs.size) return constraints;
  return { ...constraints, criterionRef: Object.fromEntries(refs), paragraphs: Object.fromEntries(passages) };
}

export const isWorkbookTextCriterion = ({ evaluator }: Pick<AssessmentCriterion, 'evaluator'>) =>
  sameJsonValue(evaluator, workbookTextEvaluator);

export function bankTextRubric(item: AssessmentRelease['items'][number], criterion: AssessmentCriterion): string {
  const [input] = criterion.inputs;
  const field = item.slots.find(slot => slot.slotId === input?.slotId)?.fields.find(value => value.path === input?.path);
  const parameters = criterion.parameters;
  if (criterion.inputs.length !== 1 || field?.kind !== 'text' || !isRecord(parameters) ||
      !gradingText(parameters.rubric, 8000) || typeof parameters.routeId !== 'string' ||
      !/^[a-zA-Z0-9_./:@-]{1,128}$/.test(parameters.routeId)) {
    throw new Error('题库主观题须绑定文字作答位、量规与评阅路由。');
  }
  return parameters.rubric;
}

export function countsTowardWorkbookMastery(criterion: AssessmentCriterion) {
  return criterion.evaluator.id !== 'state-predicate' || criterion.evaluator.version !== '1' ||
    !isRecord(criterion.parameters) || criterion.parameters.masteryWeightMode !== 'formative-only';
}
