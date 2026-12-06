import { captureInt, captureObject as object, captureText as text } from './parse.ts';
import { parseDiagramCropRef, type DiagramCropRef } from './diagram-crop.ts';

export const visionIntakeSlot = 'activity.intakeVisionExtraction';
export const visionIntakeDeriver = 'activity.visionPaperExtraction';
export const visionIntakeRoute = { deriver: visionIntakeDeriver } as const;
export const completeVisionIntakeCommand = 'activity.completeVisionIntake';
export const visionPaperOcrVersion = 'vision-paper-ocr-v1';
export const visionPaperDraftsVersion = 'vision-paper-drafts-v1';
const visionOcrMediaTypes = ['image/png', 'image/jpeg', 'image/heic', 'image/heif', 'image/avif', 'image/tiff', 'image/webp'] as const;

export function visionOcrSupports(mediaType: string): boolean {
  return (visionOcrMediaTypes as readonly string[]).includes(mediaType);
}

const questionTypes = ['single_choice', 'multiple_choice', 'fill_blank', 'short_answer', 'calculation', 'proof', 'code', 'other'] as const;
const redInkVerdicts = ['correct', 'wrong', 'partial', 'none', 'unclear'] as const;
export type StructuredPaperQuestionType = (typeof questionTypes)[number];
export type StructuredPaperOption = { readonly label: string; readonly text: string };
export type StructuredPaperStudentAnswer = {
  readonly status: 'present' | 'unclear' | 'absent'; readonly text: string | null;
  readonly note?: string; readonly learnerCorrected?: true;
};
export type StructuredPaperRedInk = {
  readonly verdict: (typeof redInkVerdicts)[number]; readonly marks: readonly string[];
  readonly correction: string | null; readonly score: string | null;
};
export type StructuredPaperComplexity = {
  readonly diagramCropRef?: DiagramCropRef;
  readonly diagramDescription?: string;
  readonly sharedMaterial?: { readonly id?: string; readonly title?: string; readonly text: string };
  readonly parts?: readonly {
    readonly partId: string; readonly label: string; readonly prompt: string;
    readonly studentAnswer?: StructuredPaperStudentAnswer; readonly redInk?: StructuredPaperRedInk;
  }[];
};
type StructuredPaperQuestionCore = StructuredPaperComplexity & {
  readonly index: number; readonly questionType: StructuredPaperQuestionType; readonly stem: string;
  readonly options: readonly StructuredPaperOption[]; readonly studentAnswer: StructuredPaperStudentAnswer;
  readonly redInk: StructuredPaperRedInk; readonly unclearSegments: readonly string[];
  readonly conceptTags?: readonly string[]; readonly pageNumber?: number;
};
export type StructuredPaperQuestion = StructuredPaperQuestionCore & { readonly number: string };
export type StructuredPaperOcr = {
  readonly version: typeof visionPaperOcrVersion; readonly paperTitle: string | null; readonly subject: string | null;
  readonly pageNote: string | null; readonly questions: readonly StructuredPaperQuestion[];
  readonly freeformText: string | null; readonly warnings: readonly string[];
};
export type StructuredPaperDraftQuestion = StructuredPaperQuestionCore & {
  readonly draftId: string; readonly questionNumber: string;
  readonly confirmationStatus: 'pending_confirmation'; readonly needsClarification: boolean;
};
export type StructuredPaperDrafts = {
  readonly version: typeof visionPaperDraftsVersion; readonly confirmationRequired: true;
  readonly paperTitle: string | null; readonly subject: string | null;
  readonly questions: readonly StructuredPaperDraftQuestion[]; readonly pendingConfirmationCount: number;
};

const maxQuestions = 120;
const stemLimit = 20_000;
const answerLimit = 8_000;
const noteLimit = 500;
const labelLimit = 40;
const titleLimit = 240;

function clean(value: unknown, limit: number): string | null {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\u0000')) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > limit ? trimmed.slice(0, limit).toWellFormed() : trimmed;
}

function cleanList(value: unknown, label: string, limit: number, max = 8): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > max) throw new Error(`${label}数量超过上限。`);
  return value.flatMap(item => {
    const cleaned = clean(item, limit);
    return cleaned === null ? [] : [cleaned];
  });
}

