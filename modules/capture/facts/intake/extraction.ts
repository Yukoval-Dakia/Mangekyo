import { captureChoice, captureInt, captureObject as object, compact, opt } from '../../views/parse.ts';
import { paperBox } from '../../views/diagram-crop.ts';
import { paperProcessPages } from '../../views/paper-process.ts';
import {
  validateStructuredPaperDrafts, visionPaperDraftsVersion, type StructuredPaperDraftQuestion, type StructuredPaperDrafts,
} from '../../views/vision-paper-ocr.ts';
import type { IntakeExtraction, IntakePageExtraction } from '../../views/intake-document.ts';

export const intakeLimits = { text: 2_000_000, photos: 6 } as const;
export const extractionStatuses = ['ok', 'partial', 'failed', 'corrected', 'pending'] as const;
export const extractionMethods = ['pdfkit', 'vision', 'pdfkit+vision', 'utf8', 'learner', 'mineru', 'vision_llm', 'vision_fallback'] as const;
export const extractionStages = ['queued', 'extracting', 'ready', 'fallback', 'failed'] as const;
export const pageExtractionStatuses = ['pending', 'ready', 'fallback', 'failed'] as const;
export const emptyPageExtraction = { text: '', error: null, warnings: [], questionCount: 0 } as const;

export function text(input: unknown, label: string, limit = 1_000, allowEmpty = false): string {
  if (typeof input !== 'string') throw new Error(`${label}必须是文本。`);
  if (!input.isWellFormed() || input.includes('\u0000')) throw new Error(`${label}包含无效字符。`);
  if (!allowEmpty && !input.trim()) throw new Error(`${label}不能为空。`);
  if (input.length > limit) throw new Error(`${label}超过 ${limit} 字。`);
  return input;
}

export const failedPageExtraction = (page: number, method: 'vision_llm' | 'vision_fallback', error: string): IntakePageExtraction =>
  ({ ...emptyPageExtraction, page, status: 'failed', method, error });

export const buildDrafts = (
  paperTitle: string | null, subject: string | null, questions: readonly StructuredPaperDraftQuestion[],
  meta?: { readonly chapterTitle?: string; readonly chapterId?: string },
): StructuredPaperDrafts =>
  validateStructuredPaperDrafts({
    version: visionPaperDraftsVersion, confirmationRequired: true, paperTitle, subject, questions,
    pendingConfirmationCount: questions.length > 0 ? questions.length : 1,
    ...(meta?.chapterTitle && { chapterTitle: meta.chapterTitle }),
    ...(meta?.chapterId && { chapterId: meta.chapterId }),
  });

function parseExtractionBody(
  value: Record<string, unknown>, label: string, awaitingText: boolean, isFailed: boolean,
  msgs: { readonly hasBody: string; readonly noErr: string; readonly needErr: string },
) {
  if (!Array.isArray(value.warnings) || value.warnings.length > 8) throw new Error(`${label}提示无效。`);
  const warnings = value.warnings.map(item => text(item, `${label}提示`, 500, true));
  const bodyText = text(value.text, `${label}文字`, intakeLimits.text, awaitingText);
  if (awaitingText && bodyText.length !== 0) throw new Error(msgs.hasBody);
  const error = value.error === null ? null : text(value.error, `${label}错误`, 1_000, true);
  if (isFailed && (error === null || !error.trim())) throw new Error(msgs.needErr);
  if (!isFailed && error !== null) throw new Error(msgs.noErr);
  return { text: bodyText, error, warnings };
}

function artifact(value: Record<string, unknown>, pages: number, hasAnswers: boolean) {
  const artifactKind = opt(value.artifactKind, raw => captureChoice(raw, ['exam_sheet', 'board_or_notes'] as const, '原件类型无效。'));
  if (artifactKind !== 'board_or_notes') {
    if (value.spatialAnchors !== undefined) throw new Error('空间锚点缺少板书原件。');
    return compact({ artifactKind });
  }
  if (hasAnswers) throw new Error('课堂板书不能附带答卷。');
  const ids = new Set<string>();
  const spatialAnchors = photoPages(value.spatialAnchors, '板书锚点无效。', pages * 12).map(raw => {
    const row = object(raw);
    const id = text(row.id, '锚点标识', 64);
    const page = captureInt(row.page, 1, pages, '板书页码');
    const bbox = paperBox(row.bbox);
    if (!bbox || ids.has(id)) throw new Error('板书锚点重复或越界。');
    ids.add(id);
    return compact({ id, page, bbox, summary: text(row.summary, '锚点摘要', 240), emphasis: opt(row.emphasis, v => text(v, '强调', 40)) });
  });
  return { artifactKind, spatialAnchors };
}

