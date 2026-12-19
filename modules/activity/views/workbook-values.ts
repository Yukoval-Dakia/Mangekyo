import {
  factId, isJson, type FactId, type FactRevisionBasis, type FactSnapshot, type Json, type JsonObject, type ReadContext, type Revision,
} from '@mangekyo/kernel';
import type { IntakeChoice, IntakeWorkbookDiagram } from '@mangekyo/module-capture/views/intake-question-cards';
import type { TextbookBasis } from '@mangekyo/module-content/views/asset-contract';
import { numericAnswerRational } from '@mangekyo/module-content/views/parse';
import type { QuestionTopologyInput } from '@mangekyo/module-content/views/question-release';
import { workbookAnswerResult } from '../facts/workbook/answers.ts';
import attemptFact from '../facts/workbook-attempt.ts';
import paperFact from '../facts/workbook-paper.ts';
import {
  assessmentVerdicts, type feedbackResults, isQuestionId, isRawAnswer, isRubricVersion, maxQuestions, optionalText, record, text, timestamp,
} from '../facts/workbook/fields.ts';
import { draftQuestion, paperHeader, type WorkbookDiagramOverlay } from '../facts/workbook/questions.ts';
import {
  assessmentConsent, assessmentDestination, workbookPacingFields, workbookPreSubmitRevisions
} from '../facts/workbook/submission.ts';
import {
  isAssessmentErrorStage, openCritiqueValue, type AssessmentErrorStage, type AssessmentRelease, type OpenCritique,
} from './assessment-values.ts';
import { isValidScore, openFactOrNull, optionalRecord, parseEnum, recordAt, sameJsonValue, tryOr } from './validation.ts';
import { workbookChecks, type WorkbookCheck } from './workbook-grading-rules.ts';
import {
  checkWorkbookQuestionAttachments, parseWorkbookQuestionAttachments,
  type WorkbookQuestionAttachments, type WorkbookQuestionAttachmentViews,
} from './workbook-attachments.ts';
import {
  independentlyAuthoredPaper, optionalConceptIds, sourceQuestionRef, workbookAssessmentConsent,
  workbookAttemptType, workbookPaperType, workbookRequestId,
} from './workbook-reference-values.ts';

export {
  checkWorkbookPacingItems, independentlyAuthoredPaper, mayAssessItem, normalizeExactWorkbookAnswer,
  sharedMaterialWitnesses, sourceQuestionRef, workbookAssessmentConsent, workbookAttemptType, workbookGradingVersion,
  workbookPaperType, workbookRequestId, workbookRubricGradingVersion, workbookRubricVersion,
} from './workbook-reference-values.ts';
export { workbookCorrectCount, workbookQuestionsView, workbookQuestionView } from './workbook.ts';
export { sameJsonValue as sameWorkbookJson } from './validation.ts';

export class WorkbookSourceMismatch extends Error {}
export class WorkbookRevisionMismatch extends Error {}
export const workbookResearchPurpose = 'background-research';
export const setWorkbookResearchUse = 'activity.setWorkbookResearchUse';
export const workbookRubricAssessmentType = 'activity.workbookRubricAssessment';
export const workbookFormalAssessmentType = 'activity.workbookFormalAssessment';
export const saveWorkbookPaperCommand = 'activity.saveWorkbookPaper';
export const submitWorkbookAttemptCommand = 'activity.submitWorkbookAttempt';
export const workbookRubricAssessmentVersion = 'workbook-rubric-assessment-v1';
export const workbookAssessmentPurpose = 'workbook-assessment';