function normalizeConceptTags(value: unknown, strict: boolean, max: number): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    if (strict) throw new Error('切题草案知识点标签格式无效。');
    return [];
  }
  if (strict && value.length > max) throw new Error('切题草案知识点标签数量超过上限。');
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of value) {
    const tag = strict
      ? (typeof raw === 'string' && raw.isWellFormed() && !raw.includes('\u0000') && raw.trim().length > 0 && raw.trim().length <= 80
        ? raw.trim() : null)
      : clean(raw, 80);
    if (tag === null) {
      if (strict) throw new Error('切题草案知识点标签无效。');
      continue;
    }
    const key = tag.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
    if (!key) {
      if (strict) throw new Error('切题草案知识点标签无效。');
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (!strict && tags.length >= max) break;
  }
  return tags;
}

const unclearMarkers = /^[\[\(（【\s]*(?:看不清|无法辨认|无法识别|看不清楚|无法看清|模糊不清|辨认不清|难以辨认|无法确认|无法判断|unclear|illegible|unreadable|unrecognizable|\?+)(?:[\s:：,，;；\-—]*(?:[（(][^()（）]{0,40}[)）]|[\[\【][^\[\]【】]{0,40}[\]\】]))?[\]\)）】\s]*$/i;

function unclearAnswer(note: string | undefined, extra: string | null): StructuredPaperStudentAnswer {
  const parts = [note, extra].filter((part): part is string => Boolean(part));
  return { status: 'unclear', text: null, ...(parts.length ? { note: parts.join('；').slice(0, noteLimit) } : {}) };
}

function normalizeStudentAnswer(value: unknown, stored = false): StructuredPaperStudentAnswer {
  if (value == null) return { status: 'absent', text: null };
  const row = object(value);
  const status = row.status;
  if (status !== 'present' && status !== 'unclear' && status !== 'absent') throw new Error('学生作答状态无效。');
  const rawText = clean(row.text, answerLimit);
  if (stored && row.learnerCorrected === true) {
    if (status === 'present' && rawText !== null) return { status, text: rawText, learnerCorrected: true };
    if (status === 'absent' && row.text === null) return { status, text: null, learnerCorrected: true };
    throw new Error('本人更正的原答无效。');
  }
  const note = clean(row.note, noteLimit) ?? undefined;
  if (status === 'present') {
    if (rawText === null || unclearMarkers.test(rawText)) {
      return unclearAnswer(note, rawText !== null ? `模型曾标记作答但内容为「${rawText.slice(0, 60)}」` : null);
    }
    return { status: 'present', text: rawText, ...(note !== undefined ? { note } : {}) };
  }
  if (status === 'unclear') {
    return unclearAnswer(note, rawText !== null && !unclearMarkers.test(rawText) ? `部分可辨内容：${rawText.slice(0, 60)}` : null);
  }
  return { status: 'absent', text: null, ...(note !== undefined ? { note } : {}) };
}

function normalizeRedInk(value: unknown): StructuredPaperRedInk {
  if (value == null) return { verdict: 'none', marks: [], correction: null, score: null };
  const row = object(value);
  if (!(redInkVerdicts as readonly unknown[]).includes(row.verdict)) throw new Error('红笔批改结论无效。');
  const marks = cleanList(row.marks, '红笔标记', noteLimit, 12);
  const correction = clean(row.correction, answerLimit);
  const score = clean(row.score, labelLimit);
  const verdict = row.verdict === 'none' && (marks.length > 0 || correction !== null || score !== null)
    ? 'unclear' : row.verdict as StructuredPaperRedInk['verdict'];
  return { verdict, marks, correction, score };
}

function normalizeOption(value: unknown): StructuredPaperOption {
  const row = object(value);
  const label = clean(row.label, labelLimit);
  const optionText = clean(row.text, 4_000);
  if (label === null && optionText === null) throw new Error('选项缺少文本。');
  return { label: label ?? '', text: optionText ?? '' };
}

