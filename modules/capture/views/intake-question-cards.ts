import { parseFactRevisionBasis, type FactId, type FactRevisionBasis, type FactSnapshot, type JsonObject, type ReadContext } from '@mangekyo/kernel';
import { parseDiagramCropRef, type DiagramCropRef } from '../diagram-crop.ts';
import { intakeDocument, intakeFactType, materialType, type IntakeDocument } from './intake-document.ts';
import { captureRecord, onlyKeys } from '../parse.ts';
import type {
  StructuredPaperComplexity, StructuredPaperOption, StructuredPaperQuestionType,
  StructuredPaperRedInk, StructuredPaperStudentAnswer,
} from '../vision-paper-ocr.ts';

export type IntakeQuestionCard = StructuredPaperComplexity & {
  readonly draftId: string; readonly index: number; readonly number: string;
  readonly kind: StructuredPaperQuestionType; readonly stem: string;
  readonly options: readonly StructuredPaperOption[]; readonly studentAnswer: StructuredPaperStudentAnswer;
  readonly redPenMark: StructuredPaperRedInk; readonly isRedPenError: boolean;
  readonly historicalGrade?: { readonly verdict: 'correct' | 'incorrect'; readonly basis: 'confirmed-reference' | 'verified-question' };
  readonly referenceRev?: number; readonly unclearNotice: string | null;
  readonly defaultSelected: boolean; readonly conceptTags: readonly string[]; readonly pageNumber?: number;
};

type IntakeWorkbookQuestionOverride = {
  readonly draftId: string; readonly stem?: string; readonly options?: readonly StructuredPaperOption[];
  readonly confirmedAnswer?: string | number | null; readonly numericTolerance?: number;
  readonly numericUnit?: string | null; readonly rubric?: string; readonly explanation?: string | null;
};
export type IntakeWorkbookSelection = { readonly title?: string; readonly items: readonly (string | IntakeWorkbookQuestionOverride)[] };
export type IntakeWorkbookDiagram = { readonly draftId: string; readonly source: FactRevisionBasis; readonly diagramCropRef: DiagramCropRef };
type IntakeWorkbookDraftQuestion = { readonly sharedMaterials?: readonly JsonObject[]; readonly intakeDiagram?: IntakeWorkbookDiagram } & (
  | { readonly kind: 'numeric'; readonly prompt: string; readonly answer: number; readonly tolerance: number; readonly unit: string | null; readonly explanation: string | null }
  | { readonly kind: 'exact'; readonly prompt: string; readonly answers: string[]; readonly selfCheck: boolean; readonly explanation: string | null }
  | { readonly kind: 'rubric'; readonly prompt: string; readonly rubric: string; readonly rubricVersion: 'rubric-v1'; readonly explanation: string | null });

const objectiveKinds = new Set<StructuredPaperQuestionType>(['single_choice', 'multiple_choice', 'fill_blank']);
const overrideKeys = ['draftId', 'stem', 'options', 'confirmedAnswer', 'numericTolerance', 'numericUnit', 'rubric', 'explanation'] as const;

export function intakeWorkbookDiagram(value: unknown): IntakeWorkbookDiagram {
  if (typeof value !== 'object' || value === null || !('draftId' in value) || typeof value.draftId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(value.draftId) || !('source' in value) || !('diagramCropRef' in value)) {
    throw new Error('练习题图来源无效。');
  }
  return { draftId: value.draftId, source: parseFactRevisionBasis(value.source), diagramCropRef: parseDiagramCropRef(value.diagramCropRef) };
}

export async function readIntakeWorkbookDiagram(
  read: { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> }, materialId: FactId, image: IntakeWorkbookDiagram,
) {
  const { source, draftId, diagramCropRef } = image;
  const material = await read.fact(materialId, { mode: 'following', requirePurpose: 'teaching' });
  const fact = await read.fact(source.id, { mode: 'pinned', rev: source.rev, requirePurpose: 'teaching' });
  if (material.type !== materialType || fact.type !== intakeFactType || fact.accessEpoch !== source.epoch) return false;
  const doc = intakeDocument(fact.value);
  const ref = doc.extraction.drafts?.questions.find(question => question.draftId === draftId)?.diagramCropRef;
  if (doc.materialId === materialId && ref?.sha256 === diagramCropRef.sha256 && ref.rasterSha256 === diagramCropRef.rasterSha256 &&
      ref.page === diagramCropRef.page && ref.bbox.every((coordinate, i) => coordinate === diagramCropRef.bbox[i])) return fact;
  return undefined;
}

export function isRedPenError(redInk: StructuredPaperRedInk): boolean {
  return redInk.verdict === 'wrong' || redInk.verdict === 'partial' || redInk.correction !== null;
}

