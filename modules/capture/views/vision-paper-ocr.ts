import { assertUnique, captureChoice, captureInt, captureObject as object, captureText as text, compact, opt } from './parse.ts';
import { paperBox, parseDiagramCropRef, type DiagramCropRef, type PaperBox } from './diagram-crop.ts';
export const visionIntakeSlot = 'activity.intakeVisionExtraction';
export const visionIntakeDeriver = 'activity.visionPaperExtraction';
export const visionIntakeRoute = { deriver: visionIntakeDeriver } as const;
export const completeVisionIntakeCommand = 'activity.completeVisionIntake';
export const visionPaperOcrVersion = 'vision-paper-ocr-v1';
export const visionPaperDraftsVersion = 'vision-paper-drafts-v1';
const visionOcrMediaTypes = ['image/png', 'image/jpeg', 'image/heic', 'image/heif', 'image/avif', 'image/tiff', 'image/webp'] as const;
export const visionOcrSupports = (mediaType: string): boolean => (visionOcrMediaTypes as readonly string[]).includes(mediaType);
const questionTypeLabels = {
  single_choice: '单选题', multiple_choice: '多选题', fill_blank: '填空题', short_answer: '简答题',
  calculation: '计算题', proof: '证明题', code: '编程题', other: '其他',
} as const;
const redInkVerdictLabels = { correct: '正确', wrong: '错误', partial: '部分正确', none: '未批改', unclear: '批改内容看不清' } as const;
const questionTypes = Object.keys(questionTypeLabels) as StructuredPaperQuestionType[];
const redInkVerdicts = Object.keys(redInkVerdictLabels) as StructuredPaperRedInk['verdict'][];
export const schoolPhotoScenes = ['blackboard', 'homework_sheet', 'syllabus_toc', 'exam_paper'] as const;
export type SchoolPhotoScene = (typeof schoolPhotoScenes)[number];
export type SchoolChapterEntry = { readonly id: string; readonly title: string };
export type PaperPageRouteEntry = { readonly pageNumber: number; readonly items: readonly string[]; readonly note?: string };
export type SchoolPulseMetadata = {
  readonly schoolScene?: SchoolPhotoScene; readonly chapterId?: string; readonly chapterTitle?: string;
  readonly chapterSequence?: readonly SchoolChapterEntry[]; readonly paperPageRoute?: readonly PaperPageRouteEntry[];
};
type PaperHeader = SchoolPulseMetadata & { readonly paperTitle: string | null; readonly subject: string | null };
export type StructuredPaperQuestionType = keyof typeof questionTypeLabels;
export type StructuredPaperOption = { readonly label: string; readonly text: string };
export type StructuredPaperStudentAnswer = {
  readonly status: 'present' | 'unclear' | 'absent'; readonly text: string | null; readonly note?: string; readonly learnerCorrected?: true;
};
export type StructuredPaperRedInk = {
  readonly verdict: keyof typeof redInkVerdictLabels; readonly marks: readonly string[];
  readonly correction: string | null; readonly score: string | null;
};
export type StructuredPaperComplexity = {
  readonly corrections?: readonly {
    readonly before: string | null;
    readonly after: string | null;
    readonly partId?: string;
    readonly learnerCorrected?: true;
  }[];
  readonly diagramRequired?: true;
  readonly diagramCropRef?: DiagramCropRef; readonly diagramDescription?: string;
  readonly sharedMaterial?: { readonly id?: string; readonly title?: string; readonly text: string };
  readonly parts?: readonly {
    readonly partId: string; readonly label: string; readonly prompt: string;
    readonly studentAnswer?: StructuredPaperStudentAnswer; readonly redInk?: StructuredPaperRedInk;
  }[];
};
type StructuredPaperQuestionCore = StructuredPaperComplexity & {
  readonly kind?: 'question' | 'non_question';
  readonly task?: string;
  readonly needsClarification?: boolean;
  readonly index: number; readonly questionType: StructuredPaperQuestionType; readonly stem: string;
  readonly options: readonly StructuredPaperOption[]; readonly studentAnswer: StructuredPaperStudentAnswer;
  readonly redInk: StructuredPaperRedInk; readonly unclearSegments: readonly string[];
  readonly conceptTags?: readonly string[]; readonly pageNumber?: number;
};
export type StructuredPaperQuestion = StructuredPaperQuestionCore & { readonly number: string };
export type SpatialAnchor = {
  readonly id: string; readonly page: number; readonly bbox: PaperBox; readonly summary: string; readonly emphasis?: string;
};
export type PaperArtifact = {
  readonly artifactKind?: 'exam_sheet' | 'board_or_notes';
  readonly spatialAnchors?: readonly SpatialAnchor[];
};
export type StructuredPaperOcr = PaperHeader & PaperArtifact & {
  readonly version: typeof visionPaperOcrVersion; readonly pageNote: string | null;
  readonly questions: readonly StructuredPaperQuestion[]; readonly freeformText: string | null; readonly warnings: readonly string[];
};
export type StructuredPaperDraftQuestion = StructuredPaperQuestionCore & {
  readonly draftId: string; readonly questionNumber: string; readonly confirmationStatus: 'pending_confirmation';
  readonly needsClarification: boolean;
};
export type StructuredPaperDrafts = PaperHeader & {
  readonly version: typeof visionPaperDraftsVersion; readonly confirmationRequired: true;
  readonly questions: readonly StructuredPaperDraftQuestion[]; readonly pendingConfirmationCount: number;
};
const [maxQuestions, stemLimit, answerLimit, noteLimit, labelLimit, titleLimit] = [120, 20_000, 8_000, 500, 40, 240];
const fail = (msg: string): never => { throw new Error(msg); };
const rec = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const clean = (value: unknown, limit: number): string | null => {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\u0000')) return null;
  const trimmed = value.trim();
  return !trimmed ? null : trimmed.length > limit ? trimmed.slice(0, limit).toWellFormed() : trimmed;
};
const cleanList = (value: unknown, label: string, limit: number, max = 8): string[] => {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > max) fail(`${label}数量超过上限。`);
  return (value as unknown[]).map(item => clean(item, limit)).filter((item): item is string => item !== null);
};
function normalizeConceptTags(value: unknown, strict: boolean, max: number): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) return strict ? fail('切题草案知识点标签格式无效。') : [];
  if (strict && value.length > max) fail('切题草案知识点标签数量超过上限。');
  const byKey = new Map<string, string>();
  for (const raw of value) {
    const tag = strict && (typeof raw !== 'string' || raw.trim().length > 80) ? null : clean(raw, 80);
    const key = tag?.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ') ?? '';
    if (!tag || !key) { if (strict) fail('切题草案知识点标签无效。'); continue; }
    if (!byKey.has(key)) byKey.set(key, tag);
    if (!strict && byKey.size >= max) break;
  }
  return [...byKey.values()];
}
const CHAPTER_PREFIX_RE = /^(?:第\s*[一二三四五六七八九十百0-9]+\s*[章节单元讲课]|(?:Chapter|Unit)\s*\d+)\s*[:：、.\-—\s]*/iu;
const TOC_LINE_RE = /(?:^|\n)\s*((?:第\s*[一二三四五六七八九十百0-9]+\s*[章节单元讲课]|(?:Chapter|Unit)\s*\d+))\s*[:：、.\-—\s]*([^\n]{1,60})/giu;
const PAGE_ANCHOR_RE = /(?:第\s*(\d{1,4})\s*页|[Pp]\.?\s*(\d{1,4}))(?:\s*[-~～]\s*\d{1,4})?\s*[:：\-—]?\s*/g;
const ITEM_NUM_RE = /(?:第\s*|T)?(\d{1,3})(?:\s*[-~～]\s*(\d{1,3}))?(?!\s*(?:分钟|小时|分|页|年|月|日|章|节|次|天))/gi;
const SCENE_NOISE_RE = /(?:(?:高[一二三]|初[一二三])?(?:语文|数学|英语|物理|化学|生物|历史|地理|政治))?(?:今日|课后|家庭|晚自习)?(?:黑板|板书|作业单|作业|练习册|目录|教学进度|拍照|照片)|(?:第\s*\d+\s*页|[Pp]\.?\s*\d+).*$/giu;
const TOC_TAIL_RE = /(?:[.·…]+\s*\d{1,4}|\s{2,}\d{1,4}|\s+[Pp]\.?\d{1,4})\s*$/;
const canonicalChapterId = (raw: string): string =>
  (raw.replace(CHAPTER_PREFIX_RE, '').replace(TOC_TAIL_RE, '').trim() || raw.trim()).slice(0, 80);