const questionTypeAliases: Readonly<Record<string, StructuredPaperQuestionType>> = {
  choice: 'single_choice', multi_choice: 'multiple_choice', essay: 'short_answer',
};

function complexFields(row: Record<string, unknown>, stored = false): StructuredPaperComplexity {
  const fields: { sharedMaterial?: NonNullable<StructuredPaperComplexity['sharedMaterial']>; parts?: NonNullable<StructuredPaperComplexity['parts']> } = {};
  if (row.sharedMaterial != null) {
    const material = object(row.sharedMaterial);
    const id = clean(material.id, 80);
    const title = clean(material.title, titleLimit);
    fields.sharedMaterial = {
      text: text(material.text, '共用材料', stemLimit).trim(),
      ...(id === null ? {} : { id }), ...(title === null ? {} : { title }),
    };
  }
  if (row.parts != null) {
    if (!Array.isArray(row.parts) || row.parts.length > 20) throw new Error('小题数量无效。');
    const parts = row.parts.map((value, index) => {
      const part = object(value);
      return {
        partId: clean(part.partId, 80) ?? String(index + 1),
        label: text(part.label, '小题题号', labelLimit).trim(),
        prompt: text(part.prompt, '小题题干', stemLimit).trim(),
        ...(part.studentAnswer == null ? {} : { studentAnswer: normalizeStudentAnswer(part.studentAnswer, stored) }),
        ...(part.redInk == null ? {} : { redInk: normalizeRedInk(part.redInk) }),
      };
    });
    if (new Set(parts.map(part => part.partId)).size !== parts.length) throw new Error('小题标识不能重复。');
    if (parts.length) fields.parts = parts;
  }
  return fields;
}

function needsQuestionClarification(q: Pick<StructuredPaperQuestionCore, 'studentAnswer' | 'redInk' | 'unclearSegments' | 'parts'>): boolean {
  return q.studentAnswer.status === 'unclear' || q.redInk.verdict === 'unclear' || q.unclearSegments.length > 0 ||
    (q.parts?.some(part => part.studentAnswer?.status === 'unclear' || part.redInk?.verdict === 'unclear') ?? false);
}

function parseQuestionCore(
  row: Record<string, unknown>,
  opts: { readonly stored: boolean; readonly index: number; readonly typeError: string; readonly stemError: string; readonly optionsError: string; readonly maxTags: number },
): StructuredPaperQuestionCore {
  const rawType = !opts.stored && typeof row.questionType === 'string' ? row.questionType.trim() : row.questionType;
  const questionType = !opts.stored && typeof rawType === 'string' && rawType in questionTypeAliases ? questionTypeAliases[rawType] : rawType;
  if (!(questionTypes as readonly unknown[]).includes(questionType)) throw new Error(opts.typeError);
  const stem = clean(row.stem, stemLimit);
  if (stem === null) throw new Error(opts.stemError);
  if (row.options != null && !Array.isArray(row.options)) throw new Error(opts.optionsError);
  const conceptTags = normalizeConceptTags(row.conceptTags, opts.stored, opts.maxTags);
  const diagramDescription = clean(row.diagramDescription, noteLimit);
  return {
    ...complexFields(row, opts.stored),
    ...(opts.stored && row.diagramCropRef !== undefined ? { diagramCropRef: parseDiagramCropRef(row.diagramCropRef) } : {}),
    ...(diagramDescription ? { diagramDescription } : {}),
    index: opts.index, questionType: questionType as StructuredPaperQuestionType, stem,
    options: ((row.options as readonly unknown[] | null | undefined) ?? []).map(normalizeOption),
    studentAnswer: normalizeStudentAnswer(row.studentAnswer, opts.stored),
    redInk: normalizeRedInk(row.redInk),
    unclearSegments: cleanList(row.unclearSegments, '模糊提示', noteLimit, 12),
    ...(conceptTags.length > 0 ? { conceptTags } : {}),
  };
}

