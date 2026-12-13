import type { FactId, Json, Revision } from '@mangekyo/kernel';
import {
  evaluateExtendedQuestionCriterion, matchesSelectionConstraint,
  isExtendedQuestionEvaluator, selectionConstraintEvaluator,
  validateExtendedQuestionCriterion, validateSelectionConstraint,
} from '@mangekyo/module-content/views/assessment';
import { codeTestSuiteEvaluator, validateCodeTestSuiteCriterion } from '@mangekyo/module-content/views/code-sandbox-contract';
import { fitsAssessmentAnswerBudget } from '@mangekyo/module-content/views/assessment-budget';
import {
  geometryVectorConstraintEvaluator, evaluateGeometryVectorConstraint, validateGeometryVectorConstraint,
} from '@mangekyo/module-content/views/geometry-vector-constraint';
import {
  setOrderRelationEvaluator, evaluateSetOrderRelation, validateSetOrderRelation,
} from '@mangekyo/module-content/views/set-order-relation';
import {
  statePredicateEvaluator, evaluateStatePredicate, validateStatePredicate,
} from '@mangekyo/module-content/views/state-predicate';
import {
  symbolicEquivalenceEvaluator, evaluateSymbolicEquivalence, validateSymbolicEquivalence,
} from '@mangekyo/module-content/views/symbolic-equivalence';
import { bestFrozenMatch, frozenAnswerSets, frozenValueEvaluator } from '../slots/workbook/question-scoring.ts';
import {
  assessmentSubmission, type AssessmentAnswerValue, type AssessmentCriterion, type AssessmentCriterionOutcome,
  type AssessmentRelease, type AssessmentRevisionRef, type AssessmentSubmission,
} from './assessment-values.ts';
import { optionalRecord, sameJsonValue, tryOr } from './validation.ts';
import { diagnosticRules, matchDiagnostic } from './assessment-diagnostics.ts';
import { bankTextRubric, isWorkbookTextCriterion } from './workbook-grading-rules.ts';
import type { WorkbookAnswer } from './workbook-values.ts';

type Item = AssessmentRelease['items'][number];
const emptySelection = { kind: 'structured', value: { kind: 'selection', ids: [] } } as const;
export const isCodeTestSuiteCriterion = (c: AssessmentCriterion) => sameJsonValue(c.evaluator, codeTestSuiteEvaluator);
export const isLocalQuestionCriterion = (c: Pick<AssessmentCriterion, 'evaluator'>) => localQuestionMethod(c) !== undefined;
const answerAddress = (item: Item, slot: NonNullable<Item['slots'][number]>, value: AssessmentAnswerValue) =>
  ({ itemId: item.itemId, slotId: slot.slotId, schemaVersion: slot.schemaVersion, path: '', value });

const composable = new Map<string, { validate: typeof validateSetOrderRelation; evaluate: typeof evaluateSetOrderRelation }>([
  [geometryVectorConstraintEvaluator.id, { validate: validateGeometryVectorConstraint, evaluate: evaluateGeometryVectorConstraint }],
  [setOrderRelationEvaluator.id, { validate: validateSetOrderRelation, evaluate: evaluateSetOrderRelation }],
  [statePredicateEvaluator.id, { validate: validateStatePredicate, evaluate: evaluateStatePredicate }],
  [symbolicEquivalenceEvaluator.id, { validate: validateSymbolicEquivalence, evaluate: evaluateSymbolicEquivalence }],
]);

function localQuestionMethod({ evaluator }: Pick<AssessmentCriterion, 'evaluator'>) {
  if (sameJsonValue(evaluator, selectionConstraintEvaluator)) return 'selection';
  if (sameJsonValue(evaluator, frozenValueEvaluator)) return 'frozen';
  if (evaluator.version === '1' && composable.has(evaluator.id)) return 'composable';
  if (isExtendedQuestionEvaluator(evaluator)) return 'extended';
  return sameJsonValue(evaluator, codeTestSuiteEvaluator) ? 'code' : undefined;
}

export function validateBankItem(item: Item, releaseRef: AssessmentRevisionRef) {
  if (!item.criteria.length || item.criteria.length > 16) throw new Error('题库题需要 1–16 条评估标准。');
  for (const criterion of item.criteria) {
    diagnosticRules(criterion);
    if (isWorkbookTextCriterion(criterion)) {
      bankTextRubric(item, criterion);
      continue;
    }
    const method = localQuestionMethod(criterion);
    if (!method) throw new Error('题库评估方法当前不可用。');
    if (method === 'selection') {
      if (criterion.inputs.some(i => !item.slots.find(s => s.slotId === i.slotId)?.fields
        .some(f => f.path === i.path && f.kind === 'structured'))) throw new Error('选择约束须绑定结构化字段。');
      validateSelectionConstraint(criterion);
    } else if (method === 'composable') composable.get(criterion.evaluator.id)!.validate(criterion, item.slots);
    else if (method === 'extended') validateExtendedQuestionCriterion(criterion, item.slots);
    else if (method === 'code') validateCodeTestSuiteCriterion(criterion, item.slots);
    else frozenAnswerSets(item, criterion, releaseRef);
  }
}