export function inferSchoolPulseMetadataFromText(title: string, body: string): SchoolPulseMetadata {
  const combined = [title, body].filter(Boolean).join('\n');
  if (!combined.trim()) return {};
  const anchors = [...combined.matchAll(PAGE_ANCHOR_RE)];
  const byPage = new Map<number, { items: Set<string>; note?: string }>();
  anchors.forEach((cur, i) => {
    const page = Number(cur[1] ?? cur[2]);
    if (!Number.isSafeInteger(page) || page < 1 || page > 2000) return;
    const seg = combined.slice((cur.index ?? 0) + cur[0].length, anchors[i + 1]?.index ?? combined.length).split(/[\n;；。]/)[0] ?? '';
    const note = seg.match(/[（(]([^()（）]{1,30})[)）]/)?.[1]?.trim();
    const textBody = seg.replace(/[（(][^()（）]{1,30}[)）]/g, ' ').trim();
    if (!/(?:题|例\d|T\d)/i.test(textBody) && !/^[\s第题Tt、,，\-~～0-9]+$/.test(textBody)) return;
    const entry = byPage.get(page) ?? { items: new Set<string>(), ...(note ? { note } : {}) };
    for (const m of textBody.matchAll(ITEM_NUM_RE)) {
      const [s, e] = [Number(m[1]), Number(m[2] ?? m[1])];
      if (!Number.isSafeInteger(s) || s < 1 || e < s || e - s > 15) continue;
      for (let n = s; n <= e && entry.items.size < 30; n += 1) entry.items.add(String(n));
    }
    if (entry.items.size) byPage.set(page, entry);
  });
  const paperPageRoute = [...byPage.entries()].sort((a, b) => a[0] - b[0]).slice(0, 40)
    .map(([pageNumber, e]) => compact({ pageNumber, items: [...e.items], note: e.note }));
  const chapters = [...new Map([...combined.matchAll(TOC_LINE_RE)].flatMap(m => {
    const rest = (m[2] ?? '').replace(TOC_TAIL_RE, '').trim();
    const full = clean(`${m[1]} ${rest}`.trim(), titleLimit);
    const id = clean(canonicalChapterId(rest || full || ''), 80);
    return full && id ? [[id, { id, title: full }] as const] : [];
  })).values()];
  const isToc = chapters.length >= 2 || /目录|教学进度|教学计划|课程大纲|syllabus|table of contents/i.test(combined);
  const schoolScene: SchoolPhotoScene | undefined = isToc ? 'syllabus_toc'
    : paperPageRoute.length > 0 || /作业单|今日作业|家庭作业|课后作业|练习册|必做|选做|homework/i.test(combined) ? 'homework_sheet'
    : /黑板|板书|课堂笔记|例题讲解|blackboard/i.test(combined) ? 'blackboard'
    : /试卷|测验|月考|期中|期末|模拟卷|选考|学考|真题|答题卡|exam/i.test(combined) ? 'exam_paper' : undefined;
  const labeled = combined.match(/(?:章节|课题|专题|本章|单元)\s*[:：]\s*([^\n，,。；;]{2,40})/u)?.[1]?.trim() ?? '';
  const fromTitle = schoolScene === 'blackboard' || schoolScene === 'homework_sheet'
    ? title.replace(SCENE_NOISE_RE, '').replace(/^[\s:：\-—·]+|[\s:：\-—·]+$/g, '').trim() : '';
  const chapterTitle = isToc ? undefined
    : chapters.length === 1 ? chapters[0]!.title : labeled || (fromTitle.length >= 2 && fromTitle.length <= 36 ? fromTitle : undefined);
  return compact({
    schoolScene, chapterTitle,
    chapterId: chapterTitle ? (chapters.length === 1 ? chapters[0]!.id : canonicalChapterId(chapterTitle)) : undefined,
    chapterSequence: isToc && chapters.length ? chapters.slice(0, 60) : undefined,
    paperPageRoute: paperPageRoute.length ? paperPageRoute : undefined,
  });
}
export function normalizeSchoolPulseMeta(row: Record<string, unknown>, fallback?: SchoolPulseMetadata): SchoolPulseMetadata {
  const rawScene = clean(row.schoolScene, 32);
  const schoolScene = (schoolPhotoScenes as readonly string[]).includes(rawScene ?? '')
    ? (rawScene as SchoolPhotoScene) : fallback?.schoolScene;
  const chapterTitle = clean(row.chapterTitle, titleLimit) ?? fallback?.chapterTitle;
  const chapterId = clean(row.chapterId, 80) ?? (chapterTitle ? canonicalChapterId(chapterTitle) : fallback?.chapterId);
  const sliceArr = (v: unknown, max: number) => (Array.isArray(v) ? v.slice(0, max) : []);
  const seq = [...new Map(sliceArr(row.chapterSequence, 60).flatMap(entry => {
    const item = rec(entry);
    const title = item ? clean(item.title, titleLimit) : null;
    const id = item ? clean(item.id, 80) ?? (title ? canonicalChapterId(title) : null) : null;
    return title && id ? [[id, { id, title }] as const] : [];
  })).values()];
  const paperPageRoute = sliceArr(row.paperPageRoute, 40).flatMap(entry => {
    const item = rec(entry);
    const p = item?.pageNumber;
    const pageNumber = typeof p === 'number' && Number.isSafeInteger(p) && p >= 1 && p <= 2000 ? p : null;
    const items = [...new Set(sliceArr(item?.items, 30).map(x => clean(x, 40)).filter((x): x is string => x !== null))];
    return pageNumber !== null && items.length ? [compact({ pageNumber, items, note: clean(item?.note, noteLimit) ?? undefined })] : [];
  });
  return compact({
    schoolScene, chapterId, chapterTitle,
    chapterSequence: seq.length ? seq : fallback?.chapterSequence,
    paperPageRoute: paperPageRoute.length ? paperPageRoute : fallback?.paperPageRoute,
  });
}
const unclearMarkers = /^[\[\(（【\s]*(?:看不清|无法辨认|无法识别|看不清楚|无法看清|模糊不清|辨认不清|难以辨认|无法确认|无法判断|unclear|illegible|unreadable|unrecognizable|[?？]+)(?:[\s:：,，;；\-—]*(?:[（(][^()（）]{0,40}[)）]|[\[\【][^\[\]【】]{0,40}[\]\】]))?[\]\)）】\s]*$/i;
const unclearAnswer = (note: string | undefined, extra: string | null): StructuredPaperStudentAnswer => {
  const parts = [note, extra].filter((part): part is string => Boolean(part));
  return compact({ status: 'unclear' as const, text: null, note: parts.length ? parts.join('；').slice(0, noteLimit) : undefined });
};
function normalizeStudentAnswer(value: unknown, stored = false): StructuredPaperStudentAnswer {
  if (value == null) return { status: 'absent', text: null };
  const row = object(value);
  const status = captureChoice(row.status, ['present', 'unclear', 'absent'] as const, '学生作答状态无效。');
  const rawText = clean(row.text, answerLimit);
  if (stored && row.learnerCorrected === true) {
    if (status === 'present' && rawText !== null) return { status, text: rawText, learnerCorrected: true };
    if (status === 'absent' && row.text === null) return { status, text: null, learnerCorrected: true };
    fail('本人更正的原答无效。');
  }
  const note = clean(row.note, noteLimit) ?? undefined;
  if (status === 'absent') return compact({ status: 'absent' as const, text: null, note });
  const readable = rawText !== null && !unclearMarkers.test(rawText);
  if (status === 'present' && readable) return compact({ status: 'present' as const, text: rawText, note });
  const detail = rawText !== null && (status === 'present' || readable)
    ? (status === 'present' ? `模型曾标记作答但内容为「${rawText.slice(0, 60)}」` : `部分可辨内容：${rawText.slice(0, 60)}`) : null;
  return unclearAnswer(note, detail);
}
function normalizeRedInk(value: unknown): StructuredPaperRedInk {
  if (value == null) return { verdict: 'none', marks: [], correction: null, score: null };
  const row = object(value);
  const rawVerdict = captureChoice(row.verdict, redInkVerdicts, '红笔批改结论无效。');
  const marks = cleanList(row.marks, '红笔标记', noteLimit, 12);
  const [correction, score] = [clean(row.correction, answerLimit), clean(row.score, labelLimit)];
  const verdict = rawVerdict === 'none' && (marks.length > 0 || correction !== null || score !== null) ? 'unclear' : rawVerdict;
  return { verdict, marks, correction, score };
}
function normalizeOption(value: unknown): StructuredPaperOption {
  const row = object(value);
  if ((typeof row.label === 'string' && row.label.trim().length > labelLimit) ||
      (typeof row.text === 'string' && row.text.trim().length > 4_000)) fail('选项过长，请重新核对。');
  const [label, optionText] = [clean(row.label, labelLimit), clean(row.text, 4_000)];
  if (label === null && optionText === null) fail('选项缺少文本。');
  return { label: label ?? '', text: optionText ?? '' };
}
const questionTypeAliases: Readonly<Record<string, StructuredPaperQuestionType>> = {
  choice: 'single_choice', multi_choice: 'multiple_choice', essay: 'short_answer',
};
function complexFields(row: Record<string, unknown>, stored = false): StructuredPaperComplexity {
  const material = row.sharedMaterial != null ? object(row.sharedMaterial) : null;
  const sharedMaterial = material ? compact({
    text: text(material.text, '共用材料', stemLimit).trim(),
    id: clean(material.id, 80) ?? undefined, title: clean(material.title, titleLimit) ?? undefined,
  }) : undefined;
  const rawParts = row.parts == null ? null : Array.isArray(row.parts) && row.parts.length <= 20 ? row.parts : fail('小题数量无效。');
  const parts = rawParts?.length ? rawParts.map((value, index) => {
    const part = object(value);
    return compact({
      partId: clean(part.partId, 80) ?? String(index + 1), label: text(part.label, '小题题号', labelLimit).trim(),
      prompt: text(part.prompt, '小题题干', stemLimit).trim(),
      studentAnswer: part.studentAnswer == null ? undefined : normalizeStudentAnswer(part.studentAnswer, stored),
      redInk: part.redInk == null ? undefined : normalizeRedInk(part.redInk),
    });
  }) : undefined;
  if (parts) assertUnique(parts, part => part.partId, '小题标识不能重复。');
  const rawCorrections = !stored && row.corrections === null ? undefined : row.corrections;
  const corrections = opt(rawCorrections, values => {
    if (!Array.isArray(values) || values.length > 120) throw new Error('手改记录数量无效。');
    const change = stored
      ? (v: unknown) => v === null ? null : text(v, '手改内容', answerLimit).trim()
      : (v: unknown) => clean(v, answerLimit);
    return values.flatMap(value => {
      const item = object(value);
      const before = change(item.before);
      const after = change(item.after);
      const partId = stored
        ? opt(item.partId, id => text(id, '小题标识', 80))
        : clean(item.partId, 80) ?? undefined;
      if ((!before && !after) || (partId && !parts?.some(part => part.partId === partId))) {
        if (stored) fail('手改记录缺少内容或题位无效。');
        return [];
      }
      return [compact({
        before, after, partId, learnerCorrected: stored && item.learnerCorrected === true ? true as const : undefined,
      })];
    });
  });
  return compact({ sharedMaterial, parts, corrections });
}
const needsQuestionClarification = (
  q: Pick<StructuredPaperQuestionCore, 'studentAnswer' | 'redInk' | 'unclearSegments' | 'parts'>,
): boolean => q.studentAnswer.status === 'unclear' || q.redInk.verdict === 'unclear' || q.unclearSegments.length > 0 ||
  (q.parts?.some(part => part.studentAnswer?.status === 'unclear' || part.redInk?.verdict === 'unclear') ?? false);