export function parseStructuredPaperOcr(raw: unknown): StructuredPaperOcr {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) throw new Error('识别结果为空。');
    try { value = JSON.parse(raw); }
    catch { throw new Error('识别结果不是合法的 JSON 对象。'); }
  }
  const row = object(value);
  if ((row.version ?? visionPaperOcrVersion) !== visionPaperOcrVersion) throw new Error('识别结果版本不受支持。');
  if (row.questions != null && (!Array.isArray(row.questions) || row.questions.length > maxQuestions)) throw new Error('题目数量超过上限。');
  const questions: StructuredPaperQuestion[] = ((row.questions as readonly unknown[] | null | undefined) ?? []).map((question, idx) => {
    const item = object(question);
    const index = idx + 1;
    return {
      ...parseQuestionCore(item, {
        stored: false, index, typeError: `第 ${index} 题题型无效。`, stemError: `第 ${index} 题缺少印刷题干。`,
        optionsError: `第 ${index} 题选项格式无效。`, maxTags: 3,
      }),
      number: clean(item.number, labelLimit) ?? String(index),
    };
  });
  const freeformText = clean(row.freeformText, 200_000);
  if (questions.length === 0 && freeformText === null) throw new Error('识别结果既无题目也无正文内容。');
  return {
    version: visionPaperOcrVersion, paperTitle: clean(row.paperTitle, titleLimit), subject: clean(row.subject, labelLimit),
    pageNote: clean(row.pageNote, noteLimit), questions, freeformText, warnings: cleanList(row.warnings, '识别提示', noteLimit),
  };
}

const questionTypeLabels: Record<StructuredPaperQuestionType, string> = {
  single_choice: '单选题', multiple_choice: '多选题', fill_blank: '填空题',
  short_answer: '简答题', calculation: '计算题', proof: '证明题', code: '编程题', other: '其他',
};
const redInkVerdictLabels: Record<StructuredPaperRedInk['verdict'], string> = {
  correct: '正确', wrong: '错误', partial: '部分正确', none: '未批改', unclear: '批改内容看不清',
};

function renderAnnotations(lines: string[], studentAnswer?: StructuredPaperStudentAnswer, redInk?: StructuredPaperRedInk): void {
  if (studentAnswer?.status === 'present' && studentAnswer.text !== null) lines.push(`**学生作答（黑笔）**：${studentAnswer.text}`);
  else if (studentAnswer?.status === 'unclear') lines.push(`**学生作答（黑笔）**：看不清${studentAnswer.note ? `（${studentAnswer.note}）` : ''}`);
  else if (studentAnswer) lines.push('**学生作答（黑笔）**：未作答');
  lines.push('');
  if (redInk && (redInk.verdict !== 'none' || redInk.marks.length || redInk.correction !== null || redInk.score !== null)) {
    const parts = [
      `批改：${redInkVerdictLabels[redInk.verdict]}`,
      ...(redInk.marks.length ? [`标记：${redInk.marks.join('、')}`] : []),
      ...(redInk.score !== null ? [`得分：${redInk.score}`] : []),
      ...(redInk.correction !== null ? [`订正：${redInk.correction}`] : []),
    ];
    lines.push(`**红笔批改**：${parts.join('；')}`, '');
  }
}

