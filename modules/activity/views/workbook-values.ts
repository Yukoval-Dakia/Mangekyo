import {
  factId, isFactUnavailable, isJson,
  type FactId, type FactRevisionBasis, type FactSnapshot, type Json, type JsonObject, type ReadContext, type Revision,
} from '@mangekyo/kernel';
import { intakeWorkbookDiagram, type IntakeWorkbookDiagram } from '@mangekyo/module-capture/views/intake-question-cards';
import { parseTextbookBasis, type TextbookBasis } from '@mangekyo/module-content/views/asset-contract';
import { absRational, compareRationals, numericAnswerRational, subtractRationals } from '@mangekyo/module-content/views/parse';
import type { QuestionTopologyInput } from '@mangekyo/module-content/views/question-release';
import { assessmentRelease, isAssessmentErrorStage, openCritiqueValue, type AssessmentErrorStage, type AssessmentRelease, type OpenCritique } from './assessment-values.ts';
import {
  QUESTION_ID_PATTERN, REQUEST_ID_PATTERN, isDurationMs, isInt32Revision, isStorable, isTick, isValidScore,
  openFactOrNull, optionalRecord, parseEnum, parseFinite, parseUniqueList, patternParser, recordParser,
  sameJsonValue, textValue, tryFactId, tryOr, utcTimestamp,
} from '../validation.ts';
import {
  checkWorkbookAttachmentsBasis, checkWorkbookQuestionAttachments, parseWorkbookAttemptBasis,
  parseWorkbookQuestionAttachments, type WorkbookQuestionAttachments, type WorkbookQuestionAttachmentViews,
} from './workbook-attachments.ts';

export { workbookCorrectCount, workbookQuestionsView, workbookQuestionView } from './workbook.ts';
export { sameJsonValue as sameWorkbookJson } from '../validation.ts';

const rubricVersionPattern = /^rubric-v[1-9][0-9]{0,3}$/;
const maxQuestions = 100;
const feedbackResults = ['correct', 'incorrect', 'partial', 'pending', 'unanswered', 'self-check'] as const;
const assessmentVerdicts = ['correct', 'partial', 'incorrect', 'pending'] as const;

export class WorkbookSourceMismatch extends Error {}
export class WorkbookRevisionMismatch extends Error {}
export const workbookPaperType = 'activity.workbookPaper';
export const workbookAttemptType = 'activity.workbookAttempt';
export const workbookResearchPurpose = 'background-research';
export const setWorkbookResearchUse = 'activity.setWorkbookResearchUse';
export const workbookRubricAssessmentType = 'activity.workbookRubricAssessment';
export const workbookFormalAssessmentType = 'activity.workbookFormalAssessment';
export const saveWorkbookPaperCommand = 'activity.saveWorkbookPaper';
export const submitWorkbookAttemptCommand = 'activity.submitWorkbookAttempt';
export const workbookGradingVersion = 'workbook-v1';
export const workbookRubricGradingVersion = 'workbook-v2';
export const workbookRubricVersion = 'rubric-v1';
export const workbookRubricAssessmentVersion = 'workbook-rubric-assessment-v1';
export const workbookAssessmentConsent = 'send-question-answer-rubric';
export const workbookAssessmentPurpose = 'workbook-assessment';

export type WorkbookSourceQuestionRef = { readonly id: string; readonly rev: Revision };
type WorkbookQuestionCore = {
  id: string; prompt: string; explanation: string | null; sourceQuestionRef?: WorkbookSourceQuestionRef;
  sharedMaterials?: readonly JsonObject[]; conceptIds?: readonly FactId[];
};
type InlineWorkbookQuestionCore = WorkbookQuestionCore & { diagramOverlay?: WorkbookDiagramOverlay; intakeDiagram?: IntakeWorkbookDiagram };
export type WorkbookRubricQuestion = InlineWorkbookQuestionCore & { kind: 'rubric'; rubric: string; rubricVersion: string };
export type WorkbookBankQuestion = WorkbookQuestionCore & {
  kind: 'bank'; sourceQuestionRef: WorkbookSourceQuestionRef; sourceAccessEpoch: string; interaction?: JsonObject;
  blocks?: readonly JsonObject[]; sharedMaterials: readonly JsonObject[]; sourceBasis: readonly TextbookBasis[]; verification: JsonObject; explanation: null;
};
export type WorkbookQuestion =
  | (InlineWorkbookQuestionCore & { kind: 'numeric'; answer: number; tolerance: number; unit: string | null })
  | (InlineWorkbookQuestionCore & { kind: 'exact'; answers: string[]; selfCheck: boolean })
  | WorkbookRubricQuestion | WorkbookBankQuestion;
