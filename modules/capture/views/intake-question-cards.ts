import { isRecord, parseFactRevisionBasis, type FactId, type FactRevisionBasis, type FactSnapshot, type JsonObject, type ReadContext } from '@mangekyo/kernel';
import {
  answerableDraft, distinctChoices, IntakeQuestionConfirmConflict, reviewIntakeDraft,
} from '@mangekyo/module-content/views/intake-question-bank';
import { parseDiagramCropRef, type DiagramCropRef } from './diagram-crop.ts';
import { intakeDocument, intakeFactType, materialType, type IntakeDocument } from './intake-document.ts';
import { assertUnique, captureRecord, compact, onlyKeys, opt } from './parse.ts';
import { redInkVerdictLabels } from './vision-paper-ocr.ts';
import type {
  StructuredPaperComplexity, StructuredPaperOption, StructuredPaperQuestionType,
  StructuredPaperRedInk, StructuredPaperStudentAnswer,
} from './vision-paper-ocr.ts';

export type IntakeQuestionCard = StructuredPaperComplexity & {
  readonly bankIneligible?: true;
  readonly draftId: string; readonly index: number; readonly number: string;
  readonly kind: StructuredPaperQuestionType; readonly stem: string;
  readonly options: readonly StructuredPaperOption[]; readonly studentAnswer: StructuredPaperStudentAnswer;
  readonly redPenMark: StructuredPaperRedInk; readonly isRedPenError: boolean;
  readonly historicalGrade?: { readonly verdict: 'correct' | 'incorrect'; readonly basis: 'confirmed-reference' | 'verified-question' };
  readonly referenceRev?: number; readonly unclearNotice: string | null;
  readonly defaultSelected: boolean; readonly conceptTags: readonly string[]; readonly pageNumber?: number;
};

type IntakeWorkbookQuestionOverride = {
  readonly clarificationConfirmed?: boolean;
  readonly draftId: string; readonly stem?: string; readonly options?: readonly StructuredPaperOption[];
  readonly confirmedAnswer?: string | number | null; readonly numericTolerance?: number;
  readonly numericUnit?: string | null; readonly rubric?: string; readonly explanation?: string | null;
};
export type IntakeWorkbookSelection = {
  readonly title?: string; readonly expectedIntakeRev?: number;
  readonly items: readonly (string | IntakeWorkbookQuestionOverride)[];
};
export type IntakeWorkbookDiagram = { readonly draftId: string; readonly source: FactRevisionBasis; readonly diagramCropRef: DiagramCropRef };
export type IntakeChoice = { readonly multiple: boolean; readonly options: readonly StructuredPaperOption[] };
type IntakeWorkbookDraftQuestion = { readonly sharedMaterials?: readonly JsonObject[]; readonly intakeDiagram?: IntakeWorkbookDiagram } & (
  | { readonly kind: 'numeric'; readonly prompt: string; readonly answer: number; readonly tolerance: number; readonly unit: string | null; readonly explanation: string | null }
  | { readonly kind: 'exact'; readonly prompt: string; readonly answers: string[]; readonly selfCheck: boolean; readonly explanation: string | null }
  | { readonly kind: 'rubric'; readonly prompt: string; readonly rubric: string; readonly rubricVersion: 'rubric-v1'; readonly explanation: string | null });

const overrideKeys = [
  'draftId', 'stem', 'options', 'confirmedAnswer', 'numericTolerance', 'numericUnit', 'rubric', 'explanation', 'clarificationConfirmed',
] as const;

export function intakeWorkbookDiagram(value: unknown): IntakeWorkbookDiagram {
  if (!isRecord(value) || typeof value.draftId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(value.draftId) ||
      !('source' in value) || !('diagramCropRef' in value)) {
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

export const isRedPenError = (redInk: StructuredPaperRedInk): boolean =>
  redInk.verdict === 'wrong' || redInk.verdict === 'partial';

export function cardsFromDocument(parsed: IntakeDocument): readonly IntakeQuestionCard[] {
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
    return compact({
      draftId: question.draftId, index: question.index, number: question.questionNumber, kind: question.questionType,
      stem: question.stem, options: question.options, studentAnswer: question.studentAnswer, redPenMark: question.redInk,
      sharedMaterial: question.sharedMaterial, parts: question.parts,
      corrections: question.corrections,
      diagramCropRef: question.diagramCropRef, diagramDescription: question.diagramDescription,
      isRedPenError: error, defaultSelected: error,
      bankIneligible: answerableDraft(question) ? undefined : true as const,
      unclearNotice: notices.join('；') || (question.needsClarification ? '请核对原卷题面。' : null),
      conceptTags: question.conceptTags ? [...question.conceptTags] : [], pageNumber: question.pageNumber,
    });
  }) ?? [];
}

