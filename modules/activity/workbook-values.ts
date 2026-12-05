import { canonicalJsonString, factId, isJson, type FactId, type FactRevisionBasis, type Json, type JsonObject, type Revision } from '@mangekyo/kernel';
import { parseTextbookBasis, type TextbookBasis } from '@mangekyo/module-content/facts/asset-contract';
import { parseCodeTestSuiteRule, pythonTemplateSlotIds } from '@mangekyo/module-content/facts/code-sandbox-contract';
import { questionTopologyInputs, type QuestionTopologyInput } from '@mangekyo/module-content/facts/question-release';
import { absRational, compareRationals, numericAnswerRational, subtractRationals } from '@mangekyo/module-content/facts/parse';
import { assessmentRelease, isAssessmentErrorStage, type AssessmentErrorStage, type AssessmentRelease } from './assessment-values.ts';
import {
  checkWorkbookAttachmentsBasis,
  checkWorkbookQuestionAttachments,
  parseWorkbookAttemptBasis,
  parseWorkbookQuestionAttachments,
  type WorkbookQuestionAttachmentViews,
  type WorkbookQuestionAttachments,
} from './workbook-attachments.ts';
import { isStorable, recordParser, textValue, utcTimestamp } from './validation.ts';
import { intakeWorkbookDiagram, type IntakeWorkbookDiagram } from '@mangekyo/module-capture/facts/intake-question-cards';
import { workbookDiagramOverlay, type WorkbookDiagramOverlay } from './workbook-diagram.ts';
const pinnedPromptLimit = 8000;
const pinnedAnswerLimit = 4000;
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
const requestPattern = /^[A-Za-z0-9_-]{8,100}$/;
const questionIdPattern = /^[A-Za-z0-9_-]{1,40}$/;
const rubricVersionPattern = /^rubric-v[1-9][0-9]{0,3}$/;
const maxQuestions = 100;
export type WorkbookSourceQuestionRef = {
  readonly id: string; readonly rev: Revision;
};
type WorkbookQuestionCore = {
  id: string; prompt: string; explanation: string | null; sourceQuestionRef?: WorkbookSourceQuestionRef;
  sharedMaterials?: readonly JsonObject[];
};
type InlineWorkbookQuestionCore = WorkbookQuestionCore & { diagramOverlay?: WorkbookDiagramOverlay; intakeDiagram?: IntakeWorkbookDiagram };
export type WorkbookNumericQuestion = InlineWorkbookQuestionCore & {
  kind: 'numeric'; answer: number; tolerance: number; unit: string | null;
};
export type WorkbookExactQuestion = InlineWorkbookQuestionCore & {
  kind: 'exact'; answers: string[]; selfCheck: boolean;
};
export type WorkbookRubricQuestion = InlineWorkbookQuestionCore & {
  kind: 'rubric'; rubric: string; rubricVersion: string;
};
export type WorkbookBankQuestion = WorkbookQuestionCore & {
  kind: 'bank'; sourceQuestionRef: WorkbookSourceQuestionRef; sourceAccessEpoch: string; interaction?: JsonObject;
  blocks?: readonly JsonObject[];
  sharedMaterials: readonly JsonObject[]; sourceBasis: readonly TextbookBasis[];
  verification: JsonObject; explanation: null;
};
export type WorkbookQuestion =
  | WorkbookNumericQuestion
  | WorkbookExactQuestion
  | WorkbookRubricQuestion
  | WorkbookBankQuestion;
export function sourceQuestionRef(value: unknown): WorkbookSourceQuestionRef | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('来源题目引用必须是 {id, rev}。');
  }
  const row = value as Record<string, unknown>;
  if (row.id === undefined || row.rev === undefined) {
    throw new Error('来源题目引用必须是 {id, rev}。');
  }
  if (typeof row.id !== 'string' || !row.id) throw new Error('来源题目标识无效。');
  if (typeof row.rev !== 'number' || !Number.isSafeInteger(row.rev) || row.rev < 1 || row.rev > 2_147_483_647) {
    throw new Error('来源题目版本无效。');
  }
  try {
    return { id: factId(row.id), rev: row.rev as Revision };
  } catch {
    throw new Error('来源题目标识无效。');
  }
}
export function sharedMaterialWitnesses(materials: readonly JsonObject[] | undefined): readonly TextbookBasis[] {
  if (!materials?.length) return [];
  const seen = new Map<string, TextbookBasis>();
  for (const [w] of materials.map(e => parseTextbookBasis([e.source]))) {
    const k = `${w!.id}:${w!.rev}`, held = seen.get(k);
    if (held && (held.type !== w!.type || held.epoch !== w!.epoch)) throw new Error('共享材料来源见证冲突。');
    if (!held) seen.set(k, w!);
  }
  return [...seen.values()];
}

export function workbookBankReference(value: unknown) {
  const row = record(value);
  return Object.keys(row).length === 1 ? sourceQuestionRef(row.sourceQuestionRef) : undefined;
}
export type WorkbookPaper = {
  title: string; materialId: string | null; savedAt: string; questions: WorkbookQuestion[];
  assessmentRelease?: AssessmentRelease;
};
export function independentlyAuthoredPaper(paper: WorkbookPaper): boolean {
  return paper.materialId === null && paper.questions.every(question => !question.sourceQuestionRef);
}
export type WorkbookDraft = Omit<WorkbookPaper, 'savedAt' | 'assessmentRelease'>;
export type WorkbookAnswer = number | string | null;
export type WorkbookExpected =
  | { kind: 'numeric'; value: number; tolerance: number; unit: string | null }
  | { kind: 'exact'; values: string[] }
  | { kind: 'rubric'; rubric: string; rubricVersion: string };