export type WorkbookPaper = { title: string; materialId: string | null; savedAt: string; questions: WorkbookQuestion[]; assessmentRelease?: AssessmentRelease };
export type WorkbookDraft = Omit<WorkbookPaper, 'savedAt' | 'assessmentRelease'>;
export type WorkbookAnswer = number | string | null;
export type WorkbookExpected =
  | { kind: 'numeric'; value: number; tolerance: number; unit: string | null }
  | { kind: 'exact'; values: string[] }
  | { kind: 'rubric'; rubric: string; rubricVersion: string };
export type WorkbookFeedback = { questionId: string; result: (typeof feedbackResults)[number]; answer: WorkbookAnswer; expected: WorkbookExpected; explanation: string | null };
type WorkbookAttemptFeedback = Omit<WorkbookFeedback, 'expected'> & { expected: WorkbookExpected | null; errorStage?: WorkbookErrorStage };
type WorkbookPacingV1 = {
  version: 1; items: ({ questionId: string; effectiveDurationMs: number } & ({ skipped: false; returned: false } | { skipped: true; returned: boolean }))[];
};
type WorkbookAttemptMeta = { paperRev?: Revision; pacing?: WorkbookPacingV1; requestId: string; submittedAt: string; effectiveDurationMs?: number };
type WorkbookAttemptShared = WorkbookAttemptMeta & {
  paperId: string; questionAttachments?: WorkbookQuestionAttachments; assessmentConsent?: typeof workbookAssessmentConsent | string[];
};
export type WorkbookAttempt = WorkbookAttemptShared & {
  gradingVersion: string; paper: WorkbookPaper; answers: Record<string, WorkbookAnswer>;
  basis?: readonly FactRevisionBasis[]; feedback: WorkbookAttemptFeedback[]; preSubmitRevised?: true;
};
export type WorkbookAttemptRequest = WorkbookAttemptShared & {
  answers: Record<string, string | readonly Json[] | null>;
  preSubmitRevisions?: readonly { readonly draftRequestId: string; readonly paperRev: Revision; readonly itemId: string; readonly originalAnswer: string | readonly Json[] | null }[];
};
type InlineQuestionView = Pick<
  InlineWorkbookQuestionCore, 'id' | 'prompt' | 'sourceQuestionRef' | 'sharedMaterials' | 'diagramOverlay' | 'conceptIds'
> & { readonly blocks?: readonly JsonObject[] };
export type WorkbookQuestionView =
  | (InlineQuestionView & { kind: 'numeric'; unit: string | null })
  | (InlineQuestionView & { kind: 'exact'; selfCheck: boolean })
  | (InlineQuestionView & { kind: 'rubric'; rubricVersion: string })
  | {
    id: string; kind: 'bank'; prompt: string; selfCheck: false; sourceQuestionRef: WorkbookSourceQuestionRef;
    conceptIds?: readonly FactId[];
    responseSchema: AssessmentRelease['items'][number]['slots']; sharedMaterials: readonly JsonObject[];
    blocks?: readonly JsonObject[]; topologyInputs?: readonly QuestionTopologyInput[]; interaction?: JsonObject;
    requiresAssessmentConsent?: true; codeLanguage?: string;
    codeSandbox?: true | { readonly slotId: string; readonly path: string; readonly templateCode: string; readonly slotIds: readonly string[] };
  };
export type WorkbookSourceView = { id: string; title: string | null; available: boolean };
export type WorkbookSummary = {
  id: string; title: string; questionCount: number; savedAt: string; sourceId: string | null; sourceTitle: string | null; attemptCount: number; lastAttemptAt: string | null;
};
export type WorkbookCorrectionSummary = {
  readonly id: string; readonly correctedAnswer?: WorkbookAnswer; readonly verdict?: (typeof feedbackResults)[number];
  readonly note?: string; readonly correctedAt: string;
};
export type WorkbookAttemptView = WorkbookAttemptMeta & {
  id: string; rev?: Revision; correctionItemIds?: string[]; correctedItemIds?: string[];
  corrections?: Record<string, WorkbookCorrectionSummary>; gradingVersion: string;
  answers: Record<string, WorkbookAnswer>; questionAttachments?: WorkbookQuestionAttachmentViews; feedback: WorkbookAttemptFeedback[];
  assessments: WorkbookRubricAssessmentView[]; correctCount: number; total: number; preSubmitRevised?: true;
};
export type WorkbookAssessmentVerdict = (typeof assessmentVerdicts)[number];
export type WorkbookErrorStage = AssessmentErrorStage;
export type WorkbookRubricAssessment = {
  attemptId: string; paperId: string; questionId: string; requestId: string; assessedAt: string;
  assessmentVersion: string; consent?: typeof workbookAssessmentConsent; publicSearchQuery?: string;
  rubricVersion: string; rubric: string; providerBaseUrl: string; requestedModel?: string; providerId?: string;
  providerProtocol?: string; verdict: WorkbookAssessmentVerdict; score?: { earned: number; maximum: number };
  errorStage?: WorkbookErrorStage; feedback: string; evidence: string[]; trace: string[]; reportedModel?: string;
  critique?: OpenCritique;
};
export type WorkbookRubricAssessmentView = WorkbookRubricAssessment & { id: string };
export type WorkbookAssessmentRequest = Pick<WorkbookRubricAssessment, 'requestId' | 'questionId' | 'publicSearchQuery' | 'providerBaseUrl'> & { consent: typeof workbookAssessmentConsent };
export type WorkbookDetail = {
  id: string; revision?: Revision; pacingVersion?: 1; sealedPractice?: true; title: string; savedAt: string;
  source: WorkbookSourceView | null; questions: WorkbookQuestionView[]; attempts: WorkbookAttemptView[];
};