export type WorkbookSourceQuestionRef = { readonly id: string; readonly rev: Revision };
type WorkbookQuestionCore = {
  id: string; prompt: string; explanation: string | null; sourceQuestionRef?: WorkbookSourceQuestionRef;
  sharedMaterials?: readonly JsonObject[]; conceptIds?: readonly FactId[];
};
export type InlineWorkbookQuestionCore = WorkbookQuestionCore & {
  choice?: IntakeChoice | null; intakeBasis?: readonly TextbookBasis[];
  diagramOverlay?: WorkbookDiagramOverlay; intakeDiagram?: IntakeWorkbookDiagram;
};
export type WorkbookRubricQuestion = InlineWorkbookQuestionCore & { kind: 'rubric'; rubric: string; rubricVersion: string };
export type WorkbookBankQuestion = WorkbookQuestionCore & {
  kind: 'bank'; sourceQuestionRef: WorkbookSourceQuestionRef; sourceAccessEpoch: string; interaction?: JsonObject;
  blocks?: readonly JsonObject[]; sharedMaterials: readonly JsonObject[];
  sourceBasis: readonly TextbookBasis[]; verification: JsonObject; explanation: null;
};
export type WorkbookQuestion =
  | (InlineWorkbookQuestionCore & { kind: 'numeric'; answer: number; tolerance: number; unit: string | null })
  | (InlineWorkbookQuestionCore & { kind: 'exact'; answers: string[]; selfCheck: boolean })
  | WorkbookRubricQuestion | WorkbookBankQuestion;
export type WorkbookPaper = {
  title: string; materialId: string | null; savedAt: string; questions: WorkbookQuestion[];
  assessmentRelease?: AssessmentRelease
};
export type WorkbookDraft = Omit<WorkbookPaper, 'savedAt' | 'assessmentRelease'>;
export type WorkbookAnswer = number | string | null;
export type WorkbookExpected =
  | { kind: 'numeric'; value: number; tolerance: number; unit: string | null }
  | { kind: 'exact'; values: string[] }
  | { kind: 'rubric'; rubric: string; rubricVersion: string };
export type WorkbookFeedback = {
  questionId: string; result: (typeof feedbackResults)[number]; answer: WorkbookAnswer;
  expected: WorkbookExpected; explanation: string | null
};
type WorkbookAttemptFeedback = Omit<WorkbookFeedback, 'expected'> & { expected: WorkbookExpected | null; errorStage?: WorkbookErrorStage };
type WorkbookPacingV1 = {
  version: 1;
  items: ({ questionId: string; effectiveDurationMs: number } &
    ({ skipped: false; returned: false } | { skipped: true; returned: boolean }))[];
};
type WorkbookAttemptMeta = {
  /** Explicit practice selection on paperRev. Absence means the entire paper, even for sparse answers. */
  focusIds?: string[];
  paperRev?: Revision; pacing?: WorkbookPacingV1; requestId: string; submittedAt: string; effectiveDurationMs?: number
};
export type WorkbookAssessmentDestination = {
  providerId: string; baseUrl: string; model: string; protocol: string; accountRevision: string;
};
type WorkbookAttemptShared = WorkbookAttemptMeta & {
  assessmentDestination?: WorkbookAssessmentDestination;
  paperId: string; questionAttachments?: WorkbookQuestionAttachments; assessmentConsent?: typeof workbookAssessmentConsent | string[];
};
export type WorkbookAttempt = WorkbookAttemptShared & {
  gradingVersion: string; paper: WorkbookPaper; answers: Record<string, WorkbookAnswer>;
  basis?: readonly FactRevisionBasis[]; feedback: WorkbookAttemptFeedback[];
  process?: readonly { kind: 'revision'; itemId: string }[];
};
export type WorkbookAttemptRequest = WorkbookAttemptShared & {
  answers: Record<string, string | readonly Json[] | null>;
  preSubmitRevisions?: readonly {
    readonly draftRequestId: string; readonly paperRev: Revision; readonly itemId: string;
    readonly originalAnswer: string | readonly Json[] | null
  }[];
};
type InlineQuestionView = Pick<
  InlineWorkbookQuestionCore, 'id' | 'prompt' | 'sourceQuestionRef' | 'sharedMaterials' | 'diagramOverlay' | 'conceptIds' | 'choice'