export const criterionAnswers = (item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission) =>
  criterion.inputs.map(({ slotId, path }) => submission.answers.find(a => a.itemId === item.itemId && a.slotId === slotId && a.path === path)?.value);

// Preserve the submitted draft for replay, but never let a closed-form review rely on client-computed state.
export function workbookReviewAnswers(item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission) {
  const closedForm = criterion.evaluator.id === statePredicateEvaluator.id &&
    optionalRecord(criterion.parameters)?.mode === 'inputs-only';
  return submission.answers.filter(row => row.itemId === item.itemId).map(row => {
    if (!closedForm || row.value.kind !== 'structured') return row;
    if (!criterion.inputs.some(input => input.slotId === row.slotId && input.path === row.path)) return row;
    const inputs = optionalRecord(row.value.value)?.inputs ?? null;
    return { ...row, value: { kind: 'structured' as const, value: { kind: 'sim-snapshot', inputs } } };
  });
}

export function resolveCriterionEvidence(item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission):
  | { readonly ready: false; readonly outcome: AssessmentCriterionOutcome }
  | { readonly ready: true; readonly key: { itemId: string; criterionId: string }; readonly answers: AssessmentAnswerValue[]; readonly evidence: AssessmentCriterion['inputs'] } {
  const key = { itemId: item.itemId, criterionId: criterion.criterionId };
  if (submission.overBudgetItems?.includes(item.itemId) ||
      !tryOr(() => fitsAssessmentAnswerBudget(submission.answers.filter(answer => answer.itemId === item.itemId)))) {
    return { ready: false, outcome: { ...key, state: 'ungradable', reason: '作答超出单槽位或单题载荷预算。' } };
  }
  const answers = criterionAnswers(item, criterion, submission);
  const evidence = criterion.inputs.filter((_, i) => answers[i] !== undefined);
  if (!evidence.length) return { ready: false, outcome: { ...key, state: 'unsubmitted', reason: '未交此标准的作答。' } };
  if (evidence.length !== answers.length) return { ready: false, outcome: { ...key, state: 'partial', evidence, reason: '此标准仍缺部分作答。' } };
  return { ready: true, key, answers: answers as AssessmentAnswerValue[], evidence };
}

export function mayNeedWorkbookModelReview(criterion: AssessmentCriterion) {
  return isWorkbookTextCriterion(criterion) ||
    (criterion.evaluator.id !== 'topology-equivalence' && isExtendedQuestionEvaluator(criterion.evaluator)) ||
    [geometryVectorConstraintEvaluator.id, statePredicateEvaluator.id, symbolicEquivalenceEvaluator.id].some(
      id => criterion.evaluator.id === id && criterion.evaluator.version === '1',
    );
}

export function workbookCriterionReview(criterion: AssessmentCriterion, outcome?: AssessmentCriterionOutcome) {
  if (isWorkbookTextCriterion(criterion)) return { kind: 'rubric' as const };
  if (outcome?.criterionId === criterion.criterionId && outcome.state === 'pending' && outcome.escalation) {
    return { kind: 'fast-pass' as const, escalation: outcome.escalation };
  }
  return undefined;
}

export function evaluateBankCriterion(item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission): AssessmentCriterionOutcome {
  const resolved = resolveCriterionEvidence(item, criterion, submission);
  if (!resolved.ready) return resolved.outcome;
  const { key, answers: complete, evidence } = resolved;
  try {
    const rules = diagnosticRules(criterion);
    const score = (earned: number, grader_audit?: Extract<AssessmentCriterionOutcome, { state: 'scored' }>['grader_audit']) =>
      ({
        ...key, state: 'scored' as const, earned, evidence, ...(grader_audit ? { grader_audit } : {}),
        ...(earned < criterion.maximum! ? matchDiagnostic(rules, complete) : {}),
      });
    const method = localQuestionMethod(criterion);
    const escalate = (): AssessmentCriterionOutcome => {
      const diagnostic = matchDiagnostic(rules, complete);
      return { ...key, state: 'pending', reason: '需要进一步复核作答。',
        escalation: { reason: 'fast-pass-miss', ...(diagnostic ? { diagnostic } : {}) } };
    };
    if (method === 'extended') {
      const result = evaluateExtendedQuestionCriterion(criterion, complete);
      if (result.state === 'escalate') return escalate();
      if (result.state === 'ungradable') return { ...key, ...result };
      return score(result.earned, result.grader_audit);
    }
    if (method === 'composable') {
      const result = composable.get(criterion.evaluator.id)!.evaluate(criterion, complete);
      if (result.state === 'escalate') return escalate();
      if (result.state === 'ungradable') return { ...key, ...result };
      const maximum = criterion.maximum!;
      const earned = maximum * result.proportion;
      const matched = result.formalMatch;
      if (matched === undefined || optionalRecord(criterion.parameters)?.formalExpected === undefined) return score(earned);
      return score(earned, { matched, proportion: Number(matched), earned: matched ? maximum : 0, precisionMismatches: [] });
    }
    if (criterion.maximum === null || !method || method === 'code') throw new Error('确定性判题规则无效。');
    const proportion = method === 'selection' ? Number(matchesSelectionConstraint(criterion, complete))
      : bestFrozenMatch(item, criterion, submission.releaseRef, complete);
    return score(criterion.maximum * proportion);
  } catch {
    return { ...key, state: 'ungradable', reason: '作答或判定规则无效，或超出确定性验算预算。' };
  }
}