function cardsFromDocument(parsed: IntakeDocument): readonly IntakeQuestionCard[] {
  return parsed.extraction.drafts?.questions.map(question => {
    const error = isRedPenError(question.redInk) || (question.parts?.some(part => part.redInk && isRedPenError(part.redInk)) ?? false);
    const notices = [
      question.studentAnswer.status === 'unclear' ? `学生作答看不清${question.studentAnswer.note ? `（${question.studentAnswer.note}）` : ''}` : null,
      question.redInk.verdict === 'unclear' ? '红笔批改看不清' : null,
      question.unclearSegments.length > 0 ? `模糊位置：${question.unclearSegments.join('；')}` : null,
      ...(question.parts ?? [])
        .filter(part => part.studentAnswer?.status === 'unclear' || part.redInk?.verdict === 'unclear')
        .map(part => `${part.label} 作答或批注待核对`),
    ].filter(Boolean);
    return {
      draftId: question.draftId, index: question.index, number: question.questionNumber, kind: question.questionType,
      stem: question.stem, options: question.options, studentAnswer: question.studentAnswer, redPenMark: question.redInk,
      ...(question.sharedMaterial ? { sharedMaterial: question.sharedMaterial } : {}),
      ...(question.parts ? { parts: question.parts } : {}),
      ...(question.diagramCropRef ? { diagramCropRef: question.diagramCropRef } : {}),
      ...(question.diagramDescription ? { diagramDescription: question.diagramDescription } : {}),
      isRedPenError: error, unclearNotice: notices.join('；') || null, defaultSelected: error,
      conceptTags: question.conceptTags ? [...question.conceptTags] : [],
      ...(question.pageNumber !== undefined ? { pageNumber: question.pageNumber } : {}),
    };
  }) ?? [];
}

export function projectIntakeQuestionCards(intake: IntakeDocument | unknown): readonly IntakeQuestionCard[] {
  return cardsFromDocument(intakeDocument(intake));
}

export function extractIntakeFreshMaterialHints(intake: IntakeDocument | unknown, confirmedCorrectDrafts?: ReadonlySet<string>) {
  const parsed = intakeDocument(intake);
  const questions = parsed.extraction.drafts?.questions;
  if (!questions?.length) return {};
  const cards = cardsFromDocument(parsed);
  return {
    questionCount: questions.length,
    redPenErrorCount: cards.filter(card => card.isRedPenError && !confirmedCorrectDrafts?.has(card.draftId)).length,
  };
}

function storedText(value: unknown, label: string, limit: number, allowEmpty = false): string {
  if (typeof value !== 'string') throw new Error(`${label}必须是文字。`);
  const result = value.trim();
  if (!result.isWellFormed() || result.includes('\u0000') || (!allowEmpty && !result) || result.length > limit) {
    throw new Error(`${label}长度或内容无效。`);
  }
  return result;
}

function parseOption(value: unknown): StructuredPaperOption {
  const row = captureRecord(value, '题目选项格式无效。');
  if (Object.keys(row).length !== 2) throw new Error('题目选项字段无效。');
  return { label: storedText(row.label, '选项字母', 40, true), text: storedText(row.text, '选项内容', 4_000) };
}

function parseOverride(value: unknown): IntakeWorkbookQuestionOverride {
  if (typeof value === 'string') return { draftId: storedText(value, '草案标识', 80) };
  const row = captureRecord(value, '微卷选题格式无效。');
  onlyKeys(row, overrideKeys, '微卷选题包含未知字段。');
  if (row.numericTolerance !== undefined && (typeof row.numericTolerance !== 'number' || !Number.isFinite(row.numericTolerance) || row.numericTolerance < 0)) {
    throw new Error('数值容差无效。');
  }
  if (row.numericUnit !== undefined && row.numericUnit !== null && typeof row.numericUnit !== 'string') throw new Error('数值单位无效。');
  if (row.options !== undefined && (!Array.isArray(row.options) || row.options.length > 60)) throw new Error('题目选项数量无效。');
  return {
    draftId: storedText(row.draftId, '草案标识', 80),
    ...(row.stem === undefined ? {} : { stem: storedText(row.stem, '题干', 20_000) }),
    ...(row.options === undefined ? {} : { options: row.options.map(parseOption) }),
    ...(row.confirmedAnswer === undefined ? {} : { confirmedAnswer: row.confirmedAnswer as string | number | null }),
    ...(row.numericTolerance === undefined ? {} : { numericTolerance: row.numericTolerance as number }),
    ...(row.numericUnit === undefined ? {} : { numericUnit: row.numericUnit === null ? null : storedText(row.numericUnit, '数值单位', 40) }),
    ...(row.rubric === undefined ? {} : { rubric: storedText(row.rubric, '评分标准', 8_000) }),
    ...(row.explanation === undefined ? {} : { explanation: row.explanation === null ? null : storedText(row.explanation, '题解', 4_000) }),
  };
}