export type WorkbookFeedback = {
  questionId: string; result: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unanswered' | 'self-check';
  answer: WorkbookAnswer; expected: WorkbookExpected; explanation: string | null;
};
type WorkbookAttemptFeedback = Omit<WorkbookFeedback, 'expected'> & { expected: WorkbookExpected | null; errorStage?: WorkbookErrorStage };
export type WorkbookPacingV1 = {
  version: 1;
  items: ({
    questionId: string; effectiveDurationMs: number;
  } & ({ skipped: false; returned: false } | { skipped: true; returned: boolean }))[];
};
type WorkbookPacingFields = {
  paperRev?: Revision; pacing?: WorkbookPacingV1;
};
export type WorkbookPreSubmitRevisionClaim = {
  readonly draftRequestId: string; readonly paperRev: Revision;
  readonly itemId: string; readonly originalAnswer: string | readonly Json[] | null;
};
export type WorkbookAttempt = {
  paperId: string; requestId: string; submittedAt: string; gradingVersion: string;
  paper: WorkbookPaper; answers: Record<string, WorkbookAnswer>;
  questionAttachments?: WorkbookQuestionAttachments; basis?: readonly FactRevisionBasis[];
  feedback: WorkbookAttemptFeedback[]; effectiveDurationMs?: number;
  assessmentConsent?: typeof workbookAssessmentConsent | string[]; preSubmitRevised?: true;
} & WorkbookPacingFields;
export type WorkbookAttemptRequest = {
  paperId: string; requestId: string; submittedAt: string; answers: Record<string, string | readonly Json[] | null>;
  questionAttachments?: WorkbookQuestionAttachments; effectiveDurationMs?: number;
  assessmentConsent?: typeof workbookAssessmentConsent | string[]; preSubmitRevisions?: readonly WorkbookPreSubmitRevisionClaim[];
} & WorkbookPacingFields;
type InlineQuestionView = Pick<InlineWorkbookQuestionCore, 'id' | 'prompt' | 'sourceQuestionRef' | 'sharedMaterials' | 'diagramOverlay'> & {
  readonly blocks?: readonly JsonObject[];
};
export type WorkbookQuestionView =
  | (InlineQuestionView & { kind: 'numeric'; unit: string | null })
  | (InlineQuestionView & { kind: 'exact'; selfCheck: boolean })
  | (InlineQuestionView & { kind: 'rubric'; rubricVersion: string })
  | { id: string; kind: 'bank'; prompt: string; selfCheck: false
      sourceQuestionRef: WorkbookSourceQuestionRef
      responseSchema: AssessmentRelease['items'][number]['slots']
      sharedMaterials: readonly JsonObject[]
      blocks?: readonly JsonObject[];
      topologyInputs?: readonly QuestionTopologyInput[];
      interaction?: JsonObject; requiresAssessmentConsent?: true; codeSandbox?: true | {
        readonly slotId: string; readonly path: string; readonly templateCode: string; readonly slotIds: readonly string[];
      }; codeLanguage?: string };
export type WorkbookSourceView = {
  id: string; title: string | null; available: boolean;
};
export type WorkbookSummary = {
  id: string; title: string; questionCount: number; savedAt: string;
  sourceId: string | null; sourceTitle: string | null; attemptCount: number; lastAttemptAt: string | null;
};
export type WorkbookAttemptView = {
  id: string; rev?: Revision; correctionItemIds?: string[]; correctedItemIds?: string[];
  requestId: string; submittedAt: string; gradingVersion: string; answers: Record<string, WorkbookAnswer>;
  questionAttachments?: WorkbookQuestionAttachmentViews; effectiveDurationMs?: number;
  feedback: WorkbookAttemptFeedback[]; assessments: WorkbookRubricAssessmentView[];
  correctCount: number; total: number; preSubmitRevised?: true;
} & WorkbookPacingFields;
export type WorkbookAssessmentVerdict = 'correct' | 'partial' | 'incorrect' | 'pending';
export type WorkbookErrorStage = AssessmentErrorStage;
export type WorkbookRubricAssessment = {
  attemptId: string; paperId: string; questionId: string; requestId: string;
  assessedAt: string; assessmentVersion: string; consent?: typeof workbookAssessmentConsent; publicSearchQuery?: string;
  rubricVersion: string; rubric: string; providerBaseUrl: string;
  requestedModel?: string; providerId?: string; providerProtocol?: string; verdict: WorkbookAssessmentVerdict;
  score?: { earned: number; maximum: number }; errorStage?: WorkbookErrorStage;
  feedback: string; evidence: string[]; trace: string[]; reportedModel?: string;
};
export type WorkbookRubricAssessmentView = WorkbookRubricAssessment & { id: string };
export type WorkbookAssessmentRequest = Pick<WorkbookRubricAssessment,
  'requestId' | 'questionId' | 'publicSearchQuery' | 'providerBaseUrl'> & { consent: typeof workbookAssessmentConsent };