export const projectIntakeQuestionCards = (intake: IntakeDocument | unknown): readonly IntakeQuestionCard[] => cardsFromDocument(intakeDocument(intake));

export function extractIntakeFreshMaterialHints(
  intake: IntakeDocument | unknown, confirmedCorrectDrafts?: ReadonlySet<string>, intakeRef?: string,
) {
  const parsed = intakeDocument(intake);
  const questions = parsed.extraction.drafts?.questions;
  if (!questions?.length) return {};
  const cards = cardsFromDocument(parsed);
  const corrected = cards.filter(card => card.studentAnswer.learnerCorrected && confirmedCorrectDrafts?.has(card.draftId));
  const numbers = corrected.slice(0, 5).map(card => card.number).join('、');
  return {
    questionCount: questions.length,
    redPenErrorCount: cards.filter(card => card.isRedPenError && !confirmedCorrectDrafts?.has(card.draftId)).length,
    ...(intakeRef && numbers ? { correction: { numbers, intakeRef } } : {}),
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
  if (row.clarificationConfirmed !== undefined && typeof row.clarificationConfirmed !== 'boolean') {
    throw new Error('题面复核标记无效。');
  }
  if (row.numericTolerance !== undefined && (typeof row.numericTolerance !== 'number' || !Number.isFinite(row.numericTolerance) || row.numericTolerance < 0)) {
    throw new Error('数值容差无效。');
  }
  if (row.numericUnit !== undefined && row.numericUnit !== null && typeof row.numericUnit !== 'string') throw new Error('数值单位无效。');
  if (row.options !== undefined && (!Array.isArray(row.options) || row.options.length > 60)) throw new Error('题目选项数量无效。');
  return compact({
    draftId: storedText(row.draftId, '草案标识', 80),
    clarificationConfirmed: row.clarificationConfirmed,
    stem: opt(row.stem, raw => storedText(raw, '题干', 20_000)),
    options: row.options === undefined ? undefined : (row.options as unknown[]).map(parseOption),
    confirmedAnswer: row.confirmedAnswer as string | number | null | undefined,
    numericTolerance: row.numericTolerance as number | undefined,
    numericUnit: opt(row.numericUnit, raw => (raw === null ? null : storedText(raw, '数值单位', 40))),
    rubric: opt(row.rubric, raw => storedText(raw, '评分标准', 8_000)),
    explanation: opt(row.explanation, raw => (raw === null ? null : storedText(raw, '题解', 4_000))),
  });
}

const optionLines = (options: readonly StructuredPaperOption[]) => options.map(o => o.label ? `${o.label}. ${o.text}` : `- ${o.text}`).join('\n');

function prompt(stem: string, options: readonly StructuredPaperOption[]): string {
  const value = options.length > 0 ? `${stem}\n${optionLines(options)}` : stem;
  if (value.length > 4_000 || value.length === 0 || !value.isWellFormed() || value.includes('\u0000')) {
    throw new Error('微卷题干长度或内容无效（无题库引用时须在 1 到 4000 字内）。');
  }
  return value;
}

export function intakeChoice(value: unknown): IntakeChoice | null {
  if (value === null) return null;
  const row = captureRecord(value, '选择题选项无效。');
  if (typeof row.multiple === 'boolean' && Array.isArray(row.options)) {
    const choice = distinctChoices(row.multiple, row.options.map(parseOption));
    if (choice) return choice;
  }
  throw new Error('选择题选项无效。');
}

export function choiceAnswer(choice: IntakeChoice, raw: string, source: 'response' | 'reference' = 'response') {
  const value = raw.normalize('NFKC').trim();
  const label = choice.options.find(o => o.label === value.toUpperCase());
  if (label) return label.label;
  const text = choice.options.find(o => o.text.normalize('NFKC').trim() === value);
  if (!choice.multiple) return text?.label;
  const tokens = value.toUpperCase().split(/[,，、\s]+/u);
  const labels = tokens.length === 1 && choice.options.every(o => o.label.length === 1) ? [...tokens[0]!] : tokens;
  const matched = choice.options.filter(o => labels.includes(o.label));
  if (!matched.length || matched.length !== labels.length) return text?.label;
  // 控件提交的是标签集合。确认答案兼容选项正文，若两种解释冲突则要求本人核对。
  if (text && source === 'reference') return;
  return matched.map(o => o.label).join(', ');
}

const sentence = (text: string) => /[。！？.!?…][”’」』）)]*\s*$/u.test(text) ? text : text + '。';