const record = recordParser(() => new Error('试卷记录格式无效。'));
const text = (value: unknown, label: string, limit: number, preserveWhitespace = false): string =>
  textValue(value, reason => new Error(reason === 'type' ? `${label}必须是文字。` : `${label}长度无效。`), { limit, preserveWhitespace, trimBeforeStorage: !preserveWhitespace });
const optionalText = (value: unknown, label: string, limit: number): string | null =>
  value == null || (typeof value === 'string' && !value.trim()) ? null : text(value, label, limit);
const numberValue = (value: unknown, label: string): number => parseFinite(value, () => new Error(`${label}必须是数字。`));
const timestamp = (value: unknown, label: string): string => utcTimestamp(value, () => new Error(`${label}格式无效。`), true);
const isRawAnswer = (value: unknown): value is string | readonly Json[] | null => value === null || typeof value === 'string' || (Array.isArray(value) && isJson(value));
const isQuestionId = (value: unknown): value is string => typeof value === 'string' && QUESTION_ID_PATTERN.test(value);
const jsonObject = (value: unknown): JsonObject => {
  const row = record(value);
  if (!isJson(row)) throw new Error('冻结题项数据无效。');
  return row;
};
const materialReference = (value: unknown): string | null => {
  if (value == null) return null;
  if (typeof value !== 'string') throw new Error('来源材料标识无效。');
  return factId(value);
};
const invalidDiagram = () => new Error('图形作答区的题位、线段或标签无效。');
const diagramRecord = recordParser(invalidDiagram);
const diagramCoord = (value: unknown): number => {
  const n = parseFinite(value, invalidDiagram);
  if (n < 0 || n > 1) throw invalidDiagram();
  return n;
};

function workbookDiagramOverlay(value: unknown) {
  const row = diagramRecord(value);
  const { slotId, lines, labels } = row;
  if (Object.keys(row).some(k => k !== 'slotId' && k !== 'lines' && k !== 'labels') ||
      typeof slotId !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/.test(slotId) ||
      !Array.isArray(lines) || lines.length > 300 || !Array.isArray(labels) || labels.length > 100 || (!lines.length && !labels.length)) {
    throw invalidDiagram();
  }
  return {
    slotId,
    lines: lines.map((line): readonly [number, number, number, number] => {
      if (!Array.isArray(line) || line.length !== 4) throw invalidDiagram();
      return [diagramCoord(line[0]), diagramCoord(line[1]), diagramCoord(line[2]), diagramCoord(line[3])];
    }),
    labels: labels.map(entry => {
      const label = diagramRecord(entry);
      const { x, y, text: labelText } = label;
      if (Object.keys(label).length !== 3 || typeof labelText !== 'string' || !labelText.trim() ||
          labelText.length > 60 || !isStorable(labelText) || /[\p{Cc}\u2028\u2029]/u.test(labelText)) throw invalidDiagram();
      return { x: diagramCoord(x), y: diagramCoord(y), text: labelText };
    }),
  };
}
type WorkbookDiagramOverlay = ReturnType<typeof workbookDiagramOverlay>;

export function sourceQuestionRef(value: unknown): WorkbookSourceQuestionRef | undefined {
  if (value == null) return undefined;
  const row = optionalRecord(value);
  if (!row || row.id === undefined || row.rev === undefined) throw new Error('来源题目引用必须是 {id, rev}。');
  if (!isInt32Revision(row.rev)) throw new Error('来源题目版本无效。');
  const id = tryFactId(row.id);
  if (!id) throw new Error('来源题目标识无效。');
  return { id, rev: row.rev };
}

export function sharedMaterialWitnesses(materials: readonly JsonObject[] | undefined): readonly TextbookBasis[] {
  if (!materials?.length) return [];
  const seen = new Map<string, TextbookBasis>();
  for (const [w] of materials.map(e => parseTextbookBasis([e.source]))) {
    const k = `${w!.id}:${w!.rev}`;
    const held = seen.get(k);
    if (held && (held.type !== w!.type || held.epoch !== w!.epoch)) throw new Error('共享材料来源见证冲突。');
    if (!held) seen.set(k, w!);
  }
  return [...seen.values()];
}