const optionLines = (options: readonly StructuredPaperOption[]) => options.map(o => `${o.label || '•'}. ${o.text}`).join('\n');

function prompt(stem: string, options: readonly StructuredPaperOption[]): string {
  const value = options.length > 0 ? `${stem}\n${optionLines(options)}` : stem;
  if (value.length > 4_000 || value.length === 0 || !value.isWellFormed() || value.includes('\u0000')) {
    throw new Error('微卷题干长度或内容无效（无题库引用时须在 1 到 4000 字内）。');
  }
  return value;
}

function answerText(value: string, options: readonly StructuredPaperOption[]): string {
  const compact = value.replaceAll(/\s+/g, '').toUpperCase();
  const labels = options.map(option => option.label.replaceAll(/\s+/g, '').toUpperCase()).filter(Boolean);
  const matchingText = options.find(option => option.text === value)?.label;
  if (matchingText) return matchingText.toUpperCase();
  if (labels.length > 0 && [...compact].every(ch => labels.includes(ch))) return compact;
  const grouped = value.split(/[,，、\s]+/).filter(Boolean).map(part => part.toUpperCase());
  if (grouped.length > 1 && grouped.every(part => labels.includes(part))) return grouped.join('');
  return value.trim();
}

function sourceExplanation(question: IntakeQuestionCard, override: IntakeWorkbookQuestionOverride, selfCheckCorrection: string | null): string | null {
  if (override.explanation !== undefined) return override.explanation;
  const red = question.redPenMark;
  const answer = question.studentAnswer.status === 'present'
    ? question.studentAnswer.text ?? '' : question.studentAnswer.status === 'absent' ? '未作答' : '看不清';
  const parts = [
    `${question.pageNumber !== undefined ? `第 ${question.pageNumber} 页 · ` : ''}原卷题号：${question.number}。`,
    `当时作答：${answer}。`,
    red.verdict !== 'none' ? `红笔批改：${red.verdict}${red.score ? `（${red.score}）` : ''}${red.marks.length ? `；标记：${red.marks.join('、')}` : ''}。` : null,
    red.correction !== null ? `红笔订正：${red.correction}。` : null,
    question.unclearNotice !== null ? `模糊提醒：${question.unclearNotice}。` : null,
    selfCheckCorrection !== null ? '参考原卷红笔订正暂填自检答案，请核对标准答案。' : null,
  ].filter(Boolean);
  return parts.join('').slice(0, 4_000).toWellFormed() || null;
}

function defaultRubric(question: IntakeQuestionCard, override: IntakeWorkbookQuestionOverride): string {
  if (override.rubric !== undefined) return override.rubric;
  const parts = [
    '本题来自拍卷原件，尚未提供标准答案。请独立重做后对照原卷、红笔批注或课堂讲解自查关键步骤与结论。',
    question.redPenMark.marks.length > 0 ? `红笔批注：${question.redPenMark.marks.join('；')}。` : null,
    question.redPenMark.correction !== null ? `红笔订正：${question.redPenMark.correction}。` : null,
    question.unclearNotice !== null ? `模糊提醒：${question.unclearNotice}。` : null,
  ].filter(Boolean);
  return parts.join('').slice(0, 8_000).toWellFormed();
}

function questionDraft(question: IntakeQuestionCard, override: IntakeWorkbookQuestionOverride): IntakeWorkbookDraftQuestion {
  const fullPrompt = prompt(override.stem ?? question.stem, override.options ?? question.options);
  const confirmed = override.confirmedAnswer;
  if (typeof confirmed === 'number') {
    if (!Number.isFinite(confirmed)) throw new Error('标准数值答案无效。');
    const tolerance = override.numericTolerance ?? 0;
    if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error('数值容差不能小于零。');
    return {
      kind: 'numeric', prompt: fullPrompt, answer: confirmed === 0 ? 0 : confirmed,
      tolerance, unit: override.numericUnit ?? null, explanation: sourceExplanation(question, override, null),
    };
  }
  if (typeof confirmed === 'string') {
    const answer = answerText(storedText(confirmed, '标准答案', 500), override.options ?? question.options);
    if (answer.length === 0 || answer.length > 500) throw new Error('标准答案长度无效。');
    return { kind: 'exact', prompt: fullPrompt, answers: [answer], selfCheck: false, explanation: sourceExplanation(question, override, null) };
  }
  if (confirmed !== undefined && confirmed !== null) throw new Error('标准答案格式无效。');
  const correction = override.rubric === undefined && objectiveKinds.has(question.kind) ? question.redPenMark.correction : null;
  if (correction && correction.length <= 500) {
    return { kind: 'exact', prompt: fullPrompt, answers: [correction], selfCheck: true, explanation: sourceExplanation(question, override, correction) };
  }
  return { kind: 'rubric', prompt: fullPrompt, rubric: defaultRubric(question, override), rubricVersion: 'rubric-v1', explanation: sourceExplanation(question, override, null) };
}