function intakePageExtraction(input: unknown): IntakePageExtraction {
  const value = object(input);
  const page = captureInt(value.page, 1, intakeLimits.photos, '分页识别页码');
  const status = captureChoice(value.status, pageExtractionStatuses, '分页识别状态无效。');
  const method = captureChoice(value.method, ['vision_llm', 'vision_fallback'] as const, '分页识别方式无效。');
  const body = parseExtractionBody(value, '分页识别', status === 'pending' || status === 'failed', status === 'failed', {
    hasBody: '未完成或失败页面不能保存正文。', needErr: '失败页面必须说明原因。', noErr: '非失败页面不能附带错误。',
  });
  return compact({
    ...artifact(value, page, !!value.questionCount),
    page, status, method, ...body, questionCount: captureInt(value.questionCount, 0, 120, '分页题目数量'),
    paperTitle: opt(value.paperTitle, raw => (raw === null ? null : text(raw, '分页标题', 240, true))),
    subject: opt(value.subject, raw => (raw === null ? null : text(raw, '分页科目', 40, true))),
    chapterTitle: opt(value.chapterTitle, raw => (raw === null ? null : text(raw, '分页章名', 240, true))),
    chapterId: opt(value.chapterId, raw => (raw === null ? null : text(raw, '分页章标识', 80, true))),
  });
}

export function photoPages(input: unknown, message: string, limit: number = intakeLimits.photos): readonly unknown[] {
  if (!Array.isArray(input) || !input.length || input.length > limit) throw new Error(message);
  return input;
}

function validatePageExtractions(
  input: unknown, status: IntakeExtraction['status'], pages: number | null,
): readonly IntakePageExtraction[] | undefined {
  if (input === undefined) return undefined;
  const items = photoPages(input, '分页识别记录数量无效。').map(intakePageExtraction);
  if (items.some((item, index) => item.page !== index + 1)) throw new Error('分页识别页码必须从 1 起连续递增。');
  const pending = items.some(item => item.status === 'pending');
  if (status === 'pending' && !pending) throw new Error('待识别多页记录至少需要一个待识别页面。');
  if (status !== 'pending' && pending) throw new Error('已完成记录不能包含待识别页面。');
  if (pages !== null && pages !== items.length) throw new Error('分页识别页数与总页数不匹配。');
  return items;
}

export function intakeExtraction(input: unknown): IntakeExtraction {
  const value = object(input);
  const status = captureChoice(value.status, extractionStatuses, '抽取状态无效。');
  const method = captureChoice(value.method, extractionMethods, '抽取方式无效。');
  const body = parseExtractionBody(value, '抽取', status === 'failed' || status === 'pending', status === 'failed', {
    hasBody: '尚无抽取结果时不能保存正文。', needErr: '失败状态必须说明原因。',
    noErr: status === 'partial' ? '部分成功状态不能用错误掩盖。' : '成功状态不能有抽取错误。',
  });
  const pages = value.pages === null ? null : captureInt(value.pages, 0, 1_000, '页数');
  const stage = opt(value.stage, raw => captureChoice(raw, extractionStages, '抽取阶段无效。'));
  const drafts = opt(value.drafts, validateStructuredPaperDrafts);
  const pageExtractions = validatePageExtractions(value.pageExtractions, status, pages);
  const paperProcess = opt(value.paperProcess, paperProcessPages);
  if (status === 'pending' && ((method !== 'mineru' && method !== 'vision_llm') || pages !== null || value.truncated !== false)) {
    throw new Error('待识别结果格式无效。');
  }
  if (status === 'pending' && stage !== undefined && stage !== 'queued' && stage !== 'extracting') throw new Error('待识别结果阶段无效。');
  if (typeof value.truncated !== 'boolean') throw new Error('抽取截断标记无效。');
  if (value.characterCount !== body.text.length) throw new Error('抽取字数与文字不匹配。');
  if (drafts) {
    const preserved = status === 'pending' && method === 'vision_llm' && pageExtractions?.some(item => item.status === 'ready');
    const completedVision = status !== 'pending' && status !== 'failed' && (method === 'vision_llm' || method === 'vision_fallback');
    if (!preserved && !completedVision && !(status === 'corrected' && method === 'learner')) {
      throw new Error('切题草案只能附在成功的视觉识别结果上。');
    }
    if (preserved && drafts.questions.some(q => q.pageNumber === undefined || pageExtractions?.[q.pageNumber - 1]?.status !== 'ready')) {
      throw new Error('保留的切题草案只能归属已完成页面。');
    }
  }
  return compact({
    status, method, ...body, pages, truncated: value.truncated, characterCount: body.text.length,
    ...artifact(value, pages ?? 1, !!(drafts?.questions.length || paperProcess?.length || pageExtractions?.some(p => p.questionCount))),
    stage, drafts, pageExtractions, paperProcess,
    requiresVisionConsent: value.requiresVisionConsent === true ? true as const : undefined,
  });
}
