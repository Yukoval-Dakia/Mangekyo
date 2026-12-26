import type { WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { displayIntakeReview } from '@mangekyo/module-capture/views/intake-question-cards';
import { formalItemCriteriaV2 } from '@mangekyo/module-learner/views/evidence-slice-v2';
import type { FactId, FactRef, Revision, Tick } from '@mangekyo/kernel';
import { parseCodeTestSuiteRule, pythonTemplateSlotIds } from '@mangekyo/module-content/views/code-sandbox-contract';
import { questionTopologyInputs } from '@mangekyo/module-content/views/question-release';
import {
  formalItemErrorStage,
  type AssessmentErrorStage, type AssessmentRelease, type AssessmentResult,
  type AssessmentRevisionRef, type FormalAssessmentValue,
} from './assessment-values.ts';
import type { HelpTarget } from './help-exposure-values.ts';
import type { SourceRefV1 } from './source-values.ts';
import { sameRevisionRef } from './validation.ts';
import { itemFormalScore, questionOf, releaseItemOf } from './workbook-read-helpers.ts';
import type {
  WorkbookAttempt, WorkbookAttemptView, WorkbookExpected, WorkbookFeedback, WorkbookPaper,
  WorkbookQuestion, WorkbookQuestionView, WorkbookRubricAssessmentView, WorkbookSourceView, WorkbookSummary,
} from './workbook-values.ts';
import { mayNeedWorkbookModelReview } from './question-assessment.ts';
import { countsTowardWorkbookMastery } from './workbook-grading-rules.ts';
import { projectHelpExposure, type AdmittedHelpEvent } from './help-exposure.ts';

export type ReviewEntry = {
  attemptId?: string; occurredAt?: string;
  sourceRef?: { id: string; rev: number };
  conceptIds?: readonly string[];
  paperId: string; title: string; questionId: string; prompt: string;
  answer: string; answerKind?: 'photo'; expected: string; explanation: string | null;
  errorStage?: AssessmentErrorStage;
};
export type DiagnosisValue = { readonly state: 'available' | 'unavailable' | 'observed' | 'unknown' } & Record<string, unknown>;
export type WorkbookDiagnosisContext = {
  readonly independentItems?: ReadonlySet<string>;
  readonly imageCrop: DiagnosisValue; readonly conceptHistory: DiagnosisValue;
  readonly mastery: DiagnosisValue; readonly retention: DiagnosisValue;
};

const noDiagnosisContext: WorkbookDiagnosisContext = {
  imageCrop: { state: 'unavailable', reason: 'no-source-image' },
  conceptHistory: { state: 'unknown', reason: 'no-linked-concepts' },
  mastery: { state: 'unknown', reason: 'no-linked-concepts' },
  retention: { state: 'unknown', reason: 'no-linked-concepts' },
};

export function formatWorkbookExpected(expected: WorkbookExpected, labeled = false): string {
  if (expected.kind === 'exact') return expected.values.join(' / ');
  if (expected.kind === 'rubric') return labeled ? `评分标准：${expected.rubric}` : expected.rubric;
  const base = [expected.value, expected.unit].filter(x => x !== null).join(' ');
  return labeled ? `${base}（容差 ${expected.tolerance}）` : base;
}

export function workbookQuestionView(
  question: WorkbookQuestion, release?: AssessmentRelease, mount?: { readonly id: string; readonly rev: number },
): WorkbookQuestionView {
  const base = { id: question.id, prompt: question.prompt, ...(question.conceptIds?.length ? { conceptIds: question.conceptIds } : {}) };
  if (question.kind !== 'bank') {
    const inline = {
      ...base,
      ...(question.choice !== undefined && { choice: question.choice }),
      ...(question.sharedMaterials?.length ? { sharedMaterials: question.sharedMaterials } : {}),
      ...(question.sourceQuestionRef === undefined ? {} : { sourceQuestionRef: question.sourceQuestionRef }),
      ...(question.diagramOverlay ? { diagramOverlay: question.diagramOverlay } : {}),
      ...(question.intakeDiagram && mount
        ? { blocks: [{ kind: 'image', id: 'diagram', alt: '原卷图式', workbook: { ...mount, itemId: question.id } }] }
        : {}),
    };
    return question.kind === 'numeric'
      ? { ...inline, kind: 'numeric', unit: question.unit }
      : question.kind === 'exact'
        ? { ...inline, kind: 'exact', selfCheck: question.selfCheck }
        : { ...inline, kind: 'rubric', rubricVersion: question.rubricVersion };
  }
  const item = release?.items.find(({ itemId }) => itemId === question.id);
  if (!item) throw new Error('题库题项缺少作答位。');
  const codeCriterion = item.criteria.find(c => c.evaluator.id === 'code-test-suite' && c.evaluator.version === '1');
  const suite = codeCriterion && parseCodeTestSuiteRule(codeCriterion);
  const address = codeCriterion?.inputs[0];
  const codeSandbox =
    address && suite?.templateCode !== undefined
      ? { slotId: address.slotId, path: address.path, templateCode: suite.templateCode, slotIds: pythonTemplateSlotIds(suite.templateCode) }
      : (true as const);
  const topologyInputs = questionTopologyInputs(item.criteria, item.slots);
  return {
    ...base, kind: 'bank', selfCheck: false, sourceQuestionRef: question.sourceQuestionRef,
    responseSchema: item.slots, sharedMaterials: question.sharedMaterials,
    ...(question.verification.status === 'unverified_ai' ? { verificationStatus: 'unverified_ai' as const } : {}),
    ...(question.blocks ? { blocks: question.blocks } : {}),
    ...(item.criteria.some(mayNeedWorkbookModelReview) ? { requiresAssessmentConsent: true as const } : {}),
    ...(suite ? { codeSandbox, codeLanguage: suite.language } : {}),
    ...(topologyInputs.length ? { topologyInputs } : {}),
    ...(question.interaction === undefined ? {} : { interaction: question.interaction }),
  };
}

export const workbookQuestionsView = (paper: WorkbookPaper): WorkbookQuestionView[] =>
  paper.questions.map(q => workbookQuestionView(q, paper.assessmentRelease));
export const workbookCorrectCount = (feedback: readonly Pick<WorkbookFeedback, 'result'>[]): number =>
  feedback.filter(({ result }) => result === 'correct').length;
export const publicBankAssessment = (value: FormalAssessmentValue) => ({
  ...value,
  result: { ...value.result, outcomes: value.result.outcomes.map(outcome =>
    outcome.state === 'pending' && outcome.escalation
      ? { ...outcome, escalation: { reason: outcome.escalation.reason } }
      : outcome,
  ) },
  criteria: value.criteria.map(({ source, ...criterion }) => ({ ...criterion, source: { kind: source.kind, ref: source.ref } })),
});
export const scoredFormalOutcome = (
  paper: WorkbookPaper, itemId: string, outcomes: AssessmentResult['outcomes'],
): { earned: number; maximum: number } | undefined => {
  const criteria = releaseItemOf(paper, itemId)?.criteria;
  return criteria && itemFormalScore(criteria, outcomes, itemId, 'scored-only');
};

export function currentWorkbookScore(
  paper: WorkbookPaper, result: AssessmentResult | undefined,
  original: { earned: number; maximum: number } | null | undefined, appeals?: WorkbookAppealGrades,
) {
  if (!original || !appeals?.size) return original;
  let earned = original.earned;
  for (const [itemId, appeal] of appeals) {
    const previous = result && scoredFormalOutcome(paper, itemId, result.outcomes);
    if (!previous || appeal.score?.maximum !== previous.maximum) return null;
    earned += appeal.score.earned - previous.earned;
  }
  return { earned, maximum: original.maximum };
}

export function formalItemOutcome(
  paper: WorkbookPaper, itemId: string,
  formal?: { state: string; releaseRef: AssessmentRevisionRef; result?: AssessmentResult },
): { readonly result: 'correct' | 'incorrect' | 'partial' | 'unknown'; readonly scoreNorm?: number; readonly errorStage?: AssessmentErrorStage } | undefined {
  const release = paper.assessmentRelease;
  const item = releaseItemOf(paper, itemId);
  if (!release || !item || !formal?.result || !sameRevisionRef(release.releaseRef, formal.releaseRef)) return;
  // 整卷未齐时，仍按本题冻结的各项标准独立核验。
  if (formal.state !== 'complete' && formal.state !== 'incomplete') return;
  const criteria = item.criteria.filter(countsTowardWorkbookMastery);
  const projected = formalItemCriteriaV2(formal.result.outcomes.filter(o =>
    o.itemId === itemId && criteria.some(c => c.criterionId === o.criterionId)), criteria);
  return {
    result: projected.outcome,
    ...(projected.scoreNorm === null ? {} : { scoreNorm: projected.scoreNorm }),
    ...(projected.errorStage === undefined ? {} : { errorStage: projected.errorStage }),
  };
}

function formalVerdict(paper: WorkbookPaper, id: string, outcomes: AssessmentResult['outcomes']) {
  const criteria = releaseItemOf(paper, id)?.criteria;
  const outcome = criteria && formalItemCriteriaV2(outcomes, criteria).outcome;
  return outcome === 'unknown' ? undefined : outcome;
}

export function workbookAttemptView(
  id: string, attempt: WorkbookAttempt, assessments: WorkbookRubricAssessmentView[],
  formal?: AssessmentResult, appeals?: WorkbookAppealGrades,
): WorkbookAttemptView {
  const bank = new Set(attempt.paper.questions.filter(q => q.kind === 'bank').map(q => q.id));
  const byItem = Map.groupBy(formal?.outcomes ?? [], o => o.itemId);
  const selected = (id: string) => !attempt.focusIds || attempt.focusIds.includes(id);
  const feedback = attempt.feedback.filter(item => selected(item.questionId)).map(saved => {
    const item = !attempt.paper.materialId || bank.has(saved.questionId) ? saved : {
      ...saved,
      explanation: saved.explanation ? displayIntakeReview(saved.explanation, 'explanation') : saved.explanation,
      expected: saved.expected?.kind === 'rubric'
        ? { ...saved.expected, rubric: displayIntakeReview(saved.expected.rubric, 'rubric') } : saved.expected,
    };
    const appeal = appeals?.get(item.questionId);
    if (appeal) {
      const { errorStage: _stage, ...previous } = item;
      return { ...previous, result: appeal.verdict };
    }
    const outcomes = byItem.get(item.questionId) ?? [];
    const sandboxOutcome = outcomes.find(o => (o.state === 'scored' || o.state === 'partial') && o.sandboxResult !== undefined);
    const sandboxResult = sandboxOutcome && 'sandboxResult' in sandboxOutcome ? sandboxOutcome.sandboxResult : undefined;
    const sandbox = sandboxResult === undefined ? {} : { sandboxResult };
    if (item.result === 'unanswered') return { ...item, expected: null, explanation: null, ...sandbox };
    const formalStage = formalItemErrorStage(outcomes, item.questionId);
    const rubric = assessments.find(v => v.questionId === item.questionId);
    const rubricStage = rubric && (rubric.verdict === 'incorrect' || rubric.verdict === 'partial') ? rubric.errorStage : undefined;
    if (item.result !== 'pending' || !bank.has(item.questionId) || !formal) {
      const stage = item.result === 'correct' ? undefined : (formalStage ?? rubricStage);
      return { ...item, ...(stage ? { errorStage: stage } : {}), ...sandbox };
    }
    const result = formalVerdict(attempt.paper, item.questionId, outcomes);
    if (!result) return sandboxResult === undefined ? item : { ...item, ...sandbox };
    return { ...item, ...(result !== 'correct' && formalStage ? { errorStage: formalStage } : {}), result, ...sandbox };
  });
  const counted = new Set(feedback.filter(f =>
    ['correct', 'partial', 'incorrect'].includes(f.result) ||
    (f.result === 'unanswered' && releaseItemOf(attempt.paper, f.questionId)?.criteria.some(
      c => (c.maximum ?? 0) > 0 && c.evaluator.id !== 'code-test-suite',
    ))
  ).map(f => f.questionId));
  return {
    id, requestId: attempt.requestId, submittedAt: attempt.submittedAt, gradingVersion: attempt.gradingVersion,
    ...(attempt.effectiveDurationMs === undefined ? {} : { effectiveDurationMs: attempt.effectiveDurationMs }),
    ...(attempt.paperRev === undefined ? {} : { paperRev: attempt.paperRev }),
    ...(attempt.focusIds && { focusIds: attempt.focusIds }),
    ...(attempt.pacing === undefined ? {} : { pacing: attempt.pacing }),
    ...(attempt.process ? { process: attempt.process } : {}),
    answers: attempt.answers, feedback,
    assessments: assessments.filter(grade => selected(grade.questionId) && !appeals?.has(grade.questionId)),
    correctCount: workbookCorrectCount(feedback),
    total: attempt.paper.questions.filter(q => selected(q.id) && (
      appeals?.has(q.id) || (q.kind === 'bank' ? counted.has(q.id)
        : q.kind !== 'rubric' && (q.kind !== 'exact' || !q.selfCheck))
    )).length,
  };
}

export function workbookAttemptUsage(attempts: readonly { attempt: WorkbookAttempt }[]) {
  const grouped = new Map<string, { count: number; last: string }>();
  for (const { attempt } of attempts) {
    const prior = grouped.get(attempt.paperId);
    grouped.set(attempt.paperId, {
      count: (prior?.count ?? 0) + 1,
      last: !prior || attempt.submittedAt > prior.last ? attempt.submittedAt : prior.last,
    });
  }
  return grouped;
}

export const workbookSummary = (
  id: FactId, paper: WorkbookPaper, source: WorkbookSourceView | null, usage?: { count: number; last: string },
): WorkbookSummary => ({
  id, title: paper.title, questionCount: paper.questions.length, savedAt: paper.savedAt,
  sourceId: paper.materialId, sourceTitle: source?.title ?? null,
  attemptCount: usage?.count ?? 0, lastAttemptAt: usage?.last ?? null,
});

export function workbookMistakes(
  attempt: WorkbookAttempt, assessments: readonly WorkbookRubricAssessmentView[],
  seen: Set<string>, formal?: AssessmentResult, appeals?: WorkbookAppealGrades,
): ReviewEntry[] {
  const result: ReviewEntry[] = [];
  const byItem = Map.groupBy(formal?.outcomes ?? [], o => o.itemId);
  const grades = Map.groupBy(assessments, grade => grade.questionId);
  for (const f of attempt.feedback) {
    if (attempt.focusIds && !attempt.focusIds.includes(f.questionId)) continue;
    const outcomes = byItem.get(f.questionId) ?? [];
    const key = `${attempt.paperId}/${f.questionId}`;
    const grade = grades.get(f.questionId)?.[0];
    const projected = !grade && f.result === 'pending' && formal ? formalVerdict(attempt.paper, f.questionId, outcomes) : undefined;
    const appeal = appeals?.get(f.questionId);
    const verdict = appeal?.verdict ?? grade?.verdict ?? projected ?? f.result;
    if (['pending', 'unanswered', 'self-check'].includes(verdict) || seen.has(key)) continue;
    seen.add(key);
    if (verdict !== 'incorrect' && verdict !== 'partial') continue;
    const q = questionOf(attempt.paper, f.questionId);
    // 正式题库题只发布判定。冻结判规和逐项反馈不能作为错题本的参考答案。
    if (!q || (!f.expected && !appeal && !(q.kind === 'bank' && projected))) continue;
    const errorStage = appeal ? undefined : (grade?.errorStage ?? formalItemErrorStage(outcomes, f.questionId));
    const formalFeedback = outcomes.flatMap(o => 'feedback' in o && o.feedback ? [o.feedback] : []).join('\n') || null;
    const hasPhoto = (attempt.questionAttachments?.[f.questionId]?.length ?? 0) > 0;
    const photoOnly = f.answer === null && hasPhoto;
    result.push({
      paperId: attempt.paperId, title: attempt.paper.title, questionId: q.id, prompt: q.prompt,
      answer: photoOnly ? '照片作答' : String(f.answer),
      ...(photoOnly ? { answerKind: 'photo' as const } : {}),
      ...(q.sourceQuestionRef ? { sourceRef: { id: q.sourceQuestionRef.id, rev: q.sourceQuestionRef.rev } } : {}),
      ...(q.conceptIds?.length ? { conceptIds: q.conceptIds } : {}),
      expected: f.expected ? formatWorkbookExpected(f.expected) : '',
      explanation: appeal ? '按申诉复核结果判分。' : f.expected ? (grade?.feedback ?? formalFeedback ?? f.explanation) : null,
      ...(errorStage ? { errorStage } : {}),
    });
  }
  return result;
}

export function formalDiagnosisSummary(
  formal: { state: string; score?: { earned: number; maximum: number } | null; result?: AssessmentResult } | undefined,
  paper: WorkbookPaper, appeals?: WorkbookAppealGrades,
) {
  if (!formal) return paper.assessmentRelease ? { state: 'unavailable' as const } : undefined;
  const errorStages = (formal.result?.outcomes ?? []).flatMap(o =>
    !appeals?.has(o.itemId) && 'errorStage' in o && o.errorStage !== undefined ? [{ itemId: o.itemId, errorStage: o.errorStage }] : [],
  );
  return {
    state: formal.state, score: currentWorkbookScore(paper, formal.result, formal.score, appeals),
    ...(errorStages.length ? { errorStages } : {}),
  };
}

const diagnosisVerdicts = new Map([
  ['correct', '正确'], ['partial', '部分正确'], ['incorrect', '错误'],
  ['pending', '待判'], ['unanswered', '未作答'], ['self-check', '自行核对'],
]);

export function workbookDiagnosisView<Formal>(
  source: { id: string; rev: number; title: string; sourceRef: SourceRefV1 },
  attempt: WorkbookAttempt, paper: { id: FactId; rev: Revision },
  { ref, cutoff, targets, events }: { ref: FactRef; cutoff: Tick; targets: readonly HelpTarget[]; events: readonly AdmittedHelpEvent[] },
  assessments: readonly Pick<WorkbookRubricAssessmentView, 'questionId' | 'verdict' | 'score' | 'errorStage'>[],
  formalAssessment: Formal | undefined,
  feedback: readonly { questionId: string; result: string }[] = attempt.feedback,
  diagnosisContext: WorkbookDiagnosisContext = noDiagnosisContext,
) {
  const byQuestion = new Map(
    assessments.map(({ questionId, verdict, score, errorStage }) => [
      questionId,
      { verdict, ...(score ? { score } : {}), ...(errorStage && (verdict === 'incorrect' || verdict === 'partial') ? { errorStage } : {}) },
    ]),
  );
  const formalStages =
    formalAssessment && typeof formalAssessment === 'object'
      ? (formalAssessment as { errorStages?: readonly { itemId: string; errorStage: AssessmentErrorStage }[] }).errorStages
      : undefined;
  const verdicts = new Map(feedback.map(item => [item.questionId, item.result]));
  const questions = attempt.paper.questions.flatMap((question, index) => {
    const { id, prompt, kind } = question;
    if (attempt.focusIds && !attempt.focusIds.includes(id)) return [];
    const observed = projectHelpExposure({ submission: { ref, target: targets[index]!, cutoff }, events, coverage: null });
    const independent = observed.kind !== 'exposed' && diagnosisContext.independentItems?.has(id);
    const original = attempt.feedback[index]!.result;
    const assessment = byQuestion.get(id) ?? { verdict: verdicts.get(id) ?? original };
    const reviewed = byQuestion.has(id) || assessment.verdict !== original;
    const stage =
      'errorStage' in assessment
        ? assessment.errorStage
        : assessment.verdict !== 'correct' && assessment.verdict !== 'unanswered' && assessment.verdict !== 'self-check'
          ? formalItemErrorStage(formalStages, id)
          : undefined;
    return {
      id, prompt, answer: attempt.answers[id], answerRole: 'learner_submission', referenceAnswer: 'unavailable', kind,
      assessment: {
        ...assessment, ...(stage ? { errorStage: stage } : {}),
        verdictLabel: diagnosisVerdicts.get(assessment.verdict),
        source: reviewed ? 'review' : 'submission_feedback',
        sourceLabel: reviewed ? '后续批改记录' : '交卷时的反馈',
      },
      ...(kind === 'numeric' ? { unit: question.unit } : {}),
      independence: observed.kind === 'exposed' ? 'exposed' : independent ? 'independent' : 'unknown',
      help_exposure:
        observed.kind === 'exposed'
          ? { state: 'exposed', evidenceRefs: observed.evidenceRefs.map(({ id, rev }) => ({ id, rev })) }
          : independent ? { state: 'independent' }
          : { state: 'unknown', reason: observed.kind === 'unknown' ? observed.reason : 'incomplete-observation' },
    };
  });
  return {
    id: source.id, rev: source.rev, title: source.title, kind: 'attempt', lens: 'diagnose',
    sourceRef: source.sourceRef, submittedAt: attempt.submittedAt, frozenPaper: paper, questions,
    ...(formalAssessment ? { formalAssessment } : {}),
    image_crop: diagnosisContext.imageCrop, concept_history: diagnosisContext.conceptHistory,
    mastery: diagnosisContext.mastery, retention: diagnosisContext.retention,
    effective_duration_ms:
      attempt.effectiveDurationMs === undefined
        ? { state: 'unavailable' as const }
        : { state: 'observed', value: attempt.effectiveDurationMs, source: 'browser-focus-v1' },
  };
}