> & { readonly blocks?: readonly JsonObject[] };
export type WorkbookQuestionView =
  | (InlineQuestionView & { kind: 'numeric'; unit: string | null })
  | (InlineQuestionView & { kind: 'exact'; selfCheck: boolean })
  | (InlineQuestionView & { kind: 'rubric'; rubricVersion: string })
  | {
    id: string; kind: 'bank'; prompt: string; selfCheck: false; sourceQuestionRef: WorkbookSourceQuestionRef;
    conceptIds?: readonly FactId[];
    verificationStatus?: 'unverified_ai';
    responseSchema: AssessmentRelease['items'][number]['slots']; sharedMaterials: readonly JsonObject[];
    blocks?: readonly JsonObject[]; topologyInputs?: readonly QuestionTopologyInput[]; interaction?: JsonObject;
    requiresAssessmentConsent?: true; codeLanguage?: string;
    codeSandbox?: true | {
      readonly slotId: string; readonly path: string; readonly templateCode: string; readonly slotIds: readonly string[]
    };
  };
export type WorkbookSourceView = { id: string; title: string | null; available: boolean };
export type WorkbookSummary = {
  id: string; title: string; questionCount: number; savedAt: string; sourceId: string | null;
  sourceTitle: string | null; attemptCount: number; lastAttemptAt: string | null;
};
export type WorkbookCorrectionSummary = {
  readonly id: string; readonly correctedAnswer?: WorkbookAnswer; readonly verdict?: (typeof feedbackResults)[number];
  readonly note?: string; readonly correctedAt: string;
};
export type WorkbookAttemptView = WorkbookAttemptMeta & {
  readonly stepVerdicts?: Readonly<Record<string, readonly import('./derivation-ecf.ts').StepVerdict[]>>;
  id: string; rev?: Revision; correctionItemIds?: string[]; correctedItemIds?: string[];
  corrections?: Record<string, WorkbookCorrectionSummary>; gradingVersion: string;
  answers: Record<string, WorkbookAnswer>; questionAttachments?: WorkbookQuestionAttachmentViews; feedback: WorkbookAttemptFeedback[];
  assessments: WorkbookRubricAssessmentView[]; correctCount: number; total: number; process?: WorkbookAttempt['process'];
};
export type WorkbookAssessmentVerdict = (typeof assessmentVerdicts)[number];
export type WorkbookErrorStage = AssessmentErrorStage;
export type WorkbookRubricAssessment = {
  attemptId: string; paperId: string; questionId: string; requestId: string; assessedAt: string;
  assessmentVersion: string; consent?: typeof workbookAssessmentConsent; publicSearchQuery?: string;
  rubricVersion: string; rubric: string; providerBaseUrl: string; requestedModel?: string; providerId?: string;
  providerProtocol?: string; verdict: WorkbookAssessmentVerdict; score?: { earned: number; maximum: number };
  critique?: OpenCritique;
  checks?: readonly WorkbookCheck[];
  errorStage?: WorkbookErrorStage; feedback: string; evidence: string[]; trace: string[]; reportedModel?: string;
};
export type WorkbookRubricAssessmentView = WorkbookRubricAssessment & { id: string };
export type WorkbookAssessmentRequest = Pick<
  WorkbookRubricAssessment, 'requestId' | 'questionId' | 'publicSearchQuery' | 'providerBaseUrl'
> & { consent: typeof workbookAssessmentConsent };
export type WorkbookDetail = {
  id: string; revision?: Revision; pacingVersion?: 1; sealedPractice?: true; title: string; savedAt: string;
  source: WorkbookSourceView | null; questions: WorkbookQuestionView[]; attempts: WorkbookAttemptView[];
};

export const workbookPaper = paperFact.schema.parse;
export const workbookAttempt = attemptFact.schema.parse;
export function isWorkbookBankReference(value: unknown): value is Record<string, unknown> {
  const row = optionalRecord(value);
  return Boolean(row && Object.hasOwn(row, 'sourceQuestionRef') &&
    Object.keys(row).every(key => key === 'sourceQuestionRef' || key === 'conceptIds'));
}
export function workbookBankReference(value: unknown) {
  if (!isWorkbookBankReference(value)) return;
  const ref = sourceQuestionRef(value.sourceQuestionRef);
  if (!ref) throw new Error('题库题项缺少来源题版。');
  return { ref, conceptIds: optionalConceptIds(value.conceptIds, '题库题项') };
}
export const isStandaloneWorkbookPaper = (value: unknown): boolean => {
  const paper = tryOr(() => workbookPaper(value));
  return Boolean(paper && !paper.assessmentRelease && independentlyAuthoredPaper(paper));
};