function parseQuestionCore(row: Record<string, unknown>, stored: boolean, index: number): StructuredPaperQuestionCore {
  const p = stored ? '切题草案' : `第 ${index} 题`;
  const rawType = !stored && typeof row.questionType === 'string' ? row.questionType.trim() : row.questionType;
  const mappedType = !stored && typeof rawType === 'string' && rawType in questionTypeAliases ? questionTypeAliases[rawType] : rawType;
  const nonQuestion = (row.kind !== undefined && row.kind !== 'question') ||
    mappedType === 'diagram' || mappedType === 'caption' || mappedType === 'non_question';
  const questionType = nonQuestion ? 'other' : captureChoice(mappedType, questionTypes, `${p}题型无效。`);
  const stem = clean(row.stem, stemLimit) ?? fail(`${p}缺少${stored ? '' : '印刷'}题干。`);
  const options = row.options ?? [];
  const choices = row.choices ?? [];
  if (!Array.isArray(options) || !Array.isArray(choices) || (options.length && choices.length) ||
      options.length + choices.length > 60) throw new Error(`${p}选项格式无效。`);
  const caption = row.diagramDescription ?? rec(row.diagram)?.caption;
  const diagramRequired = stored ? row.diagramRequired === true
    : row.diagram != null || row.diagramBox != null || row.diagramDescription != null;
  const tags = normalizeConceptTags(row.conceptTags, stored, stored ? 6 : 3);
  const task = clean(row.task, stemLimit);
  return compact({
    kind: nonQuestion ? 'non_question' as const : row.kind === 'question' ? 'question' as const : undefined,
    task: task && stem.includes(task) ? task : undefined,
    needsClarification: row.needsClarification === true ? true : undefined,
    ...complexFields(row, stored), diagramCropRef: stored ? opt(row.diagramCropRef, parseDiagramCropRef) : undefined,
    diagramRequired: diagramRequired ? true as const : undefined,
    diagramDescription: typeof caption === 'string' && caption.trim().length <= noteLimit
      ? clean(caption, noteLimit) ?? undefined : undefined,
    index, questionType, stem, options: (options.length ? options : choices).map(normalizeOption),
    studentAnswer: normalizeStudentAnswer(row.studentAnswer, stored), redInk: normalizeRedInk(row.redInk),
    unclearSegments: cleanList(row.unclearSegments, '模糊提示', noteLimit, 12), conceptTags: tags.length ? tags : undefined,
  });
}
const boardFields = /\b(?:spatialAnchors|artifactKind|freeformText|pageNote|redInk|studentAnswer|bbox|board_or_notes|exam_sheet)\b/i;
const boardMetaFields = /\b(?:paperTitle|chapterTitle|chapterId|schoolScene|paperPageRoute|chapterSequence|conceptTags|questionType)\b/i;
const commonFields = /\b(?:questions|items|drafts|warnings|summary|emphasis|parts|options)\b(?!\s*\()/gi;
const fieldContext = /(?:字段|留空|置空|空值|未填|未生成|未提供|不适用|省略|填入|设为|\[\]|\b(?:json|null|empty|omitted)\b|(?:均|都|皆)?为空)/i;
const bareEmptyMeta = /^(?:故|所以|因此|其中)?\s*(?:(?:json|schema|输出|返回|识别|题目|题卡|作答)\s*)?(?:数组|字段)\s*(?:均|都)?(?:为?空|留空|置空)[。；;，,\s]*$/iu;

function isBoardAnnotation(clause: string) {
  if (boardFields.test(clause) || boardMetaFields.test(clause)) return true;
  if (bareEmptyMeta.test(clause.trim())) return true;
  // questions、items 等也会出现在英语或编程板书中，只过滤明确的字段空值/元信息说明或孤立键名。
  const rest = clause.replace(commonFields, '');
  if (rest === clause) return false;
  return fieldContext.test(clause) || !/[a-z\p{Script=Han}]/iu.test(rest.replace(/故|所以|因此|与|及|和|或|均|为|无|不含|没有/gu, ''));
}

export function boardText(value: string | null | undefined): string | null {
  if (!value) return null;
  const lines = value.split('\n').map(raw => {
    const line = raw.replace(/[（(]([^（）()]+)[）)]/gu, (part, inner: string) => isBoardAnnotation(inner) ? '' : part);
    const clauses = line.split(/(?<=[，,；;。！？])|(?<=\.)(?=\s)/u);
    const kept = clauses.filter(clause => !isBoardAnnotation(clause));
    if (kept.length === clauses.length) return line;
    return kept.join('').trim().replace(/[，,；;]$/u, '');
  });
  const result = lines.join('\n');
  if (result === value) return value;
  return result.trim().replace(/\n---$/u, '').trimEnd() || null;
}

export function boardAnnotations(source: Pick<StructuredPaperOcr, 'warnings' | 'spatialAnchors'>) {
  const warnings = source.warnings.map(boardText).filter(w => w !== null);
  const spatialAnchors = source.spatialAnchors?.map(({ emphasis, ...anchor }) => compact({
    ...anchor, summary: boardText(anchor.summary) ?? '课堂笔记', emphasis: boardText(emphasis) ?? undefined,
  }));
  return compact({ warnings, spatialAnchors });
}

// Bind page numbers and identifiers locally. A model cannot point a crop at another page.
function boardAnchors(raw: unknown, fallback: string): SpatialAnchor[] {
  const anchors = (Array.isArray(raw) ? raw.slice(0, 12) : []).flatMap((item, index) => {
    const row = rec(item);
    const bbox = paperBox(row?.bbox);
    const summary = boardText(clean(row?.summary, 240));
    const emphasis = boardText(clean(row?.emphasis, 40));
    return bbox && summary ? [{ id: 'board-1-' + index, page: 1, bbox, summary, ...(emphasis && { emphasis }) }] : [];
  });
  return anchors.length ? anchors : [{ id: 'board-1-0', page: 1, bbox: [0, 0, 1000, 1000], summary: fallback }];
}

// Local OCR has no reliable geometry. Keep the whole page, never invent a formula location.
export function localBoardArtifact(title: string, body: string): PaperArtifact {
  const lines = body.split('\n').map(s => s.trim()).filter(Boolean);
  const scene = inferSchoolPulseMetadataFromText(title, body);
  if (!lines.length || (scene.schoolScene && scene.schoolScene !== 'blackboard')) return {};
  const numbered = lines.some(line => {
    const prefix = line.normalize('NFKC').split(/[.、)]/u, 2);
    return prefix.length > 1 && Number.isInteger(Number(prefix[0])) && Number(prefix[0]) > 0;
  });
  const marked = lines.find(line => line.startsWith('★') || line.startsWith('☆') || line.startsWith('※'));
  const derivation = lines.some(line => line.includes('⇒') || line.includes('∴') || line.includes('∵'));
  if (numbered || !(scene.schoolScene === 'blackboard' || marked || derivation)) return {};
  const summary = clean(marked ?? lines[0] ?? scene.chapterTitle, 240) ?? '课堂笔记';
  return { artifactKind: 'board_or_notes', spatialAnchors: boardAnchors([], summary) };
}