export function parseTraceSteps(raw: string): readonly { readonly step: string; readonly value?: Json }[] {
  const toStep = (entry: unknown) => typeof entry === 'string' ? { step: entry } : entry as { step: string; value?: Json };
  const parsed = tryOr(() => JSON.parse(raw));
  if (Array.isArray(parsed)) {
    const wrapped = parsed.length === 1 ? optionalRecord(optionalRecord(parsed[0])?.value) : undefined;
    return (wrapped?.kind === 'trace' && Array.isArray(wrapped.steps) ? wrapped.steps : parsed).map(toStep);
  }
  return raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(step => ({ step }));
}

function bankAnswers(item: Item, raw: string) {
  const [first] = item.slots;
  const [field] = first!.fields;
  if (item.slots.length === 1 && first!.fields.length === 1 && field?.path === '') {
    if (field.kind === 'text') return [answerAddress(item, first!, { kind: 'text', value: raw })];
    if (field.kind === 'trace') return [answerAddress(item, first!, { kind: 'trace', steps: parseTraceSteps(raw) })];
  }
  const inputs = tryOr(() => JSON.parse(raw));
  if (inputs === undefined) throw new Error('结构化作答须为 JSON 列表。');
  if (!Array.isArray(inputs) || !inputs.length) throw new Error('结构化作答须为非空 JSON 列表。');
  return inputs.map(input => {
    const row = optionalRecord(input);
    if (!row || Object.keys(row).some(k => k !== 'slotId' && k !== 'path' && k !== 'value')) throw new Error('作答字段只接受 slotId、path 和 value。');
    return { ...row, itemId: item.itemId, schemaVersion: item.slots.find(s => s.slotId === row.slotId)?.schemaVersion };
  });
}

export function frozenWorkbookSubmission(
  release: AssessmentRelease, submissionRef: AssessmentRevisionRef, answers: Record<string, WorkbookAnswer>,
  questionAttachments?: Record<string, readonly { originalId: FactId; rev: Revision }[]>,
) {
  const overBudgetItems: string[] = [];
  const rawAnswers = release.items.flatMap(item => {
    const answer = answers[item.itemId];
    const slot = item.slots[0]!;
    const fieldKind = slot.fields[0]?.kind;
    const bank = item.criteria.some(c => isLocalQuestionCriterion(c) ||
      (isWorkbookTextCriterion(c) && typeof optionalRecord(c.parameters)?.rubric === 'string'));
    if (typeof answer === 'string' && answer.length > 64 * 1024) {
      overBudgetItems.push(item.itemId);
      return [];
    }
    if (!bank && fieldKind === 'attachment') {
      const primary = questionAttachments?.[item.itemId]?.[0];
      return primary ? [answerAddress(item, slot, { kind: 'attachment', ref: { id: primary.originalId, rev: primary.rev } })] : [];
    }
    if (typeof answer !== 'string') return [];
    if (bank) return bankAnswers(item, answer);
    return [answerAddress(item, slot, fieldKind === 'trace' ? { kind: 'trace', steps: parseTraceSteps(answer) }
      : { kind: 'text', value: answer })];
  });
  const submission = assessmentSubmission({
    releaseRef: release.releaseRef, submissionRef,
    answers: rawAnswers, ...(overBudgetItems.length ? { overBudgetItems } : {}),
  }, release);
  for (const item of release.items) {
    for (const criterion of item.criteria.filter(c => localQuestionMethod(c) === 'selection')) {
      const inputs = criterionAnswers(item, criterion, submission);
      if (inputs.some(v => v !== undefined)) matchesSelectionConstraint(criterion, inputs.map(v => v ?? emptySelection));
    }
  }
  return submission;
}