export function workbookDraft(input: unknown, bank?: ReadonlyMap<number, WorkbookBankQuestion>): WorkbookDraft {
  const row = record(input);
  const header = paperHeader(row);
  const { questions } = row;
  if (!Array.isArray(questions) || !questions.length || questions.length > maxQuestions) {
    throw new Error('一份试卷需要 1 到 100 道题。');
  }
  return { ...header, questions: questions.map((q, i) => bank?.get(i) ?? draftQuestion(record(q), i)) };
}

export function workbookAttemptRequest(input: unknown, mounted?: { paperId: FactId; submittedAt: string }): WorkbookAttemptRequest {
  const row = record(input);
  const answers = record(row.answers);
  const given: WorkbookAttemptRequest['answers'] = {};
  for (const [key, value] of Object.entries(answers)) {
    if (!isRawAnswer(value)) throw new Error('作答内容无效。');
    given[key] = value;
  }
  const questionAttachments = parseWorkbookQuestionAttachments(row.questionAttachments);
  const timing = workbookPacingFields(row);
  const revisions = workbookPreSubmitRevisions(row.preSubmitRevisions);
  if (timing.focusIds) {
    const selected = new Set(timing.focusIds);
    checkWorkbookQuestionAttachments(selected, questionAttachments);
    if (Object.keys(answers).some(id => !selected.has(id)) ||
        revisions.preSubmitRevisions?.some(r => !selected.has(r.itemId)))
      throw new Error('交卷内容超出了本次重做范围。');
  }
  return {
    paperId: mounted?.paperId ?? factId(String(row.paperId)), requestId: workbookRequestId(row.requestId),
    submittedAt: timestamp(mounted?.submittedAt ?? row.submittedAt, '提交时间'), answers: given,
    ...(questionAttachments ? { questionAttachments } : {}),
    ...timing, ...assessmentConsent(row.assessmentConsent, timing.focusIds),
    ...assessmentDestination(row.assessmentDestination), ...revisions,
  };
}

export function workbookAssessmentRequest(input: unknown): WorkbookAssessmentRequest {
  const row = record(input);
  if (row.consent !== workbookAssessmentConsent) throw new Error('请先确认后再开始批改。');
  if (!isQuestionId(row.questionId)) throw new Error('题目标识无效。');
  return {
    requestId: workbookRequestId(row.requestId), questionId: row.questionId, consent: workbookAssessmentConsent,
    ...(row.publicSearchQuery ? { publicSearchQuery: text(row.publicSearchQuery, '公开检索词', 400) } : {}),
    providerBaseUrl: text(row.providerBaseUrl, '模型端点', 2000),
  };
}

export type WorkbookCritiqueRecheckRequest = {
  requestId: string; questionId: string; checkId: string; revisedAnswer: string; providerBaseUrl: string;
  consent: typeof workbookAssessmentConsent;
};
export function workbookCritiqueRecheckRequest(input: unknown): WorkbookCritiqueRecheckRequest {
  const row = record(input);
  if (row.consent !== workbookAssessmentConsent) throw new Error('请明确同意本次单点复核。');
  if (!isQuestionId(row.questionId)) throw new Error('题目标识无效。');
  return {
    requestId: workbookRequestId(row.requestId), questionId: row.questionId, consent: workbookAssessmentConsent,
    checkId: text(row.checkId, '核查标识', 100), revisedAnswer: text(row.revisedAnswer, '修改后的原稿句段', 16_000),
    providerBaseUrl: text(row.providerBaseUrl, '模型端点', 2000),
  };
}