export function parseStructuredPaperOcr(raw: unknown): StructuredPaperOcr {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) fail('识别结果为空。');
    try { value = JSON.parse(raw); } catch { fail('识别结果不是合法的 JSON 对象。'); }
  }
  const row = object(value);
  if ((row.version ?? visionPaperOcrVersion) !== visionPaperOcrVersion) fail('识别结果版本不受支持。');
  const scene = normalizeSchoolPulseMeta(row, inferSchoolPulseMetadataFromText(
    clean(row.paperTitle, titleLimit) ?? '', clean(row.freeformText, 200_000) ?? '',
  ));
  const numbered = Array.isArray(row.questions) && row.questions.some(q => clean(rec(q)?.number, labelLimit));
  if (row.artifactKind === 'board_or_notes' || (!numbered && scene.schoolScene === 'blackboard')) {
    const paperTitle = boardText(clean(row.paperTitle, titleLimit));
    const chapterTitle = boardText(scene.chapterTitle) ?? undefined;
    const chapterId = boardText(scene.chapterId) ?? undefined;
    const summary = chapterTitle ?? boardText(clean(row.freeformText, 240)) ?? paperTitle ?? '课堂笔记';
    const spatialAnchors = boardAnchors(row.spatialAnchors, summary);
    const warnings = cleanList(row.warnings, '识别提示', noteLimit).map(boardText).filter(w => w !== null);
    return {
      version: visionPaperOcrVersion, artifactKind: 'board_or_notes', spatialAnchors, paperTitle,
      subject: boardText(clean(row.subject, labelLimit)), pageNote: null, questions: [], ...compact({ ...scene, chapterTitle, chapterId }),
      schoolScene: 'blackboard', freeformText: spatialAnchors.map(a => a.summary).join('\n'), warnings,
    };
  }
  if (row.questions != null && (!Array.isArray(row.questions) || row.questions.length > maxQuestions)) fail('题目数量超过上限。');
  const questions: StructuredPaperQuestion[] = ((row.questions as readonly unknown[] | null | undefined) ?? []).map((question, idx) => {
    const [item, index] = [object(question), idx + 1];
    return { ...parseQuestionCore(item, false, index), number: clean(item.number, labelLimit) ?? String(index) };
  });
  const [paperTitle, subject, pageNote, freeformText] = [
    clean(row.paperTitle, titleLimit), clean(row.subject, labelLimit), clean(row.pageNote, noteLimit), clean(row.freeformText, 200_000),
  ];
  const body = [pageNote ?? '', freeformText ?? '', ...questions.map(q => q.stem)].join('\n');
  const pulse = normalizeSchoolPulseMeta(row, inferSchoolPulseMetadataFromText(paperTitle ?? '', body));
  if (!questions.length && freeformText === null && !pulse.chapterSequence?.length && !pulse.paperPageRoute?.length) {
    fail('识别结果既无题目也无正文内容。');
  }
  const warnings = cleanList(row.warnings, '识别提示', noteLimit);
  return {
    version: visionPaperOcrVersion, artifactKind: 'exam_sheet', paperTitle, subject, pageNote, questions, freeformText, warnings, ...pulse,
  };
}
function renderAnnotations(lines: string[], studentAnswer?: StructuredPaperStudentAnswer, redInk?: StructuredPaperRedInk): void {
  if (studentAnswer?.status === 'present' && studentAnswer.text !== null) lines.push(`**学生作答（黑笔）**：${studentAnswer.text}`, '');
  else if (studentAnswer?.status === 'unclear') lines.push(`**学生作答（黑笔）**：看不清${studentAnswer.note ? `（${studentAnswer.note}）` : ''}`, '');
  else if (studentAnswer) lines.push('**学生作答（黑笔）**：未作答', '');
  if (!redInk || (redInk.verdict === 'none' && !redInk.marks.length && redInk.correction === null && redInk.score === null)) return;
  const parts = [
    `批改：${redInkVerdictLabels[redInk.verdict]}`, ...(redInk.marks.length ? [`标记：${redInk.marks.join('、')}`] : []),
    ...(redInk.score !== null ? [`得分：${redInk.score}`] : []), ...(redInk.correction !== null ? [`订正：${redInk.correction}`] : []),
  ];
  lines.push(`**红笔批改**：${parts.join('；')}`, '');
}
export function renderStructuredPaperMarkdown(input: StructuredPaperOcr): string {
  const ocr = input.artifactKind === 'board_or_notes' ? {
    ...input, paperTitle: boardText(input.paperTitle), subject: boardText(input.subject), chapterTitle: boardText(input.chapterTitle),
    pageNote: boardText(input.pageNote), freeformText: boardText(input.freeformText),
    warnings: input.warnings.map(boardText).filter(w => w !== null),
    questions: [], paperPageRoute: undefined, chapterSequence: undefined,
  } : input;
  const fallback = ocr.artifactKind === 'board_or_notes' ? '课堂板书与笔记' : '拍照试卷';
  const lines: string[] = ['# ' + (ocr.paperTitle ?? fallback), ''];
  const meta = [ocr.subject && `科目：${ocr.subject}`, ocr.chapterTitle && `章节：${ocr.chapterTitle}`, ocr.pageNote].filter(Boolean);
  if (meta.length) lines.push(`> ${meta.join('　')}`, '');
  if (ocr.freeformText) lines.push(ocr.freeformText, '');
  else if (ocr.paperPageRoute?.length) {
    lines.push(...ocr.paperPageRoute.map(r => `- P${r.pageNumber}：第 ${r.items.join('、')} 题${r.note ? `（${r.note}）` : ''}`), '');
  } else if (ocr.chapterSequence?.length) lines.push(...ocr.chapterSequence.map(c => `- ${c.title}`), '');
  let prevMaterial: string | undefined;
  for (const q of ocr.questions) {
    const mat = q.sharedMaterial;
    if (mat && prevMaterial !== mat.text) lines.push(`## ${mat.title ?? '共用材料'}`, '', mat.text, '');
    prevMaterial = mat?.text;
    lines.push(`## ${q.number}.（${questionTypeLabels[q.questionType]}）`, '', q.stem, '');
    if (q.options.length) lines.push(...q.options.map(o => `- ${o.label ? `${o.label}. ` : ''}${o.text}`), '');
    renderAnnotations(lines, q.studentAnswer, q.redInk);
    for (const part of q.parts ?? []) {
      lines.push(`### ${part.label}`, '', part.prompt, '');
      renderAnnotations(lines, part.studentAnswer, part.redInk);
    }
    if (q.conceptTags?.length) lines.push(`**知识点**：${q.conceptTags.join('、')}`, '');
    if (q.unclearSegments.length) lines.push(`> 模糊提示：${q.unclearSegments.join('；')}`, '');
  }
  if (ocr.warnings.length) lines.push('---', '', ...ocr.warnings.map(warning => `> ${warning}`), '');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}