export const workbookBankReference = (value: unknown) => {
  const row = record(value);
  return Object.keys(row).length === 1 ? sourceQuestionRef(row.sourceQuestionRef) : undefined;
};
export const independentlyAuthoredPaper = (paper: WorkbookPaper): boolean => paper.materialId === null && paper.questions.every(q => !q.sourceQuestionRef);
export const normalizeExactWorkbookAnswer = (value: string): string => value.normalize('NFKC').trim().replace(/\s+/g, ' ');
export const workbookRequestId = patternParser(REQUEST_ID_PATTERN, () => new Error('请求标识无效。'));
export const isStandaloneWorkbookPaper = (value: unknown): boolean => {
  const paper = tryOr(() => workbookPaper(value));
  return Boolean(paper && !paper.assessmentRelease && independentlyAuthoredPaper(paper));
};

const alternatives = (value: unknown, limit: number): string[] =>
  parseUniqueList(
    value, 20, (entry, i) => text(entry, `第 ${i + 1} 条精确答案`, limit), normalizeExactWorkbookAnswer,
    () => new Error('精确答案至少需要一条，最多二十条。'), () => new Error('精确答案不能重复。'), false,
  );

function optionalConceptIds(value: unknown, label: string): readonly FactId[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 20) throw new Error(`${label}知识点列表无效。`);
  const seen = new Set<FactId>();
  for (const entry of value) {
    const id = tryFactId(entry);
    if (!id) throw new Error(`${label}知识点标识无效。`);
    seen.add(id);
  }
  return seen.size ? [...seen] : undefined;
}

function draftQuestion(value: unknown, index: number, stored = false): WorkbookQuestion {
  const row = record(value);
  const { kind } = row;
  const source = sourceQuestionRef(row.sourceQuestionRef);
  const conceptIds = optionalConceptIds(row.conceptIds, `第 ${index + 1} 题`);
  if (row.diagramOverlay !== undefined && (kind === 'bank' || source)) throw new Error('图形作答区须由试卷作者随本卷题面提供。');
  const prompt = text(row.prompt, `第 ${index + 1} 题题面`, source ? 8000 : 4000, Boolean(source));
  const explanation = optionalText(row.explanation, `第 ${index + 1} 题解析`, 4000);
  let sharedMaterials: JsonObject[] | undefined;
  if (row.sharedMaterials !== undefined) {
    if (!Array.isArray(row.sharedMaterials) || row.sharedMaterials.length > 16) throw new Error(`第 ${index + 1} 题共享材料无效。`);
    const parsed = row.sharedMaterials.map(jsonObject);
    if (parsed.length && kind !== 'bank' && !tryOr(() => sharedMaterialWitnesses(parsed))) throw new Error(`第 ${index + 1} 题共享材料缺少有效来源见证。`);
    if (parsed.length) sharedMaterials = parsed;
  }
  const id = `q${index + 1}`;
  if (kind === 'bank' && stored) {
    const { sourceAccessEpoch, sourceBasis, verification, interaction, sharedMaterials: bankShared, blocks } = row;
    if (!source || !isTick(sourceAccessEpoch) || !Array.isArray(bankShared) || (blocks !== undefined && !Array.isArray(blocks))) throw new Error('题库发放记录无效。');
    return {
      id, kind, prompt, explanation: null, sourceQuestionRef: source, sourceAccessEpoch,
      sourceBasis: parseTextbookBasis(sourceBasis), verification: jsonObject(verification),
      ...(conceptIds ? { conceptIds } : {}),
      ...(blocks === undefined ? {} : { blocks: blocks.map(jsonObject) }),
      ...(interaction === undefined ? {} : { interaction: jsonObject(interaction) }), sharedMaterials: bankShared.map(jsonObject),
    };
  }
  const common = {
    id, prompt, explanation, ...(sharedMaterials ? { sharedMaterials } : {}), ...(conceptIds ? { conceptIds } : {}),
    ...(row.diagramOverlay === undefined ? {} : { diagramOverlay: workbookDiagramOverlay(row.diagramOverlay) }),
    ...(row.intakeDiagram === undefined ? {} : { intakeDiagram: intakeWorkbookDiagram(row.intakeDiagram) }),
    ...(source ? { sourceQuestionRef: source } : {}),
  };
  if (kind === 'numeric') {
    const tolerance = numberValue(row.tolerance, `第 ${index + 1} 题容差`);
    if (tolerance < 0) throw new Error('容差不能小于零。');
    return { ...common, kind, answer: numberValue(row.answer, `第 ${index + 1} 题答案`), tolerance, unit: optionalText(row.unit, `第 ${index + 1} 题单位`, 40) };
  }
  if (kind === 'exact') {
    if (row.selfCheck !== undefined && typeof row.selfCheck !== 'boolean') throw new Error(`第 ${index + 1} 题自评设置无效。`);
    return { ...common, kind, answers: alternatives(row.answers, source ? 4000 : 500), selfCheck: row.selfCheck === true };
  }
  if (kind === 'rubric') {
    const validVer = stored ? typeof row.rubricVersion === 'string' && rubricVersionPattern.test(row.rubricVersion) : row.rubricVersion === undefined || row.rubricVersion === workbookRubricVersion;
    if (!validVer) throw new Error(`第 ${index + 1} 题评分标准版本无效。`);
    return { ...common, kind, rubric: text(row.rubric, `第 ${index + 1} 题评分标准`, 8000), rubricVersion: stored ? String(row.rubricVersion) : workbookRubricVersion };
  }
  throw new Error(`第 ${index + 1} 题类型无效。`);
}