/** 数据驱动的开放作答双轨核查定义：由题面评分标准中的声明行给出，0 行学科硬编码。 */
export function workbookCritiqueDefinition(rubric: string) {
  const verifiableChecks: { checkId: string; label: string }[] = [];
  const ungradableDimensions: string[] = [];
  for (const rawLine of rubric.split(/\r?\n/)) {
    const line = rawLine.trim();
    const check = /^@check\s+([A-Za-z0-9_][A-Za-z0-9_.:-]{0,63})\s*\|\s*(.+)$/.exec(line);
    if (check) {
      if (verifiableChecks.some(entry => entry.checkId === check[1])) throw new Error('可核验硬核查标识重复。');
      verifiableChecks.push({ checkId: check[1]!, label: text(check[2], '核查项名称', 120) });
      continue;
    }
    const unknown = /^@unknown\s+(.+)$/.exec(line);
    if (unknown) ungradableDimensions.push(text(unknown[1], '保持 unknown 维度', 120));
  }
  if (verifiableChecks.length > 8 || ungradableDimensions.length > 8) throw new Error('开放作答双轨核查声明过多。');
  if (new Set(ungradableDimensions).size !== ungradableDimensions.length) throw new Error('保持 unknown 维度重复。');
  return verifiableChecks.length || ungradableDimensions.length ? { verifiableChecks, ungradableDimensions } : undefined;
}

export function normalizeWorkbookAnswer(
  paper: WorkbookPaper, question: WorkbookQuestion, supplied: unknown, index: number
): WorkbookAnswer {
  const item = question.kind === 'bank' ? paper.assessmentRelease?.items.find(e => e.itemId === question.id) : undefined;
  const slot = item?.slots.length === 1 ? item.slots[0] : undefined;
  const plainText = slot?.fields.length === 1 && slot.fields[0]?.kind === 'text' && slot.fields[0].path === '';
  const raw = item && !plainText && Array.isArray(supplied) && isJson(supplied) ? JSON.stringify(supplied) : supplied;
  if (raw !== null && typeof raw !== 'string') throw new Error(`第 ${index + 1} 题作答格式无效。`);
  const isCode = item?.criteria.some(c => c.evaluator.id === 'code-test-suite') ?? false;
  const trimmed = isCode && raw?.trim() ? raw : raw?.trim() || null;
  if (question.kind !== 'numeric' || trimmed === null) return trimmed;
  if (numericAnswerRational(trimmed) === null) throw new Error(`第 ${index + 1} 题需要一个数字。`);
  const parsed = Number(trimmed);
  return String(parsed) === trimmed ? parsed : trimmed;
}

export function gradeWorkbookQuestion(
  paper: WorkbookPaper, question: WorkbookQuestion, supplied: unknown, index: number, hasAttachment = false,
): { answer: WorkbookAnswer; feedback: WorkbookAttemptFeedback } {
  const answer = normalizeWorkbookAnswer(paper, question, supplied, index);
  const { result, expected } = workbookAnswerResult(question, answer, hasAttachment);
  return { answer, feedback: { questionId: question.id, result, answer, expected, explanation: question.explanation } };
}

export function gradeWorkbook(
  paper: WorkbookPaper, input: unknown, questionAttachments?: WorkbookQuestionAttachments,
): { answers: Record<string, WorkbookAnswer>; feedback: WorkbookAttemptFeedback[] } {
  const row = record(input);
  const ids = new Set(paper.questions.map(q => q.id));
  if (Object.keys(row).some(key => !ids.has(key))) throw new Error('作答与这份试卷不匹配。');
  checkWorkbookQuestionAttachments(ids, questionAttachments);
  const answers: Record<string, WorkbookAnswer> = {};
  const feedback: WorkbookAttemptFeedback[] = paper.questions.map((question, index) => {
    const graded = gradeWorkbookQuestion(
      paper, question, row[question.id] ?? null, index, (questionAttachments?.[question.id]?.length ?? 0) > 0,
    );
    answers[question.id] = graded.answer;
    return graded.feedback;
  });
  if (feedback.every(({ result }) => result === 'unanswered')) throw new Error('请至少作答一题再交卷。');
  return { answers, feedback };
}

