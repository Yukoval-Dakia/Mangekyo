import type { FactId, Json, Revision } from '@mangekyo/kernel';
import {
  evaluateExtendedQuestionCriterion, evaluateNumericEquivalence, matchesSelectionConstraint,
  isNumericEquivalenceEvaluator, validateExtendedQuestionCriterion, validateSelectionConstraint,
} from '@mangekyo/module-content/views/assessment';
import { codeTestSuiteEvaluator, validateCodeTestSuiteCriterion } from '@mangekyo/module-content/views/code-sandbox-contract';
import { bestFrozenMatch, frozenAnswerSets, localQuestionMethod } from '../slots/workbook/question-scoring.ts';
import {
  assessmentSubmission, type AssessmentAnswerValue, type AssessmentCriterion, type AssessmentCriterionOutcome,
  type AssessmentRelease, type AssessmentRevisionRef, type AssessmentSubmission,
} from './assessment-values.ts';
import { optionalRecord, sameJsonValue, tryOr } from './validation.ts';
import { bankTextRubric } from './workbook-grading-rules.ts';
import type { WorkbookAnswer } from './workbook-values.ts';

type Item = AssessmentRelease['items'][number];
const emptySelection = { kind: 'structured', value: { kind: 'selection', ids: [] } } as const;
export const isCodeTestSuiteCriterion = (c: AssessmentCriterion) => sameJsonValue(c.evaluator, codeTestSuiteEvaluator);
export const isLocalQuestionCriterion = (c: Pick<AssessmentCriterion, 'evaluator'>) => localQuestionMethod(c) !== undefined;
const answerAddress = (item: Item, slot: NonNullable<Item['slots'][number]>, value: AssessmentAnswerValue) =>
  ({ itemId: item.itemId, slotId: slot.slotId, schemaVersion: slot.schemaVersion, path: '', value });

export function validateBankItem(item: Item, releaseRef: AssessmentRevisionRef) {
  if (bankTextRubric(item)) return;
  for (const criterion of item.criteria) {
    const method = localQuestionMethod(criterion);
    if (!method) throw new Error('题库评估方法当前不可用。');
    if (method === 'selection') {
      if (criterion.inputs.some(i => !item.slots.find(s => s.slotId === i.slotId)?.fields.some(f => f.path === i.path && f.kind === 'structured'))) throw new Error('选择约束须绑定结构化字段。');
      validateSelectionConstraint(criterion);
    } else if (method === 'extended') validateExtendedQuestionCriterion(criterion, item.slots);
    else if (method === 'code') validateCodeTestSuiteCriterion(criterion, item.slots);
    else frozenAnswerSets(item, criterion, releaseRef);
  }
}

export const criterionAnswers = (item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission) =>
  criterion.inputs.map(({ slotId, path }) => submission.answers.find(a => a.itemId === item.itemId && a.slotId === slotId && a.path === path)?.value);

export function resolveCriterionEvidence(item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission):
  | { readonly ready: false; readonly outcome: AssessmentCriterionOutcome }
  | { readonly ready: true; readonly key: { itemId: string; criterionId: string }; readonly answers: AssessmentAnswerValue[]; readonly evidence: AssessmentCriterion['inputs'] } {
  const key = { itemId: item.itemId, criterionId: criterion.criterionId };
  const answers = criterionAnswers(item, criterion, submission);
  const evidence = criterion.inputs.filter((_, i) => answers[i] !== undefined);
  if (!evidence.length) return { ready: false, outcome: { ...key, state: 'unsubmitted', reason: '未交此标准的作答。' } };
  if (evidence.length !== answers.length) return { ready: false, outcome: { ...key, state: 'partial', evidence, reason: '此标准仍缺部分作答。' } };
  return { ready: true, key, answers: answers as AssessmentAnswerValue[], evidence };
}

export function evaluateBankCriterion(item: Item, criterion: AssessmentCriterion, submission: AssessmentSubmission): AssessmentCriterionOutcome {
  const resolved = resolveCriterionEvidence(item, criterion, submission);
  if (!resolved.ready) return resolved.outcome;
  const { key, answers: complete, evidence } = resolved;
  if (isNumericEquivalenceEvaluator(criterion.evaluator)) {
    const { earned, grader_audit } = evaluateNumericEquivalence(criterion, complete);
    return { ...key, state: 'scored', earned, evidence, ...(grader_audit ? { grader_audit } : {}) };
  }
  let proportion: number;
  try {
    const method = localQuestionMethod(criterion);
    proportion = method === 'selection' ? Number(matchesSelectionConstraint(criterion, complete))
      : method === 'extended' ? evaluateExtendedQuestionCriterion(criterion, complete)
      : bestFrozenMatch(item, criterion, submission.releaseRef, complete);
  } catch (error) {
    if (criterion.evaluator.id === 'topology-equivalence' && error instanceof RangeError) return { ...key, state: 'ungradable', reason: '电路拓扑超出确定性验算预算。' };
    throw error;
  }
  return { ...key, state: 'scored', earned: criterion.maximum! * proportion, evidence };
}

function parseTraceSteps(raw: string): readonly { readonly step: string; readonly value?: Json }[] {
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
  const submission = assessmentSubmission({
    releaseRef: release.releaseRef, submissionRef,
    answers: release.items.flatMap(item => {
      const answer = answers[item.itemId];
      const slot = item.slots[0]!;
      const fieldKind = slot.fields[0]?.kind;
      const local = item.criteria.every(isLocalQuestionCriterion);
      if (!local && fieldKind === 'attachment') {
        const primary = questionAttachments?.[item.itemId]?.[0];
        return primary ? [answerAddress(item, slot, { kind: 'attachment', ref: { id: primary.originalId, rev: primary.rev } })] : [];
      }
      if (typeof answer !== 'string') return [];
      if (answer.length > 16_000) throw new Error('自动评估作答过长。');
      if (local) return bankAnswers(item, answer);
      return [answerAddress(item, slot, fieldKind === 'trace' ? { kind: 'trace', steps: parseTraceSteps(answer) } : { kind: 'text', value: answer })];
    }),
  }, release);
  for (const item of release.items) {
    for (const criterion of item.criteria.filter(c => localQuestionMethod(c) === 'selection')) {
      const inputs = criterionAnswers(item, criterion, submission);
      if (inputs.some(v => v !== undefined)) matchesSelectionConstraint(criterion, inputs.map(v => v ?? emptySelection));
    }
  }
  return submission;
}