export type WorkbookDetail = {
  id: string; revision?: Revision; pacingVersion?: 1; sealedPractice?: true; title: string; savedAt: string;
  source: WorkbookSourceView | null; questions: WorkbookQuestionView[]; attempts: WorkbookAttemptView[];
};
const record = recordParser(() => new Error('试卷记录格式无效。'));
const text = (value: unknown, label: string, limit: number, preserveWhitespace = false): string =>
  textValue(value, reason => new Error(reason === 'type' ? `${label}必须是文字。` : `${label}长度无效。`),
    { limit, preserveWhitespace, trimBeforeStorage: !preserveWhitespace });
function optionalText(value: unknown, label: string, limit: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`${label}必须是文字。`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > limit || !isStorable(trimmed)) throw new Error(`${label}长度无效。`);
  return trimmed;
}
function numberValue(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label}必须是数字。`);
  }
  return value === 0 ? 0 : value;
}
function jsonObject(value: unknown): JsonObject {
  const row = record(value);
  if (!isJson(row)) throw new Error('冻结题项数据无效。');
  return row;
}
function timestamp(value: unknown, label: string): string {
  return utcTimestamp(value, () => new Error(`${label}格式无效。`), true);
}
function materialReference(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('来源材料标识无效。');
  return factId(value);
}
function alternatives(value: unknown, limit: number): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    throw new Error('精确答案至少需要一条，最多二十条。');
  }
  const seen = new Set<string>();
  const answers = value.map((entry, index) => {
    const answer = text(entry, `第 ${index + 1} 条精确答案`, limit);
    const key = normalizeExact(answer);
    if (seen.has(key)) throw new Error('精确答案不能重复。');
    seen.add(key);
    return answer;
  });
  return answers;
}
function draftQuestion(value: unknown, index: number, stored = false): WorkbookQuestion {
  const row = record(value);
  const kind = row.kind;
  const source = sourceQuestionRef(row.sourceQuestionRef);
  if (row.diagramOverlay !== undefined && (kind === 'bank' || source))
    throw new Error('图形作答区须由试卷作者随本卷题面提供。');
  const prompt = text(row.prompt, `第 ${index + 1} 题题面`, source ? pinnedPromptLimit : 4000, !!source);
  const explanation = optionalText(row.explanation, `第 ${index + 1} 题解析`, 4000);
  const optionalShared = row.sharedMaterials === undefined
    ? undefined
    : (() => {
      if (!Array.isArray(row.sharedMaterials) || row.sharedMaterials.length > 16) throw new Error(`第 ${index + 1} 题共享材料无效。`);
      const parsed = row.sharedMaterials.map(jsonObject);
      if (parsed.length && kind !== 'bank') {
        try { sharedMaterialWitnesses(parsed); }
        catch { throw new Error(`第 ${index + 1} 题共享材料缺少有效来源见证。`); }
      }
      return parsed.length ? parsed : undefined;
    })();
  const shared = optionalShared === undefined ? {} : { sharedMaterials: optionalShared };
  const id = `q${index + 1}`;
  if (kind === 'bank' && stored) {
    const { sourceAccessEpoch, sourceBasis, verification, interaction, sharedMaterials, blocks } = row;
    if (!source || typeof sourceAccessEpoch !== 'string' || !/^(0|[1-9][0-9]*)$/.test(sourceAccessEpoch) ||
        !Array.isArray(sharedMaterials) || (blocks !== undefined && !Array.isArray(blocks)))
      throw new Error('题库发放记录无效。');
    return { id, kind, prompt, explanation: null, sourceQuestionRef: source, sourceAccessEpoch,
      sourceBasis: parseTextbookBasis(sourceBasis), verification: jsonObject(verification),
      ...(blocks === undefined ? {} : { blocks: blocks.map(jsonObject) }),
      ...(interaction === undefined ? {} : { interaction: jsonObject(interaction) }),
      sharedMaterials: sharedMaterials.map(jsonObject) };
  }
  const diagram = {
    ...(row.diagramOverlay === undefined ? {} : { diagramOverlay: workbookDiagramOverlay(row.diagramOverlay) }),
    ...(row.intakeDiagram === undefined ? {} : { intakeDiagram: intakeWorkbookDiagram(row.intakeDiagram) }),
  };
  if (kind === 'numeric') {
    const tolerance = numberValue(row.tolerance, `第 ${index + 1} 题容差`);
    if (tolerance < 0) throw new Error('容差不能小于零。');
    return {
      id,
      kind,
      prompt,
      answer: numberValue(row.answer, `第 ${index + 1} 题答案`),
      tolerance,
      unit: optionalText(row.unit, `第 ${index + 1} 题单位`, 40),
      explanation,
      ...shared,
      ...diagram,
      ...(source === undefined ? {} : { sourceQuestionRef: source }),
    };
  }
  if (kind === 'exact') {
    if (row.selfCheck !== undefined && typeof row.selfCheck !== 'boolean') {
      throw new Error(`第 ${index + 1} 题自评设置无效。`);
    }
    return {
      id,
      kind,
      prompt,
      answers: alternatives(row.answers, source ? pinnedAnswerLimit : 500),
      selfCheck: row.selfCheck === true,
      explanation,
      ...shared,
      ...diagram,
      ...(source === undefined ? {} : { sourceQuestionRef: source }),
    };
  }
  if (kind === 'rubric') {
    if (stored) {
      if (typeof row.rubricVersion !== 'string' || !rubricVersionPattern.test(row.rubricVersion)) {
        throw new Error(`第 ${index + 1} 题评分标准版本无效。`);
      }
    } else if (row.rubricVersion !== undefined && row.rubricVersion !== workbookRubricVersion) {
      throw new Error(`第 ${index + 1} 题评分标准版本无效。`);
    }
    return {
      id,
      kind,
      prompt,
      rubric: text(row.rubric, `第 ${index + 1} 题评分标准`, 8000),
      rubricVersion: stored ? String(row.rubricVersion) : workbookRubricVersion,
      explanation,
      ...shared,
      ...diagram,
      ...(source === undefined ? {} : { sourceQuestionRef: source }),
    };
  }
  throw new Error(`第 ${index + 1} 题类型无效。`);
}
function storedQuestion(value: unknown, index: number): WorkbookQuestion {
  const row = record(value);
  const id = row.id;
  if (typeof id !== 'string' || !questionIdPattern.test(id)) {
    throw new Error(`第 ${index + 1} 题标识无效。`);
  }
  const parsed = draftQuestion({...row, id: undefined}, index, true);
  return { ...parsed, id };
}
function questionList(value: unknown, error: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxQuestions) throw new Error(error);
  return value;
}
export function workbookDraft(input: unknown, bank?: ReadonlyMap<number, WorkbookBankQuestion>): WorkbookDraft {
  const row = record(input);
  return {
    title: text(row.title, '试卷标题', 240), materialId: materialReference(row.materialId),
    questions: questionList(row.questions, '一份试卷需要 1 到 100 道题。')
      .map((question, index) => bank?.get(index) ?? draftQuestion(question, index)),
  };
}
export function workbookPaper(input: unknown): WorkbookPaper {
  const row = record(input);
  const parsed = questionList(row.questions, '试卷题目数量无效。').map(storedQuestion);
  const ids = new Set(parsed.map(({ id }) => id));
  if (ids.size !== parsed.length) throw new Error('试卷题目标识重复。');
  const release = row.assessmentRelease === undefined ? undefined : assessmentRelease(row.assessmentRelease);
  if (parsed.some(item => item.kind === 'bank' && !release?.items.some(({ itemId }) => itemId === item.id)))
    throw new Error('题库题项缺少冻结评估契约。');
  return {
    title: text(row.title, '试卷标题', 240), materialId: materialReference(row.materialId),
    savedAt: timestamp(row.savedAt, '保存时间'), questions: parsed,
    ...(release === undefined ? {} : { assessmentRelease: release }),
  };
}
export function workbookRequestId(value: unknown): string {
  if (typeof value !== 'string' || !requestPattern.test(value)) {
    throw new Error('请求标识无效。');
  }
  return value;
}
export function workbookAttemptRequest(input: unknown, mounted?: { paperId: FactId; submittedAt: string }): WorkbookAttemptRequest {
  const row = record(input);
  const answers = record(row.answers);
  const given: WorkbookAttemptRequest['answers'] = {};
  for (const [key, value] of Object.entries(answers)) {
    if (value !== null && typeof value !== 'string' && !(Array.isArray(value) && isJson(value))) {
      throw new Error('作答内容无效。');
    }
    given[key] = value;
  }
  const questionAttachments = parseWorkbookQuestionAttachments(row.questionAttachments);
  return {
    paperId: mounted?.paperId ?? factId(String(row.paperId)), requestId: workbookRequestId(row.requestId),
    submittedAt: timestamp(mounted?.submittedAt ?? row.submittedAt, '提交时间'), answers: given,
    ...(questionAttachments === undefined ? {} : { questionAttachments }),
    ...workbookPacingFields(row),
    ...assessmentConsent(row.assessmentConsent),
    ...workbookPreSubmitRevisions(row.preSubmitRevisions),
  };
}
function duration(value: unknown, minimum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > 86_400_000) {
    throw new Error(`有效用时须为 ${minimum} 毫秒至 24 小时之间的整数毫秒。`);
  }
  return value;
}
function workbookPacingFields(row: Record<string, unknown>): WorkbookPacingFields & Pick<WorkbookAttempt, 'effectiveDurationMs'> {
  const result: WorkbookPacingFields & Pick<WorkbookAttempt, 'effectiveDurationMs'> = {};
  if (row.paperRev !== undefined) {
    if (typeof row.paperRev !== 'number' || !Number.isSafeInteger(row.paperRev) || row.paperRev < 1 || row.paperRev > 2_147_483_647) {
      throw new Error('交卷卷版无效。');
    }
    result.paperRev = row.paperRev as Revision;
  }
  if (row.effectiveDurationMs !== undefined) {
    result.effectiveDurationMs = duration(row.effectiveDurationMs, result.paperRev === undefined ? 1 : 0);
  }
  if (row.pacing === undefined) return result;
  if (result.paperRev === undefined || result.effectiveDurationMs === undefined) {
    throw new Error('逐题过程需要卷版和整卷有效用时。');
  }
  const pacing = record(row.pacing);
  if (pacing.version !== 1 || Object.keys(pacing).length !== 2 || !Array.isArray(pacing.items) || pacing.items.length > maxQuestions) {
    throw new Error('逐题过程版本或行数无效。');
  }
  const items: WorkbookPacingV1['items'] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const value of pacing.items) {
    const { questionId, effectiveDurationMs, skipped, returned, ...extra } = record(value);
    if (typeof questionId !== 'string' || !questionIdPattern.test(questionId) || seen.has(questionId)) {
      throw new Error('逐题过程题位无效或重复。');
    }
    if (typeof skipped !== 'boolean' || typeof returned !== 'boolean' || (!skipped && returned) || Object.keys(extra).length) {
      throw new Error('逐题过程的跳过或返回标记无效。');
    }
    const ms = duration(effectiveDurationMs, 0);
    seen.add(questionId);
    total += ms;
    items.push(skipped
      ? { questionId, effectiveDurationMs: ms, skipped, returned }
      : { questionId, effectiveDurationMs: ms, skipped, returned: false });
  }
  if (total > result.effectiveDurationMs) throw new Error('逐题有效用时总和超过了整卷有效用时。');
  result.pacing = { version: 1, items };
  return result;
}
export function checkWorkbookPacingItems(paper: WorkbookPaper, pacing: WorkbookPacingV1 | undefined) {
  if (!pacing) return;
  const positions = new Set(paper.questions.map(question => question.id));
  if (pacing.items.some(item => !positions.has(item.questionId))) {
    throw new Error('逐题过程包含当前卷版没有的题位。');
  }
}
export function mayAssessItem(consent: boolean | string[] | typeof workbookAssessmentConsent | undefined, itemId: string) {
  return consent === true || consent === workbookAssessmentConsent || (Array.isArray(consent) && consent.includes(itemId));
}
function assessmentConsent(value: unknown): Pick<WorkbookAttemptRequest, 'assessmentConsent'> {
  if (value === undefined) return {};
  if (Array.isArray(value) && value.length <= 100 && value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 240))
    return { assessmentConsent: [...new Set<string>(value)].sort() };
  if (value !== workbookAssessmentConsent) throw new Error('自动评阅授权格式无效。');
  return { assessmentConsent: value };
}
function workbookPreSubmitRevisions(value: unknown): Pick<WorkbookAttemptRequest, 'preSubmitRevisions'> {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length > maxQuestions) {
    throw new Error('交卷自检记录无效。');
  }
  const items: WorkbookPreSubmitRevisionClaim[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const { draftRequestId, paperRev, itemId, originalAnswer, ...extra } = record(entry);
    if (Object.keys(extra).length) throw new Error('交卷自检记录包含未知字段。');
    const requestId = workbookRequestId(draftRequestId);
    if (typeof paperRev !== 'number' || !Number.isSafeInteger(paperRev) || paperRev < 1 || paperRev > 2_147_483_647) {
      throw new Error('交卷自检卷版无效。');
    }
    if (typeof itemId !== 'string' || !questionIdPattern.test(itemId) || seen.has(itemId)) {
      throw new Error('交卷自检题位无效或重复。');
    }
    if (originalAnswer !== null && typeof originalAnswer !== 'string' && !(Array.isArray(originalAnswer) && isJson(originalAnswer))) {
      throw new Error('交卷自检原答格式无效。');
    }
    seen.add(itemId);
    items.push({ draftRequestId: requestId, paperRev: paperRev as Revision, itemId, originalAnswer });
  }
  return { preSubmitRevisions: items };
}
function storedPreSubmitRevised(value: unknown): Pick<WorkbookAttempt, 'preSubmitRevised'> {
  if (value === undefined) return {};
  if (value !== true) throw new Error('交卷自检改写标记无效。');
  return { preSubmitRevised: true };
}
export function normalizeExactWorkbookAnswer(value: string): string {
  return normalizeExact(value);
}
export function workbookAssessmentRequest(input: unknown): WorkbookAssessmentRequest {
  const row = record(input);
  if (row.consent !== workbookAssessmentConsent) {
    throw new Error('请明确同意本次评分标准批改。');
  }
  const questionId = row.questionId;
  if (typeof questionId !== 'string' || !questionIdPattern.test(questionId)) {
    throw new Error('题目标识无效。');
  }
  return {
    requestId: workbookRequestId(row.requestId),
    questionId,
    consent: workbookAssessmentConsent,
    ...(row.publicSearchQuery ? {publicSearchQuery: text(row.publicSearchQuery, '公开检索词', 400)} : {}),
    providerBaseUrl: text(row.providerBaseUrl, '模型端点', 2000),
  };
}
function normalizeExact(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ');
}
export function isStandaloneWorkbookPaper(value: unknown) {
  try {
    const { materialId, assessmentRelease, questions } = workbookPaper(value);
    return materialId === null && !assessmentRelease && questions.every(question => !question.sourceQuestionRef);
  } catch {
    return false;
  }
}
export function sameWorkbookJson(left: unknown, right: unknown): boolean {
  return canonicalJsonString(left, { omitUndefined: true }) === canonicalJsonString(right, { omitUndefined: true });
}
export function normalizeWorkbookAnswer(
  paper: WorkbookPaper, question: WorkbookQuestion, supplied: unknown, index: number,
): WorkbookAnswer {
  const item = question.kind === 'bank' ? paper.assessmentRelease?.items.find(entry => entry.itemId === question.id) : undefined;
  const slot = item?.slots.length === 1 ? item.slots[0] : undefined;
  const plainText = slot?.fields.length === 1 && slot.fields[0]?.kind === 'text' && slot.fields[0].path === '';
  const raw = item && !plainText && Array.isArray(supplied) && isJson(supplied) ? JSON.stringify(supplied) : supplied;
  if (raw !== null && typeof raw !== 'string') throw new Error(`第 ${index + 1} 题作答格式无效。`);
  const isCode = item?.criteria.some(c => c.evaluator.id === 'code-test-suite') ?? false;
  const trimmed = raw === null ? null : raw.trim() ? (isCode ? raw : raw.trim()) : null;
  if (question.kind === 'numeric') {
    if (trimmed === null) return null;
    if (numericAnswerRational(trimmed) === null) throw new Error(`第 ${index + 1} 题需要一个数字。`);
    const parsed = Number(trimmed);
    return String(parsed) === trimmed ? parsed : trimmed;
  }
  return trimmed;
}
export function gradeWorkbook(
  paper: WorkbookPaper, input: unknown, questionAttachments?: WorkbookQuestionAttachments,
): { answers: Record<string, WorkbookAnswer>; feedback: WorkbookAttemptFeedback[] } {
  const row = record(input);
  const byId = new Map(paper.questions.map((question) => [question.id, question]));
  for (const key of Object.keys(row)) {
    if (!byId.has(key)) throw new Error('作答与这份试卷不匹配。');
  }
  checkWorkbookQuestionAttachments(new Set(byId.keys()), questionAttachments);
  const answers: Record<string, WorkbookAnswer> = {};
  const feedback: WorkbookAttemptFeedback[] = [];
  paper.questions.forEach((question, index) => {
    const supplied = row[question.id] ?? null;
    const hasAttachment = (questionAttachments?.[question.id]?.length ?? 0) > 0;
    const normalized = normalizeWorkbookAnswer(paper, question, supplied, index);
    const entry = (result: WorkbookAttemptFeedback['result'], answer: WorkbookAnswer, expected: WorkbookExpected | null) => {
      answers[question.id] = answer;
      feedback.push({ questionId: question.id, result, answer, expected, explanation: question.explanation });
    };
    if (question.kind === 'numeric') {
      const actual = normalized === null ? null : numericAnswerRational(normalized);
      const expected = numericAnswerRational(question.answer);
      const tolerance = numericAnswerRational(question.tolerance);
      const result = actual === null
        ? (hasAttachment ? 'pending' : 'unanswered')
        : expected && tolerance && compareRationals(absRational(subtractRationals(actual, expected)), tolerance) <= 0
          ? 'correct' : 'incorrect';
      entry(result, normalized, {
        kind: 'numeric', value: question.answer, tolerance: question.tolerance, unit: question.unit,
      });
      return;
    }
    if (question.kind === 'rubric' || question.kind === 'bank') {
      const answer = normalized as string | null;
      entry(answer === null && !hasAttachment ? 'unanswered' : 'pending', answer,
        question.kind === 'bank' ? null
          : { kind: 'rubric', rubric: question.rubric, rubricVersion: question.rubricVersion });
      return;
    }
    const answer = normalized as string | null;
    const result = answer === null
      ? (hasAttachment ? (question.selfCheck ? 'self-check' : 'pending') : 'unanswered')
      : question.selfCheck
        ? 'self-check'
        : question.answers.some((expected) => normalizeExact(expected) === normalizeExact(answer))
          ? 'correct'
          : 'incorrect';
    entry(result, answer, { kind: 'exact', values: [...question.answers] });
  });
  if (feedback.every(({ result }) => result === 'unanswered')) {
    throw new Error('请至少作答一题再交卷。');
  }
  return { answers, feedback };
}
function parsedAnswer(question: WorkbookQuestion, value: unknown, index: number): WorkbookAnswer {
  if (value === null) return null;
  if (question.kind === 'numeric') {
    if ((typeof value !== 'number' && typeof value !== 'string') || numericAnswerRational(value) === null) {
      throw new Error(`第 ${index + 1} 题归档答案无效。`);
    }
    return value === 0 ? 0 : value;
  }
  if (typeof value !== 'string') throw new Error(`第 ${index + 1} 题归档答案无效。`);
  return value;
}
function storedExpected(
  question: WorkbookQuestion, value: unknown, index: number,
): WorkbookExpected | null {
  const invalid = () => new Error(`第 ${index + 1} 题归档参考答案无效。`);
  if (question.kind === 'bank') {
    if (value !== null) throw new Error('题库的私有规则保存在冻结评估契约中。');
    return null;
  }
  const row = record(value);
  if (question.kind === 'numeric') {
    if (row.kind !== 'numeric' || typeof row.value !== 'number' || !Number.isFinite(row.value) ||
        typeof row.tolerance !== 'number' || !Number.isFinite(row.tolerance) || row.tolerance < 0) {
      throw invalid();
    }
    return {
      kind: 'numeric', value: row.value, tolerance: row.tolerance,
      unit: optionalText(row.unit, `第 ${index + 1} 题归档单位`, 40),
    };
  }
  if (row.kind !== 'exact' || !Array.isArray(row.values) || row.values.length === 0) {
    if (row.kind !== 'rubric' || typeof row.rubric !== 'string' ||
        typeof row.rubricVersion !== 'string' || !rubricVersionPattern.test(row.rubricVersion)) {
      throw invalid();
    }
    return {
      kind: 'rubric', rubric: text(row.rubric, `第 ${index + 1} 题归档评分标准`, 8000),
      rubricVersion: row.rubricVersion,
    };
  }
  return {
    kind: 'exact',
    values: row.values.map((entry, answerIndex) =>
      text(entry, `第 ${index + 1} 题第 ${answerIndex + 1} 条参考答案`, question.sourceQuestionRef ? pinnedAnswerLimit : 500),
    ),
  };
}
export function workbookAttempt(input: unknown): WorkbookAttempt {
  const row = record(input);
  const pap = workbookPaper(row.paper);
  const paperId = factId(String(row.paperId));
  const requestId = workbookRequestId(row.requestId);
  const submittedAt = timestamp(row.submittedAt, '提交时间');
  if (row.gradingVersion !== workbookGradingVersion && row.gradingVersion !== workbookRubricGradingVersion) {
    throw new Error('这份作答的判分版本不被识别。');
  }
  const storedAnswers = record(row.answers);
  const storedKeys = new Set(Object.keys(storedAnswers));
  if (storedKeys.size !== pap.questions.length || !pap.questions.every(question => storedKeys.has(question.id))) {
    throw new Error('归档作答与试卷不匹配。');
  }
  const answers = Object.fromEntries(pap.questions.map((question, index) => [
    question.id,
    parsedAnswer(question, storedAnswers[question.id] ?? null, index),
  ])) as Record<string, WorkbookAnswer>;
  const questionAttachments = parseWorkbookQuestionAttachments(row.questionAttachments);
  const basis = parseWorkbookAttemptBasis(row.basis);
  checkWorkbookQuestionAttachments(storedKeys, questionAttachments);
  checkWorkbookAttachmentsBasis(questionAttachments, basis);
  if (!Array.isArray(row.feedback) || row.feedback.length !== pap.questions.length) {
    throw new Error('归档反馈与题目不匹配。');
  }
  const feedbackById = new Map<string, WorkbookAttemptFeedback>();
  row.feedback.forEach((entry, index) => {
    const item = record(entry);
    const questionId = item.questionId;
    if (typeof questionId !== 'string') throw new Error('归档反馈缺少题目标识。');
    const question = pap.questions.find((candidate) => candidate.id === questionId);
    if (!question) throw new Error('归档反馈与题目不匹配。');
    const result = item.result;
    if (
      result !== 'correct' &&
      result !== 'incorrect' &&
      result !== 'partial' &&
      result !== 'pending' &&
      result !== 'unanswered' &&
      result !== 'self-check'
    ) {
      throw new Error('归档反馈结果无效。');
    }
    const answer = parsedAnswer(question, item.answer, index);
    const hasAttachment = (questionAttachments?.[question.id]?.length ?? 0) > 0;
    const answered = answer !== null || hasAttachment;
    const mismatch = () => new Error('归档反馈与作答不匹配。');
    if (!sameWorkbookJson(answer, answers[question.id]) || answered !== (result !== 'unanswered')) {
      throw mismatch();
    }
    if (question.kind === 'exact' && question.selfCheck && answered && result !== 'self-check') {
      throw new Error('归档自评题不应被系统判分。');
    }
    if ((question.kind === 'rubric' || question.kind === 'bank') && result !== (answered ? 'pending' : 'unanswered')) {
      throw new Error('归档评分标准题应保持待评估。');
    }
    if (
      (question.kind === 'numeric' ||
        (question.kind === 'exact' && !question.selfCheck) ||
        (question.kind === 'exact' && question.selfCheck && result === 'partial')) &&
      (result === 'self-check' || result === 'partial' || (result === 'pending' && !(answer === null && hasAttachment)))
    ) {
      throw new Error('归档反馈结果无效。');
    }
    const expected = storedExpected(question, item.expected, index);
    if (feedbackById.has(questionId)) throw new Error('归档反馈题目重复。');
    feedbackById.set(questionId, {
      questionId, result, answer, expected,
      explanation: optionalText(item.explanation, `第 ${index + 1} 题归档解析`, 4000),
    });
  });
  const feedback = pap.questions.map((question) => {
    const item = feedbackById.get(question.id);
    if (!item) throw new Error('归档反馈与题目不匹配。');
    return item;
  });
  const pacing = workbookPacingFields(row);
  checkWorkbookPacingItems(pap, pacing.pacing);
  return {
    paperId, requestId, submittedAt,
    gradingVersion: row.gradingVersion, paper: pap, answers,
    ...(questionAttachments === undefined ? {} : { questionAttachments }),
    ...(basis === undefined ? {} : { basis }),
    feedback, ...pacing,
    ...assessmentConsent(row.assessmentConsent),
    ...storedPreSubmitRevised(row.preSubmitRevised),
  };
}
export function workbookQuestionView(question: WorkbookQuestion, release?: AssessmentRelease,
  mount?: { readonly id: string; readonly rev: number }): WorkbookQuestionView {
  const base = { id: question.id, prompt: question.prompt };
  const source = question.sourceQuestionRef;
  const ref = source === undefined ? {} : { sourceQuestionRef: source };
  const shared = question.sharedMaterials?.length ? { sharedMaterials: question.sharedMaterials } : {};
  const diagram = question.kind === 'bank' ? {} : {
    ...(question.diagramOverlay ? { diagramOverlay: question.diagramOverlay } : {}),
    ...(question.intakeDiagram && mount ? { blocks: [{ kind: 'image', id: 'diagram', alt: '原卷图式',
      workbook: { ...mount, itemId: question.id } }] } : {}),
  };
  if (question.kind === 'numeric') {
    return { ...base, kind: 'numeric', unit: question.unit, ...shared, ...ref, ...diagram };
  }
  if (question.kind === 'exact') {
    return { ...base, kind: 'exact', selfCheck: question.selfCheck, ...shared, ...ref, ...diagram };
  }
  if (question.kind === 'bank') {
    const item = release?.items.find(({ itemId }) => itemId === question.id);
    if (!item) throw new Error('题库题项缺少作答位。');
    const codeCriterion = item.criteria.find(c => c.evaluator.id === 'code-test-suite' && c.evaluator.version === '1');
    const suite = codeCriterion && parseCodeTestSuiteRule(codeCriterion);
    const address = codeCriterion?.inputs[0];
    const template = suite?.templateCode;
    const codeSandbox = address && template !== undefined
      ? { slotId: address.slotId, path: address.path, templateCode: template, slotIds: pythonTemplateSlotIds(template) }
      : true as const;
    const topologyInputs = questionTopologyInputs(item.criteria, item.slots);
    return { ...base, kind: 'bank', selfCheck: false, sourceQuestionRef: question.sourceQuestionRef,
      responseSchema: item.slots, sharedMaterials: question.sharedMaterials,
      ...(question.blocks ? { blocks: question.blocks } : {}),
      ...(item.criteria.some(c => c.evaluator.id === 'workbook-text-rubric') ? { requiresAssessmentConsent: true as const } : {}),
      ...(suite ? { codeSandbox, codeLanguage: suite.language } : {}),
      ...(topologyInputs.length ? { topologyInputs } : {}),
      ...(question.interaction === undefined ? {} : { interaction: question.interaction }) };
  }
  return { ...base, kind: 'rubric', rubricVersion: question.rubricVersion, ...shared, ...ref, ...diagram };
}
export function workbookQuestionsView(paper: WorkbookPaper): WorkbookQuestionView[] {
  return paper.questions.map(question => workbookQuestionView(question, paper.assessmentRelease));
}
export function workbookCorrectCount(feedback: readonly Pick<WorkbookFeedback, 'result'>[]): number {
  return feedback.filter(({ result }) => result === 'correct').length;
}
const assessmentVerdicts = ['correct', 'partial', 'incorrect', 'pending'] as const;
function verdict(value: unknown): WorkbookAssessmentVerdict {
  const match = assessmentVerdicts.find(option => option === value);
  if (match === undefined) throw new Error('评分标准批改结果无效。');
  return match;
}
function stringList(value: unknown, label: string, limit = 40, length = 4000): string[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error(`${label}格式无效。`);
  return value.map((entry, index) => text(entry, `${label}第 ${index + 1} 项`, length));
}
export function workbookAssessmentResult(input: unknown): {
  verdict: WorkbookAssessmentVerdict; score?: { earned: number; maximum: number };
  errorStage?: WorkbookErrorStage; feedback: string; evidence: string[]; trace: string[]; reportedModel?: string;
} {
  const row = record(input);
  const reportedModel = optionalText(row.reportedModel, '模型标识', 240);
  const score = row.score === undefined ? undefined : record(row.score);
  if (score && (typeof score.earned !== 'number' || typeof score.maximum !== 'number' ||
      !Number.isFinite(score.earned) || !Number.isFinite(score.maximum) || score.maximum <= 0 || score.earned < 0 || score.earned > score.maximum)) {
    throw new Error('批改得分无效。');
  }
  const verdict_ = verdict(row.verdict);
  const evidence = stringList(row.evidence, '批改依据');
  const errorStage = row.errorStage === undefined ? undefined : row.errorStage;
  if (errorStage !== undefined &&
      (!isAssessmentErrorStage(errorStage) ||
       (verdict_ !== 'incorrect' && verdict_ !== 'partial') ||
       !evidence.length ||
       (score !== undefined && Number(score.earned) >= Number(score.maximum)))) {
    throw new Error('错步分类须有错答判定及合法枚举。');
  }
  return {
    verdict: verdict_,
    ...(score ? {score: {earned: Number(score.earned), maximum: Number(score.maximum)}} : {}),
    ...(errorStage === undefined ? {} : { errorStage }),
    feedback: text(row.feedback, '批改说明', 8000),
    evidence,
    trace: stringList(row.trace, '工具轨迹'),
    ...(reportedModel === null ? {} : { reportedModel }),
  };
}
export function workbookRubricAssessment(input: unknown): WorkbookRubricAssessment {
  const row = record(input);
  if (row.assessmentVersion !== workbookRubricAssessmentVersion) {
    throw new Error('评分标准批改版本不被识别。');
  }
  if (typeof row.rubricVersion !== 'string' || !rubricVersionPattern.test(row.rubricVersion)) {
    throw new Error('评分标准版本无效。');
  }
  return {
    attemptId: factId(String(row.attemptId)), paperId: factId(String(row.paperId)),
    questionId: text(row.questionId, '题目标识', 40), requestId: workbookRequestId(row.requestId),
    assessedAt: timestamp(row.assessedAt, '批改时间'), assessmentVersion: workbookRubricAssessmentVersion,
    rubricVersion: row.rubricVersion, rubric: text(row.rubric, '评分标准', 8000),
    providerBaseUrl: text(row.providerBaseUrl, '模型端点', 2000),
    ...(row.requestedModel ? {requestedModel: text(row.requestedModel, '请求模型', 256)} : {}),
    ...(row.providerId ? {providerId: text(row.providerId, '模型配置', 160)} : {}),
    ...(row.providerProtocol ? {providerProtocol: text(row.providerProtocol, '模型协议', 30)} : {}),
    ...(row.consent === workbookAssessmentConsent ? {consent: workbookAssessmentConsent} : {}),
    ...(row.publicSearchQuery ? {publicSearchQuery: text(row.publicSearchQuery, '公开检索词', 400)} : {}),
    ...workbookAssessmentResult(row),
  };
}