// 仅解码旧拍卷生成器固定的字段顺序。手填解析、答案和持久化评分依据保持原样。
const legacyRubric = '本题来自拍卷原件，尚未提供标准答案。请独立重做后对照原卷、红笔批注或课堂讲解自查关键步骤与结论。';
const legacyHeader = /^(?:第 \d+ 页 · )?原卷题号：[^。]+。当时作答：/u;
export function displayIntakeReview(text: string, field: 'explanation' | 'rubric'): string {
  if (field === 'rubric' ? !text.startsWith(legacyRubric) : !legacyHeader.test(text)) return text;
  const localized = field === 'rubric' ? text : text.replace(
    /。红笔批改：(correct|wrong|partial|unclear|none)(?=（|；标记：|。)/u,
    (_, code: StructuredPaperRedInk['verdict']) => '。原卷红笔批改：' + redInkVerdictLabels[code],
  );
  if (field === 'explanation' && localized === text) return text;
  return localized.replace(/([。！？.!?…])。(?=红笔订正：|原卷红笔批改：|模糊提醒：|参考原卷红笔订正暂填自检答案|$)/gu, '$1');
}

function sourceExplanation(question: IntakeQuestionCard, override: IntakeWorkbookQuestionOverride): string | null {
  if (override.explanation !== undefined) return override.explanation;
  const red = question.redPenMark;
  const answer = question.studentAnswer.status === 'present'
    ? question.studentAnswer.text ?? '' : question.studentAnswer.status === 'absent' ? '未作答' : '看不清';
  const parts = [
    `${question.pageNumber !== undefined ? `第 ${question.pageNumber} 页 · ` : ''}原卷题号：${question.number}。`,
    sentence(`当时作答：${answer}`),
    red.verdict !== 'none' ? sentence(`原卷红笔批改：${redInkVerdictLabels[red.verdict]}` +
      (red.score ? `（${red.score}）` : '') + (red.marks.length ? `；标记：${red.marks.join('、')}` : '')) : null,
    red.correction !== null ? sentence(`红笔订正：${red.correction}`) : null,
    question.unclearNotice !== null ? sentence(`模糊提醒：${question.unclearNotice}`) : null,
  ].filter(Boolean);
  return parts.join('').slice(0, 4_000).toWellFormed() || null;
}

function questionDraft(
  question: IntakeQuestionCard, override: IntakeWorkbookQuestionOverride, choice: IntakeChoice | null,
): IntakeWorkbookDraftQuestion {
  const fullPrompt = prompt(override.stem ?? question.stem, override.options ?? question.options);
  const explanation = sourceExplanation(question, override);
  const confirmed = override.confirmedAnswer;
  if (typeof confirmed === 'number' && !choice) {
    if (!Number.isFinite(confirmed)) throw new Error('标准数值答案无效。');
    const tolerance = override.numericTolerance ?? 0;
    if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error('数值容差不能小于零。');
    return {
      kind: 'numeric', prompt: fullPrompt, answer: confirmed === 0 ? 0 : confirmed,
      tolerance, unit: override.numericUnit ?? null, explanation,
    };
  }
  if (typeof confirmed === 'string' || (choice && typeof confirmed === 'number')) {
    const text = storedText(String(confirmed), '标准答案', 500);
    const answer = choice ? choiceAnswer(choice, text, 'reference') : text;
    if (!answer || answer.length > 500) throw new Error('请核对标准答案与选项。');
    return { kind: 'exact', prompt: fullPrompt, answers: [answer], selfCheck: false, explanation };
  }
  if (confirmed !== undefined && confirmed !== null) throw new Error('标准答案格式无效。');
  const rubric = override.rubric ?? '本题尚无确认的标准答案，请独立重做并自查关键步骤与结论。';
  return { kind: 'rubric', prompt: fullPrompt, rubric, rubricVersion: 'rubric-v1', explanation };
}