export function renderStructuredPaperMarkdown(ocr: StructuredPaperOcr): string {
  const lines: string[] = [`# ${ocr.paperTitle ?? '拍照试卷'}`, ''];
  const meta = [ocr.subject ? `科目：${ocr.subject}` : '', ocr.pageNote ?? ''].filter(Boolean);
  if (meta.length) lines.push(`> ${meta.join('　')}`, '');
  if (ocr.freeformText) lines.push(ocr.freeformText, '');
  let previousMaterial: string | undefined;
  for (const question of ocr.questions) {
    const material = question.sharedMaterial;
    if (material && previousMaterial !== material.text) lines.push(`## ${material.title ?? '共用材料'}`, '', material.text, '');
    previousMaterial = material?.text;
    lines.push(`## ${question.number}.（${questionTypeLabels[question.questionType]}）`, '', question.stem, '');
    if (question.options.length) lines.push(...question.options.map(o => `- ${o.label ? `${o.label}. ` : ''}${o.text}`), '');
    renderAnnotations(lines, question.studentAnswer, question.redInk);
    for (const part of question.parts ?? []) {
      lines.push(`### ${part.label}`, '', part.prompt, '');
      renderAnnotations(lines, part.studentAnswer, part.redInk);
    }
    if (question.conceptTags?.length) lines.push(`**知识点**：${question.conceptTags.join('、')}`, '');
    if (question.unclearSegments.length) lines.push(`> 模糊提示：${question.unclearSegments.join('；')}`, '');
  }
  if (ocr.warnings.length) lines.push('---', '', ...ocr.warnings.map(warning => `> ${warning}`), '');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

export function structuredPaperToDrafts(ocr: StructuredPaperOcr, options?: { readonly pageNumber?: number }): StructuredPaperDrafts {
  const questions: StructuredPaperDraftQuestion[] = ocr.questions.map(question => {
    const conceptTags = normalizeConceptTags(question.conceptTags, false, 3);
    const resolvedPage = options?.pageNumber ?? question.pageNumber;
    const { number: questionNumber, conceptTags: _rawTags, ...rest } = question;
    return {
      ...rest,
      draftId: resolvedPage !== undefined ? `draft-p${resolvedPage}-q-${question.index}` : `draft-q-${question.index}`,
      questionNumber,
      ...(conceptTags.length > 0 ? { conceptTags } : {}),
      ...(resolvedPage !== undefined ? { pageNumber: resolvedPage } : {}),
      confirmationStatus: 'pending_confirmation',
      needsClarification: needsQuestionClarification(question),
    };
  });
  return {
    version: visionPaperDraftsVersion, confirmationRequired: true, paperTitle: ocr.paperTitle, subject: ocr.subject,
    questions, pendingConfirmationCount: questions.length > 0 ? questions.length : 1,
  };
}

export function validateStructuredPaperDrafts(input: unknown): StructuredPaperDrafts {
  const row = object(input);
  if (row.version !== visionPaperDraftsVersion) throw new Error('切题草案版本不受支持。');
  if (row.confirmationRequired !== true) throw new Error('切题草案必须等待学习者确认。');
  if (!Array.isArray(row.questions) || row.questions.length > maxQuestions) throw new Error('切题草案题目数量无效。');
  const seen = new Set<string>();
  const questions: StructuredPaperDraftQuestion[] = row.questions.map(value => {
    const item = object(value);
    const draftId = clean(item.draftId, 80);
    if (draftId === null) throw new Error('切题草案缺少草案标识。');
    if (seen.has(draftId)) throw new Error('切题草案标识重复。');
    seen.add(draftId);
    const index = captureInt(item.index, 1, maxQuestions, '切题草案序号');
    const pageNumber = item.pageNumber === undefined ? undefined : captureInt(item.pageNumber, 1, 1_000, '切题草案页码');
    if (item.confirmationStatus !== 'pending_confirmation') throw new Error('切题草案确认状态无效。');
    const core = parseQuestionCore(item, {
      stored: true, index, typeError: '切题草案题型无效。', stemError: '切题草案缺少题干。',
      optionsError: '切题草案选项格式无效。', maxTags: 6,
    });
    return {
      ...core, draftId, questionNumber: clean(item.questionNumber, labelLimit) ?? String(index),
      ...(pageNumber !== undefined ? { pageNumber } : {}),
      confirmationStatus: 'pending_confirmation',
      needsClarification: item.needsClarification === true || needsQuestionClarification(core),
    };
  });
  const minimumPending = questions.length > 0 ? questions.length : 1;
  return {
    version: visionPaperDraftsVersion, confirmationRequired: true,
    paperTitle: clean(row.paperTitle, titleLimit), subject: clean(row.subject, labelLimit),
    questions, pendingConfirmationCount: captureInt(row.pendingConfirmationCount, minimumPending, 1_000, '切题草案待确认数量'),
  };
}

type VisionPaperOcrPromptOptions = {
  readonly filename?: string; readonly titleHint?: string; readonly redInkMeaning?: string;
  readonly pageNumber?: number; readonly totalPages?: number;
};

export function buildVisionPaperOcrPrompt(options?: VisionPaperOcrPromptOptions): { readonly systemPrompt: string; readonly userPrompt: string } {
  const systemPrompt = [
    '你是严谨的试卷结构化OCR引擎。只做忠实文字、公式与手写痕迹转写，严禁解题、推导计算或判断学生选项对错；只输出一个严格JSON对象，禁止Markdown围栏与多余文字，不要冗长思考。',
    '规则：',
    '1. 只做忠实文字、公式与手写痕迹转写，严禁解题、推导计算或判断学生选项对错；仔细扫描整张图片（尤其注意双栏排版：先左栏从上到下，再右栏从上到下；左栏末题的选项可能跨到右栏顶部），完整逐题输出所有可见题目，不遗漏也不编造被裁切的题。',
    '2. 印刷题干与选项中的公式必须用标准LaTeX（行内$...$，独立公式$$...$$）；代码、伪代码与流程图逻辑用三重反引号逐字保留。',
    '3. 严格分离学生黑笔/铅笔作答（studentAnswer）与教师红笔批改/订正（redInk），绝不混淆。',
    '4. 保留题干开头的真题来源标注（如（2023·浙江1月选考））；遇到物理/几何示意图时简要描述图意，忽略OMR答题卡填涂泡与条码噪点。',
    '5. 反光、遮挡或潦草看不清处严禁猜测：学生作答标{"status":"unclear","text":null}并写入unclearSegments；红笔批改看不清把redInk.verdict标为"unclear"。',
    '6. 若为纯讲义/非题目材料，正文放freeformText，questions放空数组；两者至少其一非空。',
    '7. 为每道题提炼1–3个简洁规范的中文学科核心知识点名放入conceptTags（如["交变电流的产生","正弦式交变电流"]），不带题号、章节号或泛称；无把握可给空数组。',
    '8. 阅读材料写入 sharedMaterial，关联题使用同一 id 和完整材料原文；stem 只写本题题干。大题公共条件留在 stem，(1)/(2)/(3) 等小题按原卷顺序写入 parts，每小题使用唯一 partId，保留题号、题干及归属它的作答和批改。无共用材料或小题时省略相应字段。',
    'JSON结构：{"version":"vision-paper-ocr-v1","paperTitle":string|null,"subject":string|null,"pageNote":string|null,"questions":[{"number":string,"questionType":"single_choice"|"multiple_choice"|"fill_blank"|"short_answer"|"calculation"|"proof"|"code"|"other","stem":string,"options":[{"label":string,"text":string}],"studentAnswer":{"status":"present"|"unclear"|"absent","text":string|null,"note"?:string},"redInk":{"verdict":"correct"|"wrong"|"partial"|"none"|"unclear","marks":string[],"correction":string|null,"score":string|null},"sharedMaterial"?:{"id"?:string,"title"?:string,"text":string},"parts"?:[{"partId":string,"label":string,"prompt":string,"studentAnswer"?:同上,"redInk"?:同上}],"unclearSegments":string[],"conceptTags":string[]}],"freeformText":string|null,"warnings":string[]}',
  ].join('\n');
  const filename = clean(options?.filename, 180);
  const titleHint = clean(options?.titleHint, titleLimit);
  const redInkMeaning = clean(options?.redInkMeaning, 400);
  const pageHint = options?.pageNumber !== undefined && options?.totalPages !== undefined &&
    Number.isSafeInteger(options.pageNumber) && Number.isSafeInteger(options.totalPages) &&
    options.pageNumber >= 1 && options.totalPages > 1
    ? `页码位置：第 ${options.pageNumber} / ${options.totalPages} 页（请保留原卷题号，不要编造其他页的题目）` : '';
  const userPrompt = [
    '请按双栏顺序完整识别这张试卷照片，直接输出JSON。',
    '只做忠实文字、公式与手写痕迹转写，严禁解题、推导计算或判断学生选项对错；保留题干开头的真题来源标注，遇到物理/几何示意图时简要描述图意，忽略OMR答题卡填涂泡与条码噪点。',
    filename ? `文件名：${filename}` : '',
    titleHint ? `标题提示：${titleHint}` : '',
    pageHint,
    redInkMeaning ? `红笔说明：${redInkMeaning}` : '',
  ].filter(Boolean).join('\n');
  return { systemPrompt, userPrompt };
}
