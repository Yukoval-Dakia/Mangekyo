import { isFactUnavailable, type FactId, type Json, type JsonObject, type ReadContext, type Revision } from '@mangekyo/kernel';
import { formatQuestionPromptWithSharedMaterials } from '@mangekyo/module-content/views/asset-contract';
import { checkAssessmentPublication, type ReadVerifiedAssessmentPublicationEvidence } from './assessment-publication.ts';
import {
  assessmentRelease, assessmentResult, formalAssessmentValue, type FormalAssessmentValue,
  type AssessmentCriterion, type AssessmentCriterionOutcome, type AssessmentRelease,
  type AssessmentRevisionRef, type AssessmentSubmission,
} from './assessment-values.ts';
import { frozenWorkbookSubmission } from './question-assessment.ts';
import { assessWorkbookReceipt, parseWorkbookReply } from '../slots/workbook/evaluation.ts';
import formalAssessmentSlot from '../slots/workbook-formal-assessment.ts';
import { openAttachmentReader, recordParser, sameJsonValue, sameRevisionRef } from './validation.ts';
import { readWorkbookQuestionAttachments, type WorkbookAttachmentEvidence } from './workbook-attachments.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import {
  bankTextRubric, isWorkbookTextCriterion, workbookGradingConstraints, workbookTextEvaluator, type GradingConstraints,
} from './workbook-grading-rules.ts';
import { questionOf, releaseItemOf } from './workbook-read-helpers.ts';
import {
  independentlyAuthoredPaper, mayAssessItem, workbookAssessmentConsent, workbookAssessmentPurpose,
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, workbookRubricAssessmentVersion,
  type WorkbookAssessmentRequest, type WorkbookAttempt, type WorkbookDraft, type WorkbookPaper,
  type WorkbookRubricAssessment, type WorkbookRubricQuestion, type WorkbookAssessmentDestination,
} from './workbook-values.ts';

export { bankTextRubric, workbookGradingConstraints, workbookTextEvaluator };
export { sameRevisionRef as sameAssessmentRef } from './validation.ts';
export {
  currentWorkbookScore, formalItemOutcome, publicBankAssessment, scoredFormalOutcome,
  workbookAttemptUsage, workbookAttemptView, workbookMistakes, workbookSummary,
} from './workbook.ts';

export const workbookAssessmentPolicy = {
  slot: formalAssessmentSlot, deriver: 'activity/workbook-formal-assessment-v1', purpose: workbookAssessmentPurpose,
};
export const workbookBankAssessmentPolicy = { ...workbookAssessmentPolicy, deriver: 'activity/workbook-bank-assessment-v1' };
export const workbookAssessmentPolicyFor = (paper: WorkbookPaper) =>
  paper.questions.some(q => q.kind === 'bank') ? workbookBankAssessmentPolicy : workbookAssessmentPolicy;

export function checkWorkbookPublication(paper: WorkbookPaper, evidence?: ReadVerifiedAssessmentPublicationEvidence) {
  const release = paper.assessmentRelease;
  if (!release) return;
  const bank = new Set(paper.questions.filter(q => q.kind === 'bank').map(q => q.id));
  const items = release.items.filter(item => !bank.has(item.itemId));
  if (!items.length) return;
  return checkAssessmentPublication({ ...release, items }, [workbookTextEvaluator], evidence ?? (() => null));
}

export type WorkbookEvaluation = {
  outcome: AssessmentCriterionOutcome; constraints?: GradingConstraints;
  materialEvidence?: Record<string, { quote: string; materialQuote: string }>;
  receipt?: Omit<FormalAssessmentValue['receipts'][number], 'itemId' | 'criterionId'>;
};
export type FrozenWorkbookAssessmentInputs = {
  release: AssessmentRelease; submission: AssessmentSubmission;
  questions: Record<string, {
    prompt: string; rubric?: string; reference?: string; source?: { id: string; rev: Revision };
  }>;
  questionAttachments?: Record<string, readonly WorkbookAttachmentEvidence[]>;
  consent: boolean | string[]; independent?: boolean;
  assessmentDestination?: WorkbookAssessmentDestination;
};
type WorkbookAssessmentScope = {
  releaseRef: AssessmentRevisionRef; submissionRef: AssessmentRevisionRef; releaseEpoch: string; submissionEpoch: string;
};
export class AssessmentInputUnavailable extends Error {}