const draftEnvelope = (
  paperTitle: string | null, subject: string | null, questions: readonly StructuredPaperDraftQuestion[],
  pending: number, pulse: SchoolPulseMetadata,
): StructuredPaperDrafts => compact({
  version: visionPaperDraftsVersion as typeof visionPaperDraftsVersion, confirmationRequired: true as const,
  paperTitle, subject, questions, pendingConfirmationCount: pending, ...pulse,
});
export function structuredPaperToDrafts(ocr: StructuredPaperOcr, options?: { readonly pageNumber?: number }): StructuredPaperDrafts {
  const questions: StructuredPaperDraftQuestion[] = ocr.questions.map(question => {
    const [conceptTags, resolvedPage] = [normalizeConceptTags(question.conceptTags, false, 3), options?.pageNumber ?? question.pageNumber];
    const { number: questionNumber, conceptTags: _rawTags, ...rest } = question;
    return compact({
      ...rest, draftId: resolvedPage !== undefined ? `draft-p${resolvedPage}-q-${question.index}` : `draft-q-${question.index}`,
      questionNumber, conceptTags: conceptTags.length > 0 ? conceptTags : undefined, pageNumber: resolvedPage,
      confirmationStatus: 'pending_confirmation' as const,
      needsClarification: question.needsClarification === true || needsQuestionClarification(question),
    });
  });
  return draftEnvelope(ocr.paperTitle, ocr.subject, questions, Math.max(1, questions.length), normalizeSchoolPulseMeta(ocr));
}
export function validateStructuredPaperDrafts(input: unknown): StructuredPaperDrafts {
  const row = object(input);
  if (row.version !== visionPaperDraftsVersion) fail('切题草案版本不受支持。');
  if (row.confirmationRequired !== true) fail('切题草案必须等待学习者确认。');
  if (!Array.isArray(row.questions) || row.questions.length > maxQuestions) fail('切题草案题目数量无效。');
  const questions: StructuredPaperDraftQuestion[] = (row.questions as unknown[]).map(value => {
    const item = object(value);
    const draftId = clean(item.draftId, 80) ?? fail('切题草案缺少草案标识。');
    const index = captureInt(item.index, 1, maxQuestions, '切题草案序号');
    const pageNumber = opt(item.pageNumber, raw => captureInt(raw, 1, 1_000, '切题草案页码'));
    if (item.confirmationStatus !== 'pending_confirmation') fail('切题草案确认状态无效。');
    const core = parseQuestionCore(item, true, index);
    const needsClarification = item.needsClarification === true || needsQuestionClarification(core);
    return compact({
      ...core, draftId, questionNumber: clean(item.questionNumber, labelLimit) ?? String(index), pageNumber,
      confirmationStatus: 'pending_confirmation' as const, needsClarification,
    });
  });
  assertUnique(questions, q => q.draftId, '切题草案标识重复。');
  const pending = captureInt(row.pendingConfirmationCount, Math.max(1, questions.length), 1_000, '切题草案待确认数量');
  const [title, subject] = [clean(row.paperTitle, titleLimit), clean(row.subject, labelLimit)];
  return draftEnvelope(title, subject, questions, pending, normalizeSchoolPulseMeta(row));
}
export function buildVisionPaperOcrPrompt(options?: {
  readonly filename?: string; readonly titleHint?: string; readonly redInkMeaning?: string;
  readonly pageNumber?: number; readonly totalPages?: number;
}) {
  const systemPrompt = [
    '先判定顶层 artifactKind。无答卷题号结构的黑板板书、手写课堂笔记、老师板演推导为 board_or_notes，否则为 exam_sheet。',
    '板书笔记只给 chapterTitle（对应概念或章名）、questions:[]、items:[] 和 spatialAnchors 数组，不按试卷拆题、不全文转写。',
    'board_or_notes 的 warnings、pageNote、freeformText 与 spatialAnchors[].summary 只写面向学习者的自然中文，保留原有公式和术语。',
    '严禁在正文和备注中提及 questions、items、spatialAnchors、artifactKind、freeformText、pageNote 等字段名或解释数组为空。',
    '每个锚点含 bbox（左上右下，0–1000 整数）、summary（一句要点）、可选 emphasis（红笔、星号、公式或图示），最多 12 处。',
    '你是校内纸质材料与试卷结构化OCR引擎。只做忠实文字、公式与手写转写，严禁解题、推导计算或判断学生选项对错；只输出严格JSON，禁Markdown围栏。',
    '仅 exam_sheet 按以下结构转写，同时返回顶层 artifactKind。',
    '每题另填 kind="question" 和 task（题干中逐字摘录的设问或作答要求）。无设问的独立图注放入 freeformText，不列为题目。',
    '规则：1.双栏从左到右逐题完整转写，公式用LaTeX($...$/$$...$$)，代码用三重反引号；严分黑笔作答(studentAnswer)与红笔批改(redInk)；保留题干开头的真题来源标注，简述几何/物理图意，忽略OMR答题卡填涂泡与条码噪点。2.看不清禁猜(作答标unclear写unclearSegments，批改verdict="unclear")；非题正文放freeformText且questions为空；每题提炼1-3个中文知识点入conceptTags；共用材料入sharedMaterial，大题小题入parts(含唯一partId)。',
    '3.分类schoolScene("blackboard"|"homework_sheet"|"syllabus_toc"|"exam_paper")与chapterId/chapterTitle；目录/进度填chapterSequence([{"id","title"}])；作业单/黑板布题填paperPageRoute([{"pageNumber":32,"items":["2","4","7"],"note"?:string}])。',
    '每题有图时给出 diagramBox（左、上、右、下，页内千分坐标）和 diagramDescription 原图注及可辨关系，不含作答。',
    '手写勘误按可见顺序记录在题目 corrections 数组，每项含 before 和 after（不可辨的一侧为 null），小题另附 partId。',
    'JSON:{"version":"vision-paper-ocr-v1","paperTitle":string|null,"subject":string|null,"pageNote":string|null,"schoolScene"?:"blackboard"|"homework_sheet"|"syllabus_toc"|"exam_paper","chapterId"?:string,"chapterTitle"?:string,"chapterSequence"?:[{"id":string,"title":string}],"paperPageRoute"?:[{"pageNumber":number,"items":string[],"note"?:string}],"questions":[{"number":string,"questionType":"single_choice"|"multiple_choice"|"fill_blank"|"short_answer"|"calculation"|"proof"|"code"|"other","stem":string,"options":[{"label":string,"text":string}],"studentAnswer":{"status":"present"|"unclear"|"absent","text":string|null,"note"?:string},"redInk":{"verdict":"correct"|"wrong"|"partial"|"none"|"unclear","marks":string[],"correction":string|null,"score":string|null},"sharedMaterial"?:{"id"?:string,"title"?:string,"text":string},"parts"?:[{"partId":string,"label":string,"prompt":string,"studentAnswer"?:同上,"redInk"?:同上}],"unclearSegments":string[],"conceptTags":string[]}],"freeformText":string|null,"warnings":string[]}',
  ].join('\n');
  const [fn, th, rm] = [clean(options?.filename, 180), clean(options?.titleHint, titleLimit), clean(options?.redInkMeaning, 400)];
  const [pg, tot] = [options?.pageNumber, options?.totalPages];
  const pageHint = pg && tot && Number.isSafeInteger(pg) && Number.isSafeInteger(tot) && tot > 1
    ? `页码位置：第 ${pg} / ${tot} 页（保留原卷题号，不编造其他页）` : '';
  const tail = [fn && `文件名：${fn}`, th && `标题提示：${th}`, pageHint, rm && `红笔说明：${rm}`].filter(Boolean);
  const userPrompt = [
    '请完整识别这张照片（试卷/黑板/作业单/教材目录）并直接输出JSON；严禁解题或判对错。',
    '板书摘要与提示只写给学习者看，不提 JSON 字段名，不解释空数组。', ...tail,
  ].join('\n');
  return { systemPrompt, userPrompt };
}