const questionList = (value: unknown, error: string): unknown[] => {
  if (!Array.isArray(value) || !value.length || value.length > maxQuestions) throw new Error(error);
  return value;
};
const paperHeader = (row: Record<string, unknown>) => ({ title: text(row.title, '试卷标题', 240), materialId: materialReference(row.materialId) });

export function workbookDraft(input: unknown, bank?: ReadonlyMap<number, WorkbookBankQuestion>): WorkbookDraft {
  const row = record(input);
  return { ...paperHeader(row), questions: questionList(row.questions, '一份试卷需要 1 到 100 道题。').map((q, i) => bank?.get(i) ?? draftQuestion(q, i)) };
}

export function workbookPaper(input: unknown): WorkbookPaper {
  const row = record(input);
  const parsed = questionList(row.questions, '试卷题目数量无效。').map((value, index) => {
    const q = record(value);
    if (!isQuestionId(q.id)) throw new Error(`第 ${index + 1} 题标识无效。`);
    return { ...draftQuestion({ ...q, id: undefined }, index, true), id: q.id };
  });
  if (new Set(parsed.map(({ id }) => id)).size !== parsed.length) throw new Error('试卷题目标识重复。');
  const release = row.assessmentRelease === undefined ? undefined : assessmentRelease(row.assessmentRelease);
  if (parsed.some(item => item.kind === 'bank' && !release?.items.some(({ itemId }) => itemId === item.id))) throw new Error('题库题项缺少冻结评估契约。');
  return { ...paperHeader(row), savedAt: timestamp(row.savedAt, '保存时间'), questions: parsed, ...(release ? { assessmentRelease: release } : {}) };
}

const duration = (value: unknown, minimum: number): number => {
  if (!isDurationMs(value, minimum)) throw new Error(`有效用时须为 ${minimum} 毫秒至 24 小时之间的整数毫秒。`);
  return value;
};

function workbookPacingFields(row: Record<string, unknown>): Pick<WorkbookAttempt, 'paperRev' | 'pacing' | 'effectiveDurationMs'> {
  const result: Pick<WorkbookAttempt, 'paperRev' | 'pacing' | 'effectiveDurationMs'> = {};
  if (row.paperRev !== undefined) {
    if (!isInt32Revision(row.paperRev)) throw new Error('交卷卷版无效。');
    result.paperRev = row.paperRev;
  }
  if (row.effectiveDurationMs !== undefined) result.effectiveDurationMs = duration(row.effectiveDurationMs, result.paperRev === undefined ? 1 : 0);
  if (row.pacing === undefined) return result;
  if (result.paperRev === undefined || result.effectiveDurationMs === undefined) throw new Error('逐题过程需要卷版和整卷有效用时。');
  const pacing = record(row.pacing);
  if (pacing.version !== 1 || Object.keys(pacing).length !== 2 || !Array.isArray(pacing.items) || pacing.items.length > maxQuestions) throw new Error('逐题过程版本或行数无效。');
  const items: WorkbookPacingV1['items'] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const value of pacing.items) {
    const { questionId, effectiveDurationMs, skipped, returned, ...extra } = record(value);
    if (!isQuestionId(questionId) || seen.has(questionId)) throw new Error('逐题过程题位无效或重复。');
    if (typeof skipped !== 'boolean' || typeof returned !== 'boolean' || (!skipped && returned) || Object.keys(extra).length) throw new Error('逐题过程的跳过或返回标记无效。');
    const ms = duration(effectiveDurationMs, 0);
    seen.add(questionId);
    total += ms;
    items.push(skipped ? { questionId, effectiveDurationMs: ms, skipped, returned } : { questionId, effectiveDurationMs: ms, skipped, returned: false });
  }
  if (total > result.effectiveDurationMs) throw new Error('逐题有效用时总和超过了整卷有效用时。');
  result.pacing = { version: 1, items };
  return result;
}

export function checkWorkbookPacingItems(paper: WorkbookPaper, pacing: WorkbookPacingV1 | undefined) {
  if (!pacing) return;
  const positions = new Set(paper.questions.map(q => q.id));
  if (pacing.items.some(item => !positions.has(item.questionId))) throw new Error('逐题过程包含当前卷版没有的题位。');
}

export const mayAssessItem = (consent: boolean | string[] | typeof workbookAssessmentConsent | undefined, itemId: string) =>
  consent === true || consent === workbookAssessmentConsent || (Array.isArray(consent) && consent.includes(itemId));