export function workbookAssessmentValue(
  release: AssessmentRelease, submission: AssessmentSubmission, evaluations: readonly WorkbookEvaluation[],
) {
  const result = assessmentResult(
    { releaseRef: release.releaseRef, submissionRef: submission.submissionRef, outcomes: evaluations.map(({ outcome }) => outcome) },
    release, submission,
  );
  const receipts = evaluations.flatMap(({ outcome, receipt }) =>
    receipt ? [{ itemId: outcome.itemId, criterionId: outcome.criterionId, ...receipt }] : [],
  );
  const formal = formalAssessmentValue(release, submission, result, receipts);
  for (const { outcome, constraints, materialEvidence } of evaluations) {
    if (!constraints?.criterionRef || !constraints.paragraphs || (outcome.state !== 'scored' && outcome.state !== 'qualitative')) continue;
    const criterion = formal.criteria.find(row => row.itemId === outcome.itemId && row.criterionId === outcome.criterionId);
    if (!criterion) throw new Error('原文引用找不到对应的评分标准。');
    criterion.materialAnchors = Object.entries(constraints.criterionRef).map(([criterionRef, ref]) => ({
      criterionRef, ...ref, ...materialEvidence?.[criterionRef],
      excerpt: constraints.paragraphs![ref.paragraphId]!.slice(...ref.charSpan),
    }));
  }
  return formal;
}

export function matchingRubricAssessment(
  attempt: WorkbookAttempt, question: WorkbookRubricQuestion, assessment: WorkbookRubricAssessment, attemptId: string,
): assessment is WorkbookRubricAssessment & { verdict: Exclude<WorkbookRubricAssessment['verdict'], 'pending'> } {
  const answer = attempt.answers[question.id];
  return (
    assessment.attemptId === attemptId && assessment.paperId === attempt.paperId && assessment.questionId === question.id &&
    assessment.verdict !== 'pending' && question.rubricVersion === assessment.rubricVersion && question.rubric === assessment.rubric &&
    typeof answer === 'string' && assessment.evidence.length > 0 && assessment.evidence.every(quote => answer.includes(quote))
  );
}

export function prepareWorkbookRelease(
  value: unknown, paperId: FactId, draft: WorkbookDraft, digest: (text: string) => string,
): AssessmentRelease {
  const row = recordParser(() => new Error('冻结发放格式无效。'))(value);
  const releaseRef = { id: paperId, rev: 1 as Revision };
  const release = assessmentRelease({ releaseRef, ...row });
  if (!sameRevisionRef(release.releaseRef, releaseRef)) throw new Error('冻结发放须引用本次保存的试卷修订。');
  const items = release.items.map(item => {
    const index = draft.questions.findIndex(({ id }) => id === item.itemId);
    const [question, slot] = [draft.questions[index], item.slots[0]];
    if (
      question?.kind !== 'rubric' || !sameRevisionRef(item.promptRef, releaseRef) || item.workRef || item.slots.length !== 1 ||
      slot?.fields.length !== 1 || !['text', 'attachment', 'trace'].includes(slot.fields[0]?.kind ?? '') || slot.fields[0]?.path !== ''
    ) throw new Error('该发放入口仅支持引用本卷题面的单文字、单轨迹或单附件作答位评分标准题。');
    const prompt = formatQuestionPromptWithSharedMaterials(question);
    if (item.criteria.length > 1) workbookGradingConstraints(item.criteria, prompt);
    const criteria = item.criteria.map(criterion => {
      const provided = criterion.parameters as JsonObject | null;
      const routeId = provided?.routeId;
      if (
        criterion.inputs.length !== 1 || !sameRevisionRef(criterion.source.ref, releaseRef) || criterion.source.kind !== 'product-rubric' ||
        criterion.source.path !== `/questions/${index}/rubric` || typeof routeId !== 'string' || !/^[a-zA-Z0-9_./:@-]{1,128}$/.test(routeId)
      ) throw new Error('评估标准须绑定本题的产品评分标准、唯一作答位及版本化评估路由。');
      const rules = { routeId, ...workbookGradingConstraints([criterion], prompt) };
      const parameters = { ...rules, promptSha256: digest(question.prompt), rubricSha256: digest(question.rubric) };
      if (!sameJsonValue(provided, rules) && !sameJsonValue(provided, parameters)) {
        throw new Error('评估参数与本次保存的题面或评分标准不匹配。');
      }
      return { ...criterion, parameters };
    });
    return { ...item, criteria };
  });
  return { ...release, items };
}

