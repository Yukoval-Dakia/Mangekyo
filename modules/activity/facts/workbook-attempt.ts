import { defineFact, factId } from '@mangekyo/kernel';
import { numericAnswerRational } from '@mangekyo/module-content/views/parse';
import { parseEnum } from '../views/validation.ts';
import {
  checkWorkbookAttachmentsBasis, checkWorkbookQuestionAttachments, parseWorkbookAttemptBasis, parseWorkbookQuestionAttachments,
} from '../views/workbook-attachments.ts';
import {
  checkWorkbookPacingItems, workbookAttemptType, workbookGradingVersion, workbookRequestId, workbookRubricGradingVersion,
} from '../views/workbook-reference-values.ts';
import type { WorkbookAnswer, WorkbookAttempt, WorkbookExpected, WorkbookQuestion } from '../views/workbook-values.ts';
import paperFact from './workbook-paper.ts';
import { feedbackResults, isRubricVersion, optionalText, record, text, timestamp } from './workbook/fields.ts';
import { assessmentConsent, assessmentDestination, workbookPacingFields } from './workbook/submission.ts';

function parsedAnswer(question: WorkbookQuestion, value: unknown, index: number): WorkbookAnswer {
  if (value === null || (question.kind !== 'numeric' && typeof value === 'string')) return value;
  if (question.kind !== 'numeric' || (typeof value !== 'number' && typeof value !== 'string') || !numericAnswerRational(value)) {
    throw new Error(`第 ${index + 1} 题归档答案无效。`);
  }
  return value === 0 ? 0 : value;
}

function storedExpected(question: WorkbookQuestion, value: unknown, index: number): WorkbookExpected | null {
  if (question.kind === 'bank') {
    if (value !== null) throw new Error('题库的私有规则保存在冻结评估契约中。');
    return null;
  }
  const row = record(value);
  if (question.kind === 'numeric' && row.kind === 'numeric' && typeof row.value === 'number' && Number.isFinite(row.value) &&
      typeof row.tolerance === 'number' && Number.isFinite(row.tolerance) && row.tolerance >= 0) {
    return { kind: 'numeric', value: row.value, tolerance: row.tolerance, unit: optionalText(row.unit, `第 ${index + 1} 题归档单位`, 40) };
  }
  if (row.kind === 'exact' && Array.isArray(row.values) && row.values.length) {
    return { kind: 'exact', values: row.values.map((e, i) => text(e, `第 ${index + 1} 题第 ${i + 1} 条参考答案`, question.sourceQuestionRef ? 4000 : 500)) };
  }
  if (row.kind === 'rubric' && typeof row.rubric === 'string' && isRubricVersion(row.rubricVersion)) {
    return { kind: 'rubric', rubric: text(row.rubric, `第 ${index + 1} 题归档评分标准`, 8000), rubricVersion: row.rubricVersion };
  }
  throw new Error(`第 ${index + 1} 题归档参考答案无效。`);
}

function workbookAttempt(input: unknown): WorkbookAttempt {
  const row = record(input);
  const pap = paperFact.schema.parse(row.paper);
  const paperId = factId(String(row.paperId));
  const requestId = workbookRequestId(row.requestId);
  const submittedAt = timestamp(row.submittedAt, '提交时间');
  if (row.gradingVersion !== workbookGradingVersion && row.gradingVersion !== workbookRubricGradingVersion) throw new Error('这份作答的判分版本不被识别。');
  const storedAnswers = record(row.answers);
  const storedKeys = new Set(Object.keys(storedAnswers));
  if (storedKeys.size !== pap.questions.length || !pap.questions.every(q => storedKeys.has(q.id))) throw new Error('归档作答与试卷不匹配。');
  const answers = Object.fromEntries(
    pap.questions.map((q, i) => [q.id, parsedAnswer(q, storedAnswers[q.id] ?? null, i)] as const),
  );
  const questionAttachments = parseWorkbookQuestionAttachments(row.questionAttachments);
  const basis = parseWorkbookAttemptBasis(row.basis);
  const pacing = workbookPacingFields(row);
  checkWorkbookPacingItems(pap, pacing.pacing, pacing.focusIds);
  const selected = pacing.focusIds ? new Set(pacing.focusIds) : storedKeys;
  if (pacing.focusIds && pap.questions.some(q => !selected.has(q.id) && answers[q.id] !== null))
    throw new Error('归档作答超出了重做范围。');
  checkWorkbookQuestionAttachments(selected, questionAttachments);
  checkWorkbookAttachmentsBasis(questionAttachments, basis);
  if (!Array.isArray(row.feedback) || row.feedback.length !== pap.questions.length) throw new Error('归档反馈与题目不匹配。');
  const questionsById = new Map(pap.questions.map(q => [q.id, q]));
  const feedbackById = new Map<string, WorkbookAttempt['feedback'][number]>();
  row.feedback.forEach((entry, index) => {
    const item = record(entry);
    if (typeof item.questionId !== 'string') throw new Error('归档反馈缺少题目标识。');
    const question = questionsById.get(item.questionId);
    if (!question) throw new Error('归档反馈与题目不匹配。');
    const result = parseEnum(item.result, feedbackResults, () => new Error('归档反馈结果无效。'));
    const stored = answers[question.id]!;
    const answer = item.answer === stored ? stored : parsedAnswer(question, item.answer, index);
    const hasAttachment = (questionAttachments?.[question.id]?.length ?? 0) > 0;
    const answered = answer !== null || hasAttachment;
    if (answer !== stored || answered !== (result !== 'unanswered')) throw new Error('归档反馈与作答不匹配。');
    if (question.kind === 'exact' && question.selfCheck && answered && result !== 'self-check') throw new Error('归档自评题不应被系统判分。');
    if (answered && (question.kind === 'rubric' || question.kind === 'bank') && result !== 'pending') throw new Error('归档评分标准题应保持待评估。');
    const automatic = question.kind === 'numeric' || (question.kind === 'exact' && !question.selfCheck);
    const invalidAutoResult = result === 'self-check' || result === 'partial' || (result === 'pending' && answer !== null);
    if (automatic && invalidAutoResult) throw new Error('归档反馈结果无效。');
    if (feedbackById.has(item.questionId)) throw new Error('归档反馈题目重复。');
    feedbackById.set(item.questionId, {
      questionId: item.questionId, result, answer, expected: storedExpected(question, item.expected, index),
      explanation: optionalText(item.explanation, `第 ${index + 1} 题归档解析`, 4000),
    });
  });
  const process = row.process;
  const seen = new Set<string>();
  if (process !== undefined && (!Array.isArray(process) || !process.length || !process.every(event => {
    if (event?.kind !== 'revision' || !selected.has(event.itemId) || seen.has(event.itemId)) return false;
    seen.add(event.itemId);
    return true;
  }))) throw new Error('作答过程与题位不匹配。');
  return {
    paperId, requestId, submittedAt, gradingVersion: row.gradingVersion, paper: pap, answers,
    ...(questionAttachments ? { questionAttachments } : {}), ...(basis ? { basis } : {}),
    feedback: pap.questions.map(q => feedbackById.get(q.id)!), ...pacing,
    ...assessmentConsent(row.assessmentConsent, pacing.focusIds),
    ...assessmentDestination(row.assessmentDestination),
    ...(process ? { process: Array.from(seen, itemId => ({ kind: 'revision' as const, itemId })) } : {}),
  };
}

export default defineFact({ type: workbookAttemptType, schema: { parse: workbookAttempt } });