function assessmentConsent(value: unknown): Pick<WorkbookAttemptRequest, 'assessmentConsent'> {
  if (value === undefined) return {};
  if (Array.isArray(value) && value.length <= 100 && value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 240)) {
    return { assessmentConsent: [...new Set<string>(value)].sort() };
  }
  if (value !== workbookAssessmentConsent) throw new Error('自动评阅授权格式无效。');
  return { assessmentConsent: value };
}

function workbookPreSubmitRevisions(value: unknown): Pick<WorkbookAttemptRequest, 'preSubmitRevisions'> {
  if (value === undefined) return {};
  return {
    preSubmitRevisions: parseUniqueList(
      value, maxQuestions,
      entry => {
        const { draftRequestId, paperRev, itemId, originalAnswer, ...extra } = record(entry);
        if (Object.keys(extra).length) throw new Error('交卷自检记录包含未知字段。');
        const draftId = workbookRequestId(draftRequestId);
        if (!isInt32Revision(paperRev)) throw new Error('交卷自检卷版无效。');
        if (!isQuestionId(itemId)) throw new Error('交卷自检题位无效或重复。');
        if (!isRawAnswer(originalAnswer)) throw new Error('交卷自检原答格式无效。');
        return { draftRequestId: draftId, paperRev, itemId, originalAnswer };
      },
      entry => entry.itemId, () => new Error('交卷自检记录无效。'), () => new Error('交卷自检题位无效或重复。'),
    ),
  };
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
  return {
    paperId: mounted?.paperId ?? factId(String(row.paperId)), requestId: workbookRequestId(row.requestId),
    submittedAt: timestamp(mounted?.submittedAt ?? row.submittedAt, '提交时间'), answers: given,
    ...(questionAttachments ? { questionAttachments } : {}),
    ...workbookPacingFields(row), ...assessmentConsent(row.assessmentConsent), ...workbookPreSubmitRevisions(row.preSubmitRevisions),
  };
}