function selectedQuestionDrafts(
  card: IntakeQuestionCard, override: IntakeWorkbookQuestionOverride, source?: JsonObject, intakeDiagram?: IntakeWorkbookDiagram,
) {
  const options = override.options ?? card.options;
  const original = (override.stem ?? card.stem) === card.stem && options.length === card.options.length &&
    options.every((o, i) => o.label === card.options[i]!.label && o.text === card.options[i]!.text);
  const shared = card.sharedMaterial;
  const parentStem = card.parts?.length
    ? [override.stem ?? card.stem, optionLines(override.options ?? card.options)].filter(Boolean).join('\n') : undefined;
  const sharedText = [shared?.text, parentStem].filter(Boolean).join('\n\n');
  const materials = sharedText && source ? [{
    blockId: 'shared-stem', title: shared?.title ?? '共用材料', source,
    pieces: [{ blockId: card.parts?.length ? card.draftId : shared?.id ?? card.draftId, text: sharedText }],
  }] : undefined;
  const withContext = (part: IntakeQuestionCard, edits: IntakeWorkbookQuestionOverride, partId?: string) => {
    const stem = edits.stem ?? part.stem;
    const choice = part.kind === 'single_choice' || part.kind === 'multiple_choice'
      ? distinctChoices(part.kind === 'multiple_choice', edits.options ?? part.options) : null;
    const draft = questionDraft(part, { ...edits, stem: sharedText && !materials ? `${sharedText}\n\n${stem}` : stem }, choice);
    const allowReference = override.confirmedAnswer === undefined && override.rubric === undefined;
    return {
      ...draft, choice, original, draftId: card.draftId, allowReference,
      ...compact({ partId, sharedMaterials: materials, intakeDiagram }),
    };
  };
  if (!card.parts?.length) return [withContext(card, override)];
  if (override.confirmedAnswer != null) throw new Error('组合题的每个小题需要各自的答案。');
  return card.parts.map(part => withContext({
    ...card, number: `${card.number} ${part.label}`, stem: `${part.label} ${part.prompt}`, options: [], kind: 'short_answer',
    studentAnswer: part.studentAnswer ?? { status: 'absent', text: null },
    redPenMark: part.redInk ?? { verdict: 'none', marks: [], correction: null, score: null },
  }, compact({ draftId: card.draftId, rubric: override.rubric }), part.partId));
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
  assertUnique(selectedIds, id => id, '微卷选题不能重复。');
  const cards = new Map(cardsFromDocument(parsed).map((card, i) => [card.draftId, { card, draft: questions[i]! }]));
  if (selectedIds.some(id => !cards.has(id))) throw new Error('微卷选题包含无效草案标识。');
  const customTitle = opt(selection.title, raw => storedText(raw, '试卷标题', 240));
  const allErrors = overrides.every(item => cards.get(item.draftId)?.card.isRedPenError === true);
  const suffix = selectedIds.length === questions.length && !allErrors ? '（拍卷练习）' : '（错题复盘）';
  const title = (customTitle ?? `${parsed.title.slice(0, 240 - suffix.length).toWellFormed()}${suffix}`).slice(0, 240).toWellFormed();
  const source = materialWitness && { id: parsed.materialId, rev: materialWitness.rev, epoch: materialWitness.accessEpoch, type: 'activity.textMaterial' };
  const drafts = overrides.flatMap(item => {
    const { card, draft } = cards.get(item.draftId)!;
    reviewIntakeDraft(draft, item.clarificationConfirmed, selection.expectedIntakeRev, intakeWitness?.rev);
    if ((item.stem !== undefined || item.options !== undefined) &&
        !answerableDraft({ ...draft, stem: item.stem ?? draft.stem, options: item.options ?? draft.options })) {
      throw new IntakeQuestionConfirmConflict('修改后的题面缺少可作答的设问或选项。');
    }
    const ref = card.diagramCropRef;
    const diagram = intakeWitness && ref && ref.bbox.some((edge, i) => edge !== (i < 2 ? 0 : 1000))
      ? { draftId: item.draftId, source: intakeWitness, diagramCropRef: ref } : undefined;
    return selectedQuestionDrafts(card, item, source, diagram);
  });
  if (drafts.length > 100) throw new Error('展开小题后，微卷最多包含 100 道题。');
  return { title, materialId: parsed.materialId, sourceIntakeTitle: parsed.title, selectedDraftIds: selectedIds, questions: drafts };
}
