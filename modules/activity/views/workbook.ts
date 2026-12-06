import type { WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import type { FactId, FactRef, Revision, Tick } from '@mangekyo/kernel';
import { parseCodeTestSuiteRule, pythonTemplateSlotIds } from '@mangekyo/module-content/views/code-sandbox-contract';
import { questionTopologyInputs } from '@mangekyo/module-content/views/question-release';
import {
  formalItemErrorStage,
  type AssessmentErrorStage,
  type AssessmentRelease,
  type AssessmentResult,
  type AssessmentRevisionRef,
  type FormalAssessmentValue,
} from './assessment-values.ts';
import type { HelpTarget } from '../help-exposure-values.ts';
import type { PracticeView } from '../practice-values.ts';
import type { SourceRefV1 } from '../source-values.ts';
import { sameRevisionRef, scoreReleaseItem, scoreToVerdict } from '../validation.ts';
import type {
  WorkbookAttempt,
  WorkbookAttemptView,
  WorkbookExpected,
  WorkbookFeedback,
  WorkbookPaper,
  WorkbookQuestion,
  WorkbookQuestionView,
  WorkbookRubricAssessmentView,
  WorkbookSourceView,
  WorkbookSummary,
} from './workbook-values.ts';
import { projectHelpExposure, type AdmittedHelpEvent } from './help-exposure.ts';

export type ReviewEntry = {
  paperId: string;
  title: string;
  questionId: string;
  prompt: string;
  answer: string;
  expected: string;
  explanation: string | null;
  errorStage?: AssessmentErrorStage;
};
export type DiagnosisValue = { readonly state: 'available' | 'unavailable' | 'observed' | 'unknown' } & Record<string, unknown>;
export type WorkbookDiagnosisContext = {
  readonly imageCrop: DiagnosisValue;
  readonly conceptHistory: DiagnosisValue;
  readonly mastery: DiagnosisValue;
  readonly retention: DiagnosisValue;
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
  question: WorkbookQuestion,
  release?: AssessmentRelease,
  mount?: { readonly id: string; readonly rev: number },
): WorkbookQuestionView {
  const base = { id: question.id, prompt: question.prompt };
  if (question.kind !== 'bank') {
    const inline = {
      ...base,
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
    ...base,
    kind: 'bank',
    selfCheck: false,
    sourceQuestionRef: question.sourceQuestionRef,
    responseSchema: item.slots,
    sharedMaterials: question.sharedMaterials,
    ...(question.blocks ? { blocks: question.blocks } : {}),
    ...(item.criteria.some(c => c.evaluator.id === 'workbook-text-rubric') ? { requiresAssessmentConsent: true as const } : {}),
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
  criteria: value.criteria.map(({ source, ...criterion }) => ({ ...criterion, source: { kind: source.kind, ref: source.ref } })),
});
export const scoredFormalOutcome = (
  paper: WorkbookPaper,
  itemId: string,
  outcomes: AssessmentResult['outcomes'],
): { earned: number; maximum: number } | undefined => {
  const criteria = paper.assessmentRelease?.items.find(item => item.itemId === itemId)?.criteria;
  return criteria ? scoreReleaseItem(criteria, outcomes, itemId, 'scored-only') : undefined;
};

export function currentWorkbookScore(
  paper: WorkbookPaper,
  result: AssessmentResult | undefined,
  original: { earned: number; maximum: number } | null | undefined,
  appeals?: WorkbookAppealGrades,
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
  paper: WorkbookPaper,
  itemId: string,
  formal?: { state: string; releaseRef: AssessmentRevisionRef; result?: AssessmentResult },
):
  | { readonly result: 'correct' | 'incorrect' | 'unknown'; readonly scoreNorm?: number; readonly errorStage?: AssessmentErrorStage }
  | undefined {
  const release = paper.assessmentRelease;
  if (
    !release ||
    !formal ||
    formal.state !== 'complete' ||
    !formal.result ||
    !sameRevisionRef(release.releaseRef, formal.releaseRef) ||
    !release.items.some(item => item.itemId === itemId)
  )
    return;
  const scored = scoredFormalOutcome(paper, itemId, formal.result.outcomes);
  if (!scored) return { result: 'unknown' };
  if (scored.maximum <= 0) return;
  if (scored.earned === scored.maximum) return { result: 'correct', scoreNorm: 1 };
  const stage = formalItemErrorStage(formal.result.outcomes, itemId);
  return { result: 'incorrect', scoreNorm: scored.earned / scored.maximum, ...(stage ? { errorStage: stage } : {}) };
}

export function workbookAttemptView(
  id: string,
  attempt: WorkbookAttempt,
  assessments: WorkbookRubricAssessmentView[],
  formal?: AssessmentResult,
  appeals?: WorkbookAppealGrades,
): WorkbookAttemptView {
  const bank = new Set(attempt.paper.questions.filter(q => q.kind === 'bank').map(q => q.id));
  const feedback = attempt.feedback.map(item => {
    const appeal = appeals?.get(item.questionId);
    if (appeal) {
      const { errorStage: _stage, ...previous } = item;
      return { ...previous, result: appeal.verdict };
    }
    const sandboxOutcome = formal?.outcomes.find(
      o => o.itemId === item.questionId && (o.state === 'scored' || o.state === 'partial') && o.sandboxResult !== undefined,
    );
    const sandbox =
      sandboxOutcome && 'sandboxResult' in sandboxOutcome && sandboxOutcome.sandboxResult !== undefined
        ? { sandboxResult: sandboxOutcome.sandboxResult }
        : {};
    if (item.result === 'unanswered') return { ...item, expected: null, explanation: null, ...sandbox };
    const formalStage = formalItemErrorStage(formal?.outcomes, item.questionId);
    const rubric = assessments.find(v => v.questionId === item.questionId);
    const rubricStage = rubric && (rubric.verdict === 'incorrect' || rubric.verdict === 'partial') ? rubric.errorStage : undefined;
    if (item.result !== 'pending' || !bank.has(item.questionId) || !formal) {
      const stage = item.result === 'correct' ? undefined : (formalStage ?? rubricStage);
      return { ...item, ...(stage ? { errorStage: stage } : {}), ...sandbox };
    }
    const criteria = attempt.paper.assessmentRelease?.items.find(({ itemId }) => itemId === item.questionId)?.criteria;
    const scored = criteria && scoreReleaseItem(criteria, formal.outcomes, item.questionId, 'all-scored');
    if (!scored) return Object.keys(sandbox).length ? { ...item, ...sandbox } : item;
    const result = scoreToVerdict(scored.earned, scored.maximum);
    return { ...item, ...(result !== 'correct' && formalStage ? { errorStage: formalStage } : {}), result, ...sandbox };
  });
  return {
    id,
    requestId: attempt.requestId,
    submittedAt: attempt.submittedAt,
    gradingVersion: attempt.gradingVersion,
    ...(attempt.effectiveDurationMs === undefined ? {} : { effectiveDurationMs: attempt.effectiveDurationMs }),
    ...(attempt.paperRev === undefined ? {} : { paperRev: attempt.paperRev }),
    ...(attempt.pacing === undefined ? {} : { pacing: attempt.pacing }),
    ...(attempt.preSubmitRevised ? { preSubmitRevised: true as const } : {}),
    answers: attempt.answers,
    feedback,
    assessments: assessments.filter(grade => !appeals?.has(grade.questionId)),
    correctCount: workbookCorrectCount(feedback),
    total: attempt.paper.questions.filter(
      q =>
        appeals?.has(q.id) ||
        (q.kind === 'bank'
          ? feedback.some(item => item.questionId === q.id && ['correct', 'partial', 'incorrect'].includes(item.result))
          : q.kind !== 'rubric' && (q.kind !== 'exact' || !q.selfCheck)),
    ).length,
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
  id: FactId,
  paper: WorkbookPaper,
  source: WorkbookSourceView | null,
  usage?: { count: number; last: string },
): WorkbookSummary => ({
  id,
  title: paper.title,
  questionCount: paper.questions.length,
  savedAt: paper.savedAt,
  sourceId: paper.materialId,
  sourceTitle: source?.title ?? null,
  attemptCount: usage?.count ?? 0,
  lastAttemptAt: usage?.last ?? null,
});

export function workbookMistakes(
  attempt: WorkbookAttempt,
  assessments: readonly WorkbookRubricAssessmentView[],
  seen: Set<string>,
  formal?: AssessmentResult,
  appeals?: WorkbookAppealGrades,
): ReviewEntry[] {
  const result: ReviewEntry[] = [];
  for (const f of attempt.feedback) {
    const key = `${attempt.paperId}/${f.questionId}`;
    const grade = assessments.find(v => v.questionId === f.questionId);
    const scored =
      !grade && f.result === 'pending' && formal ? scoredFormalOutcome(attempt.paper, f.questionId, formal.outcomes) : undefined;
    const formalVerdict = scored && scored.maximum > 0 ? scoreToVerdict(scored.earned, scored.maximum) : undefined;
    const appeal = appeals?.get(f.questionId);
    const verdict = appeal?.verdict ?? grade?.verdict ?? formalVerdict ?? f.result;
    if (verdict === 'pending' || verdict === 'unanswered' || verdict === 'self-check' || seen.has(key)) continue;
    seen.add(key);
    if (verdict !== 'incorrect' && verdict !== 'partial') continue;
    const q = attempt.paper.questions.find(item => item.id === f.questionId);
    if (!q || (!f.expected && !appeal)) continue;
    const errorStage = appeal ? undefined : (grade?.errorStage ?? formalItemErrorStage(formal?.outcomes, f.questionId));
    const formalFeedback =
      formal?.outcomes.flatMap(o => (o.itemId === f.questionId && 'feedback' in o && o.feedback ? [o.feedback] : [])).join('\n') || null;
    result.push({
      paperId: attempt.paperId,
      title: attempt.paper.title,
      questionId: q.id,
      prompt: q.prompt,
      answer: String(f.answer),
      expected: f.expected ? formatWorkbookExpected(f.expected) : '',
      explanation: appeal ? '按申诉复核结果判分。' : (grade?.feedback ?? formalFeedback ?? f.explanation),
      ...(errorStage ? { errorStage } : {}),
    });
  }
  return result;
}

export function ridingReview(practice: PracticeView): ReviewEntry[] {
  const entries = new Map<string, ReviewEntry>();
  for (const attempt of practice.history) {
    for (const feedback of attempt.feedback) {
      const question = attempt.paper.questions.find(q => q.id === feedback.questionId);
      if (!question || feedback.result === 'unanswered') continue;
      if (feedback.result === 'correct') entries.delete(question.id);
      else
        entries.set(question.id, {
          paperId: 'riding',
          title: attempt.paper.title,
          questionId: question.id,
          prompt: question.prompt,
          answer: String(feedback.answer),
          expected: `${feedback.expected} ${question.unit}`,
          explanation: feedback.explanation,
        });
    }
  }
  return [...entries.values()];
}

export function formalDiagnosisSummary(
  formal: { state: string; score?: { earned: number; maximum: number } | null; result?: AssessmentResult } | undefined,
  paper: WorkbookPaper,
  appeals?: WorkbookAppealGrades,
) {
  if (!formal) return paper.assessmentRelease ? { state: 'unavailable' as const } : undefined;
  const errorStages = (formal.result?.outcomes ?? []).flatMap(o =>
    !appeals?.has(o.itemId) && 'errorStage' in o && o.errorStage !== undefined ? [{ itemId: o.itemId, errorStage: o.errorStage }] : [],
  );
  return {
    state: formal.state,
    score: currentWorkbookScore(paper, formal.result, formal.score, appeals),
    ...(errorStages.length ? { errorStages } : {}),
  };
}

export function workbookDiagnosisView<Formal>(
  source: { id: string; rev: number; title: string; sourceRef: SourceRefV1 },
  attempt: WorkbookAttempt,
  paper: { id: FactId; rev: Revision },
  { ref, cutoff, targets, events }: { ref: FactRef; cutoff: Tick; targets: readonly HelpTarget[]; events: readonly AdmittedHelpEvent[] },
  assessments: readonly Pick<WorkbookRubricAssessmentView, 'questionId' | 'verdict' | 'score' | 'errorStage'>[],
  formalAssessment: Formal | undefined,
  feedback: readonly { result: string }[] = attempt.feedback,
  diagnosisContext: WorkbookDiagnosisContext = noDiagnosisContext,
) {
  const byQuestion = new Map(
    assessments.map(({ questionId, verdict, score, errorStage }) => [
      questionId,
      {
        verdict,
        ...(score ? { score } : {}),
        ...(errorStage && (verdict === 'incorrect' || verdict === 'partial') ? { errorStage } : {}),
      },
    ]),
  );
  const formalStages =
    formalAssessment && typeof formalAssessment === 'object'
      ? (formalAssessment as { errorStages?: readonly { itemId: string; errorStage: AssessmentErrorStage }[] }).errorStages
      : undefined;
  const questions = attempt.paper.questions.map((question, index) => {
    const { id, prompt, kind } = question;
    const observed = projectHelpExposure({ submission: { ref, target: targets[index]!, cutoff }, events, coverage: null });
    const assessment = byQuestion.get(id) ?? { verdict: feedback[index]!.result };
    const stage =
      'errorStage' in assessment
        ? assessment.errorStage
        : assessment.verdict !== 'correct' && assessment.verdict !== 'unanswered' && assessment.verdict !== 'self-check'
          ? formalItemErrorStage(formalStages, id)
          : undefined;
    return {
      id,
      prompt,
      answer: attempt.answers[id],
      kind,
      assessment: stage ? { ...assessment, errorStage: stage } : assessment,
      ...(kind === 'numeric' ? { unit: question.unit } : {}),
      independence: observed.kind === 'exposed' ? 'exposed' : 'unknown',
      help_exposure:
        observed.kind === 'exposed'
          ? { state: 'exposed', evidenceRefs: observed.evidenceRefs.map(({ id, rev }) => ({ id, rev })) }
          : { state: 'unknown', reason: observed.kind === 'unknown' ? observed.reason : 'incomplete-observation' },
    };
  });
  return {
    id: source.id,
    rev: source.rev,
    title: source.title,
    kind: 'attempt',
    lens: 'diagnose',
    sourceRef: source.sourceRef,
    frozenPaper: paper,
    questions,
    ...(formalAssessment ? { formalAssessment } : {}),
    image_crop: diagnosisContext.imageCrop,
    concept_history: diagnosisContext.conceptHistory,
    mastery: diagnosisContext.mastery,
    retention: diagnosisContext.retention,
    effective_duration_ms:
      attempt.effectiveDurationMs === undefined
        ? { state: 'unavailable' as const }
        : { state: 'observed', value: attempt.effectiveDurationMs, source: 'browser-focus-v1' },
  };
}