export const boundedWorkbookReply = (value: Json): Json => (parseWorkbookReply(value, true) as Json) ?? null;

export function workbookEvaluation(
  key: { itemId: string; criterionId: string }, criterion: AssessmentCriterion, answer: string, routeId: string,
  effect: { kind: 'unknown'; providerEffectId: string | null } | { kind: 'done'; result: Json },
  hasAttachments = false, constraints?: GradingConstraints,
): WorkbookEvaluation {
  if (effect.kind === 'unknown') {
    return {
      outcome: { ...key, state: 'failed', reason: '评估请求结果及费用待核对，已停止重发。' },
      ...(effect.providerEffectId ? { receipt: { effectId: effect.providerEffectId, routeId } } : {}),
    };
  }
  const receipt = effect.result as { providerEffectId: string; denied: boolean; result: unknown };
  return assessWorkbookReceipt(key, criterion, answer, routeId, receipt, hasAttachments, constraints);
}

async function readAssessmentAttempt(read: Pick<ReadContext, 'fact'>, scope: WorkbookAssessmentScope) {
  const attempt = await read.fact(scope.submissionRef.id, { mode: 'following' });
  if (attempt.type !== workbookAttemptType || !sameRevisionRef(attempt.ref, scope.submissionRef) || attempt.accessEpoch !== scope.submissionEpoch) {
    throw new AssessmentInputUnavailable();
  }
  return workbookAttempt(attempt.value);
}

export async function assertWorkbookAssessmentConsent(
  read: Pick<ReadContext, 'fact'>, scope: WorkbookAssessmentScope, itemId: string, automatic = false,
) {
  const { assessmentConsent } = await readAssessmentAttempt(read, scope);
  if (!(automatic && assessmentConsent === undefined) && !mayAssessItem(assessmentConsent, itemId)) throw new AssessmentInputUnavailable();
}