export function workbookAssessmentRequest(input: unknown): WorkbookAssessmentRequest {
  const row = record(input);
  if (row.consent !== workbookAssessmentConsent) throw new Error('请明确同意本次评分标准批改。');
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
export function workbookCritiqueDefinition(rubric: string): { verifiableChecks: { checkId: string; label: string }[]; ungradableDimensions: string[] } | undefined {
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

export function normalizeWorkbookAnswer(paper: WorkbookPaper, question: WorkbookQuestion, supplied: unknown, index: number): WorkbookAnswer {
  const item = question.kind === 'bank' ? paper.assessmentRelease?.items.find(e => e.itemId === question.id) : undefined;
  const slot = item?.slots.length === 1 ? item.slots[0] : undefined;
  const plainText = slot?.fields.length === 1 && slot.fields[0]?.kind === 'text' && slot.fields[0].path === '';
  const raw = item && !plainText && Array.isArray(supplied) && isJson(supplied) ? JSON.stringify(supplied) : supplied;
  if (raw !== null && typeof raw !== 'string') throw new Error(`第 ${index + 1} 题作答格式无效。`);
  const isCode = item?.criteria.some(c => c.evaluator.id === 'code-test-suite') ?? false;
  const trimmed = raw === null ? null : raw.trim() ? (isCode ? raw : raw.trim()) : null;
  if (question.kind !== 'numeric' || trimmed === null) return trimmed;
  if (numericAnswerRational(trimmed) === null) throw new Error(`第 ${index + 1} 题需要一个数字。`);
  const parsed = Number(trimmed);
  return String(parsed) === trimmed ? parsed : trimmed;
}

export function gradeWorkbookQuestion(
  paper: WorkbookPaper, question: WorkbookQuestion, supplied: unknown, index: number, hasAttachment = false,
): { answer: WorkbookAnswer; feedback: WorkbookAttemptFeedback } {
  const answer = normalizeWorkbookAnswer(paper, question, supplied, index);
  let result: WorkbookAttemptFeedback['result'];
  let expected: WorkbookExpected | null;
  if (question.kind === 'numeric') {
    const [actual, target, tol] = [answer === null ? null : numericAnswerRational(answer), numericAnswerRational(question.answer), numericAnswerRational(question.tolerance)];
    result = actual === null ? (hasAttachment ? 'pending' : 'unanswered')
      : target && tol && compareRationals(absRational(subtractRationals(actual, target)), tol) <= 0 ? 'correct' : 'incorrect';
    expected = { kind: 'numeric', value: question.answer, tolerance: question.tolerance, unit: question.unit };
  } else if (question.kind === 'rubric' || question.kind === 'bank') {
    result = answer === null && !hasAttachment ? 'unanswered' : 'pending';
    expected = question.kind === 'bank' ? null : { kind: 'rubric', rubric: question.rubric, rubricVersion: question.rubricVersion };
  } else {
    result = answer === null ? (hasAttachment ? (question.selfCheck ? 'self-check' : 'pending') : 'unanswered')
      : question.selfCheck ? 'self-check'
      : question.answers.some(exp => normalizeExactWorkbookAnswer(exp) === normalizeExactWorkbookAnswer(String(answer))) ? 'correct' : 'incorrect';
    expected = { kind: 'exact', values: [...question.answers] };
  }
  return { answer, feedback: { questionId: question.id, result, answer, expected, explanation: question.explanation } };
}

export function gradeWorkbook(
  paper: WorkbookPaper, input: unknown, questionAttachments?: WorkbookQuestionAttachments,
): { answers: Record<string, WorkbookAnswer>; feedback: WorkbookAttemptFeedback[] } {
  const row = record(input);
  const byId = new Map(paper.questions.map(q => [q.id, q]));
  if (Object.keys(row).some(key => !byId.has(key))) throw new Error('作答与这份试卷不匹配。');
  checkWorkbookQuestionAttachments(new Set(byId.keys()), questionAttachments);
  const answers: Record<string, WorkbookAnswer> = {};
  const feedback: WorkbookAttemptFeedback[] = paper.questions.map((question, index) => {
    const graded = gradeWorkbookQuestion(paper, question, row[question.id] ?? null, index, (questionAttachments?.[question.id]?.length ?? 0) > 0);
    answers[question.id] = graded.answer;
    return graded.feedback;
  });
  if (feedback.every(({ result }) => result === 'unanswered')) throw new Error('请至少作答一题再交卷。');
  return { answers, feedback };
}

function parsedAnswer(question: WorkbookQuestion, value: unknown, index: number): WorkbookAnswer {
  if (value === null) return null;
  if (question.kind === 'numeric') {
    if ((typeof value !== 'number' && typeof value !== 'string') || numericAnswerRational(value) === null) throw new Error(`第 ${index + 1} 题归档答案无效。`);
    return value === 0 ? 0 : value;
  }
  if (typeof value !== 'string') throw new Error(`第 ${index + 1} 题归档答案无效。`);
  return value;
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
  if (row.kind === 'rubric' && typeof row.rubric === 'string' && typeof row.rubricVersion === 'string' && rubricVersionPattern.test(row.rubricVersion)) {
    return { kind: 'rubric', rubric: text(row.rubric, `第 ${index + 1} 题归档评分标准`, 8000), rubricVersion: row.rubricVersion };
  }
  throw new Error(`第 ${index + 1} 题归档参考答案无效。`);
}

export function workbookAttempt(input: unknown): WorkbookAttempt {
  const row = record(input);
  const pap = workbookPaper(row.paper);
  const paperId = factId(String(row.paperId));
  const requestId = workbookRequestId(row.requestId);
  const submittedAt = timestamp(row.submittedAt, '提交时间');
  if (row.gradingVersion !== workbookGradingVersion && row.gradingVersion !== workbookRubricGradingVersion) throw new Error('这份作答的判分版本不被识别。');
  const storedAnswers = record(row.answers);
  const storedKeys = new Set(Object.keys(storedAnswers));
  if (storedKeys.size !== pap.questions.length || !pap.questions.every(q => storedKeys.has(q.id))) throw new Error('归档作答与试卷不匹配。');
  const answers = Object.fromEntries(pap.questions.map((q, i) => [q.id, parsedAnswer(q, storedAnswers[q.id] ?? null, i)])) as Record<string, WorkbookAnswer>;
  const questionAttachments = parseWorkbookQuestionAttachments(row.questionAttachments);
  const basis = parseWorkbookAttemptBasis(row.basis);
  checkWorkbookQuestionAttachments(storedKeys, questionAttachments);
  checkWorkbookAttachmentsBasis(questionAttachments, basis);
  if (!Array.isArray(row.feedback) || row.feedback.length !== pap.questions.length) throw new Error('归档反馈与题目不匹配。');
  const questionsById = new Map(pap.questions.map(q => [q.id, q]));
  const feedbackById = new Map<string, WorkbookAttemptFeedback>();
  row.feedback.forEach((entry, index) => {
    const item = record(entry);
    if (typeof item.questionId !== 'string') throw new Error('归档反馈缺少题目标识。');
    const question = questionsById.get(item.questionId);
    if (!question) throw new Error('归档反馈与题目不匹配。');
    const result = parseEnum(item.result, feedbackResults, () => new Error('归档反馈结果无效。'));
    const answer = parsedAnswer(question, item.answer, index);
    const hasAttachment = (questionAttachments?.[question.id]?.length ?? 0) > 0;
    const answered = answer !== null || hasAttachment;
    if (!sameJsonValue(answer, answers[question.id]) || answered !== (result !== 'unanswered')) throw new Error('归档反馈与作答不匹配。');
    if (question.kind === 'exact' && question.selfCheck && answered && result !== 'self-check') throw new Error('归档自评题不应被系统判分。');
    if ((question.kind === 'rubric' || question.kind === 'bank') && result !== (answered ? 'pending' : 'unanswered')) throw new Error('归档评分标准题应保持待评估。');
    if ((question.kind === 'numeric' || (question.kind === 'exact' && (!question.selfCheck || result === 'partial'))) &&
        (result === 'self-check' || result === 'partial' || (result === 'pending' && !(answer === null && hasAttachment)))) throw new Error('归档反馈结果无效。');
    if (feedbackById.has(item.questionId)) throw new Error('归档反馈题目重复。');
    feedbackById.set(item.questionId, {
      questionId: item.questionId, result, answer, expected: storedExpected(question, item.expected, index),
      explanation: optionalText(item.explanation, `第 ${index + 1} 题归档解析`, 4000),
    });
  });
  const pacing = workbookPacingFields(row);
  checkWorkbookPacingItems(pap, pacing.pacing);
  if (row.preSubmitRevised !== undefined && row.preSubmitRevised !== true) throw new Error('交卷自检改写标记无效。');
  return {
    paperId, requestId, submittedAt, gradingVersion: row.gradingVersion, paper: pap, answers,
    ...(questionAttachments ? { questionAttachments } : {}), ...(basis ? { basis } : {}),
    feedback: pap.questions.map(q => feedbackById.get(q.id)!), ...pacing, ...assessmentConsent(row.assessmentConsent),
    ...(row.preSubmitRevised === true ? { preSubmitRevised: true as const } : {}),
  };
}

const stringList = (value: unknown, label: string, limit = 40, length = 4000): string[] => {
  if (!Array.isArray(value) || value.length > limit) throw new Error(`${label}格式无效。`);
  return value.map((entry, index) => text(entry, `${label}第 ${index + 1} 项`, length));
};

export function workbookAssessmentResult(input: unknown, draft?: string) {
  const row = record(input);
  const reportedModel = optionalText(row.reportedModel, '模型标识', 240);
  const rawScore = row.score === undefined ? undefined : record(row.score);
  if (rawScore && !isValidScore(rawScore)) throw new Error('批改得分无效。');
  const score = rawScore ? { earned: rawScore.earned as number, maximum: rawScore.maximum as number } : undefined;
  const verdict = parseEnum(row.verdict, assessmentVerdicts, () => new Error('评分标准批改结果无效。'));
  const evidence = stringList(row.evidence, '批改依据');
  const { errorStage } = row;
  if (errorStage !== undefined && (!isAssessmentErrorStage(errorStage) || (verdict !== 'incorrect' && verdict !== 'partial') || !evidence.length ||
      (score !== undefined && score.earned >= score.maximum))) throw new Error('错步分类须有错答判定及合法枚举。');
  const critique = row.critique === undefined ? undefined : openCritiqueValue(row.critique, draft);
  if (critique && score !== undefined) throw new Error('开放作答双轨批注不得携带伪总分。');
  return {
    verdict, ...(score ? { score } : {}), ...(errorStage === undefined ? {} : { errorStage }),
    feedback: text(row.feedback, '批改说明', 8000), evidence, trace: stringList(row.trace, '工具轨迹'),
    ...(critique ? { critique } : {}),
    ...(reportedModel === null ? {} : { reportedModel }),
  };
}

export function workbookRubricAssessment(input: unknown): WorkbookRubricAssessment {
  const row = record(input);
  if (row.assessmentVersion !== workbookRubricAssessmentVersion) throw new Error('评分标准批改版本不被识别。');
  if (typeof row.rubricVersion !== 'string' || !rubricVersionPattern.test(row.rubricVersion)) throw new Error('评分标准版本无效。');
  const opt = <K extends string>(key: K, label: string, max: number) => row[key] ? ({ [key]: text(row[key], label, max) } as Record<K, string>) : {};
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

const explicitIndependentPaper = (value: FactSnapshot['value'], nested = false) => {
  const paper = nested ? optionalRecord(value)?.paper : value;
  return optionalRecord(paper)?.materialId === null;
};

export async function isIndependentWorkbookAttempt(storage: Pick<ReadContext, 'fact'>, fact: FactSnapshot): Promise<boolean> {
  if (fact.type !== workbookAttemptType) return false;
  const parsed = tryOr(() => workbookAttempt(fact.value));
  if (!parsed || !independentlyAuthoredPaper(parsed.paper) || !explicitIndependentPaper(fact.value, true)) return false;
  const live = await openFactOrNull(storage, factId(parsed.paperId), { mode: 'following' }, isFactUnavailable);
  return live?.type === workbookPaperType && explicitIndependentPaper(live.value) && sameJsonValue(workbookPaper(live.value), parsed.paper);
}

export async function isWorkbookMaterialAvailable(storage: Pick<ReadContext, 'fact'>, paper: WorkbookPaper): Promise<boolean> {
  return paper.materialId === null || Boolean(await openFactOrNull(storage, factId(paper.materialId), { mode: 'following' }, isFactUnavailable));
}