function selectedQuestionDrafts(
  card: IntakeQuestionCard, override: IntakeWorkbookQuestionOverride, source?: JsonObject, intakeDiagram?: IntakeWorkbookDiagram,
): IntakeWorkbookDraftQuestion[] {
  const shared = card.sharedMaterial;
  const parentStem = card.parts?.length
    ? [override.stem ?? card.stem, optionLines(override.options ?? card.options)].filter(Boolean).join('\n') : undefined;
  const sharedText = [shared?.text, parentStem].filter(Boolean).join('\n\n');
  const materials = sharedText && source ? [{
    blockId: 'shared-stem', title: shared?.title ?? '共用材料', source,
    pieces: [{ blockId: card.parts?.length ? card.draftId : shared?.id ?? card.draftId, text: sharedText }],
  }] : undefined;
  const withContext = (part: IntakeQuestionCard, edits: IntakeWorkbookQuestionOverride) => {
    const stem = edits.stem ?? part.stem;
    const draft = questionDraft(part, { ...edits, stem: sharedText && !materials ? `${sharedText}\n\n${stem}` : stem });
    return { ...draft, ...(materials ? { sharedMaterials: materials } : {}), ...(intakeDiagram ? { intakeDiagram } : {}) };
  };
  if (!card.parts?.length) return [withContext(card, override)];
  if (override.confirmedAnswer != null) throw new Error('组合题的每个小题需要各自的答案。');
  return card.parts.map(part => withContext({
    ...card, number: `${card.number} ${part.label}`, stem: `${part.label} ${part.prompt}`, options: [], kind: 'short_answer',
    studentAnswer: part.studentAnswer ?? { status: 'absent', text: null },
    redPenMark: part.redInk ?? { verdict: 'none', marks: [], correction: null, score: null },
  }, { draftId: card.draftId, ...(override.rubric === undefined ? {} : { rubric: override.rubric }) }));
}

export function buildWorkbookDraftFromIntakeSelection(
  intake: IntakeDocument | unknown, selection: IntakeWorkbookSelection,
  materialWitness?: { readonly rev: number; readonly accessEpoch: string }, intakeWitness?: FactRevisionBasis,
) {
  const parsed = intakeDocument(intake);
  const questions = parsed.extraction.drafts?.questions;
  if (!questions?.length) throw new Error('这份拍卷还没有结构化题目草案。');
  captureRecord(selection, '微卷选题格式无效。');
  const items = selection.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > 100) throw new Error('微卷需要选择 1 到 100 道题。');
  const overrides = items.map(parseOverride);
  const selectedIds = overrides.map(item => item.draftId);
  if (new Set(selectedIds).size !== selectedIds.length) throw new Error('微卷选题不能重复。');
  const cards = new Map(cardsFromDocument(parsed).map(card => [card.draftId, card]));
  if (selectedIds.some(id => !cards.has(id))) throw new Error('微卷选题包含无效草案标识。');
  const customTitle = selection.title === undefined ? undefined : storedText(selection.title, '试卷标题', 240);
  const allErrors = overrides.every(item => cards.get(item.draftId)?.isRedPenError === true);
  const suffix = selectedIds.length === questions.length && !allErrors ? '（拍卷练习）' : '（错题复盘）';
  const title = (customTitle ?? `${parsed.title.slice(0, 240 - suffix.length).toWellFormed()}${suffix}`).slice(0, 240).toWellFormed();
  const source = materialWitness && { id: parsed.materialId, rev: materialWitness.rev, epoch: materialWitness.accessEpoch, type: 'activity.textMaterial' };
  const drafts = overrides.flatMap(item => {
    const card = cards.get(item.draftId)!;
    const ref = card.diagramCropRef;
    const diagram = intakeWitness && ref && ref.bbox.some((edge, i) => edge !== (i < 2 ? 0 : 1000))
      ? { draftId: item.draftId, source: intakeWitness, diagramCropRef: ref } : undefined;
    return selectedQuestionDrafts(card, item, source, diagram);
  });
  if (drafts.length > 100) throw new Error('展开小题后，微卷最多包含 100 道题。');
  return { title, materialId: parsed.materialId, sourceIntakeTitle: parsed.title, selectedDraftIds: selectedIds, questions: drafts };
}