export async function readWorkbookAssessmentInputs(
  read: Pick<ReadContext, 'fact'>, scope: WorkbookAssessmentScope, unavailable: (error: unknown) => boolean = isFactUnavailable,
): Promise<FrozenWorkbookAssessmentInputs> {
  const { releaseRef, submissionRef } = scope;
  const attempt = await readAssessmentAttempt(read, scope);
  const paperFact = await read.fact(releaseRef.id, { mode: 'pinned', rev: releaseRef.rev });
  if (paperFact.type !== workbookPaperType || paperFact.accessEpoch !== scope.releaseEpoch) throw new AssessmentInputUnavailable();
  const paper = workbookPaper(paperFact.value);
  const release = paper.assessmentRelease;
  if (!release || !sameRevisionRef(release.releaseRef, releaseRef) || !sameJsonValue(release, attempt.paper.assessmentRelease) || attempt.paperId !== releaseRef.id) {
    throw new AssessmentInputUnavailable();
  }
  if (paper.questions.some(q => q.kind !== 'bank' && q.sharedMaterials?.length)) {
    try { await readFrozenWorkbookBank(read, paper); }
    catch { throw new AssessmentInputUnavailable(); }
  }
  const openAttachment = openAttachmentReader(read, unavailable);
  const byItem = new Map(release.items.map(item => [item.itemId, item]));
  const attachmentEntries: [string, readonly WorkbookAttachmentEvidence[]][] = [];
  for (const item of release.items) {
    const expected = attempt.questionAttachments?.[item.itemId];
    if (!expected?.length) continue;
    const verified = await readWorkbookQuestionAttachments(openAttachment, attempt, item.itemId);
    if (verified.length !== expected.length) throw new AssessmentInputUnavailable();
    attachmentEntries.push([item.itemId, verified.map(({ originalId, rev, url, mimeType }) => ({ originalId, rev, url, mimeType }))]);
  }
  return {
    release,
    submission: frozenWorkbookSubmission(release, submissionRef, attempt.answers, attempt.questionAttachments),
    questions: Object.fromEntries(paper.questions.flatMap(q => {
      const item = byItem.get(q.id);
      const criterion = item?.criteria.find(isWorkbookTextCriterion);
      const rubric = q.kind === 'bank' && item && criterion ? bankTextRubric(item, criterion) : q.kind === 'rubric' ? q.rubric : undefined;
      return item ? [[q.id, {
        prompt: formatQuestionPromptWithSharedMaterials(q),
        ...(rubric && { rubric }), ...(q.explanation && { reference: q.explanation }),
        ...(q.kind === 'bank' && { source: q.sourceQuestionRef }),
      }]] : [];
    })),
    ...(attachmentEntries.length ? { questionAttachments: Object.fromEntries(attachmentEntries) } : {}),
    independent: independentlyAuthoredPaper(paper) && independentlyAuthoredPaper(attempt.paper),
    consent: attempt.assessmentConsent === workbookAssessmentConsent ? true : (attempt.assessmentConsent ?? false),
    ...(attempt.assessmentDestination && { assessmentDestination: attempt.assessmentDestination }),
  };
}

export function legacyRubricInput(attempt: WorkbookAttempt, questionId: string) {
  const missing = (kind: 'automatic' | 'invalid', reason: string) => ({ state: 'unavailable' as const, kind, reason });
  if (releaseItemOf(attempt.paper, questionId)) return missing('automatic', '此题已经随交卷登记自动评估，请刷新作答查看状态。');
  const question = questionOf(attempt.paper, questionId);
  if (question?.kind !== 'rubric') return missing('invalid', '这道题没有可用的评分标准。');
  const answer = attempt.answers[question.id];
  return typeof answer === 'string' && answer.trim()
    ? { state: 'ready' as const, question, answer }
    : missing('invalid', '这次作答没有可供批改的文字。');
}

export const completedLegacyRubric = (input: {
  attemptId: FactId; paperId: FactId; question: WorkbookRubricQuestion; request: WorkbookAssessmentRequest; assessedAt: string;
  route: Pick<WorkbookRubricAssessment, 'providerBaseUrl' | 'requestedModel' | 'providerProtocol' | 'providerId'>;
  result: Pick<WorkbookRubricAssessment,
    'verdict' | 'score' | 'errorStage' | 'feedback' | 'evidence' | 'trace' | 'reportedModel' | 'critique' | 'checks'>;
}): WorkbookRubricAssessment => ({
  attemptId: input.attemptId, paperId: input.paperId, questionId: input.question.id,
  requestId: input.request.requestId, assessedAt: input.assessedAt, consent: input.request.consent,
  ...(input.request.publicSearchQuery ? { publicSearchQuery: input.request.publicSearchQuery } : {}),
  assessmentVersion: workbookRubricAssessmentVersion, rubricVersion: input.question.rubricVersion, rubric: input.question.rubric,
  ...input.route, ...input.result,
});
export const sameWorkbookDraft = (paper: WorkbookPaper, draft: Omit<WorkbookPaper, 'savedAt'>): boolean => {
  const { savedAt: _, ...savedDraft } = paper;
  return sameJsonValue(savedDraft, draft);
};
export const rubricAssessmentIdentity = (
  attemptId: FactId, question: Pick<WorkbookRubricQuestion, 'id' | 'rubricVersion' | 'rubric'>,
) =>
  ['workbook-rubric-assessment', attemptId, question.id, question.rubricVersion, question.rubric] as const;