const stringList = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || value.length > 40) throw new Error(`${label}格式无效。`);
  return value.map((entry, index) => text(entry, `${label}第 ${index + 1} 项`, 4000));
};

export function workbookAssessmentResult(input: unknown, draft?: string) {
  const row = record(input);
  const reportedModel = optionalText(row.reportedModel, '模型标识', 240);
  const score = row.score === undefined ? undefined : record(row.score);
  if (score && !isValidScore(score)) throw new Error('批改得分无效。');
  const verdict = parseEnum(row.verdict, assessmentVerdicts, () => new Error('暂时读不到批改结果，请重新批改。'));
  const evidence = stringList(row.evidence, '批改依据');
  const checks = workbookChecks(row.checks);
  const { errorStage } = row;
  if (errorStage !== undefined && (!isAssessmentErrorStage(errorStage) ||
    (verdict !== 'incorrect' && verdict !== 'partial') || !evidence.length ||
      (score !== undefined && score.earned >= score.maximum))) throw new Error('错步分类须有错答判定及合法枚举。');
  const critique = row.critique === undefined ? undefined : openCritiqueValue(row.critique, draft);
  if (critique && score) throw new Error('开放作答双轨批注不得携带伪总分。');
  return {
    ...(critique && { critique }),
    ...(checks && { checks }),
    verdict, ...(score ? { score: { earned: score.earned, maximum: score.maximum } } : {}),
    ...(errorStage === undefined ? {} : { errorStage }),
    feedback: text(row.feedback, '批改说明', 8000), evidence, trace: stringList(row.trace, '工具轨迹'),
    ...(reportedModel === null ? {} : { reportedModel }),
  };
}

export function workbookRubricAssessment(input: unknown): WorkbookRubricAssessment {
  const row = record(input);
  if (row.assessmentVersion !== workbookRubricAssessmentVersion) throw new Error('暂时无法读取这个版本的批改结果。');
  if (!isRubricVersion(row.rubricVersion)) throw new Error('评分标准版本无效。');
  const opt = <K extends string>(key: K, label: string, max: number) =>
    row[key] ? ({ [key]: text(row[key], label, max) } as Record<K, string>) : {};
  return {
    attemptId: factId(String(row.attemptId)), paperId: factId(String(row.paperId)),
    questionId: text(row.questionId, '题目标识', 40), requestId: workbookRequestId(row.requestId),
    assessedAt: timestamp(row.assessedAt, '批改时间'), assessmentVersion: workbookRubricAssessmentVersion,
    rubricVersion: row.rubricVersion, rubric: text(row.rubric, '评分标准', 8000), providerBaseUrl: text(row.providerBaseUrl, '模型端点', 2000),
    ...opt('requestedModel', '请求模型', 256), ...opt('providerId', '模型配置', 160), ...opt('providerProtocol', '模型协议', 30),
    ...opt('publicSearchQuery', '公开检索词', 400), ...(row.consent === workbookAssessmentConsent ? { consent: workbookAssessmentConsent } : {}),
    ...workbookAssessmentResult(row),
  };
}

export async function isIndependentWorkbookAttempt(storage: Pick<ReadContext, 'fact'>, fact: FactSnapshot): Promise<boolean> {
  if (fact.type !== workbookAttemptType) return false;
  const parsed = tryOr(() => workbookAttempt(fact.value));
  if (!parsed || !independentlyAuthoredPaper(parsed.paper) || recordAt(fact.value, 'paper')?.materialId !== null) return false;
  const live = await openFactOrNull(storage, factId(parsed.paperId));
  return live?.type === workbookPaperType && optionalRecord(live.value)?.materialId === null &&
    sameJsonValue(workbookPaper(live.value), parsed.paper);
}

export async function isWorkbookMaterialAvailable(storage: Pick<ReadContext, 'fact'>, paper: WorkbookPaper): Promise<boolean> {
  return paper.materialId === null || Boolean(await openFactOrNull(storage, factId(paper.materialId)));
}
