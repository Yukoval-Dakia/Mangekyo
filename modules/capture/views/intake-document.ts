import { factId, FactNotFoundError, type CommandContext, type FactId, type FactSnapshot, type FactWrite, type Revision } from '@mangekyo/kernel';
import materialFact from '@mangekyo/module-content/facts/material';
import { captureInt, captureObject as object, captureRecord, sanitizeText, sha256 } from '../parse.ts';
import { sourceEnvelope, type SourceEnvelope } from '../source.ts';
import { paperProcessPages, type PaperProcessPage } from '../paper-process.ts';
import { paperRunReview } from '../paper-process-review.ts';
import {
  renderStructuredPaperMarkdown, structuredPaperToDrafts, validateStructuredPaperDrafts,
  visionOcrSupports, visionPaperDraftsVersion,
  type StructuredPaperDraftQuestion, type StructuredPaperDrafts, type StructuredPaperOcr,
} from '../vision-paper-ocr.ts';

export { completeVisionIntakeCommand } from '../vision-paper-ocr.ts';
export {
  executionSlipTypes, neutralPaperChoices, paperLossKinds, paperStepId,
  type EvidenceCropRef, type ExecutionSlipType, type PaperChoice, type PaperLossKind, type PaperProcessPage, type PaperProcessStep,
} from '../paper-process.ts';
export type { paperRunReview } from '../paper-process-review.ts';

export const intakePurpose = 'storage';
export const intakeResearchPurpose = 'background-research';
const intakePurposePresets = ['save_only', 'learning', 'turn_only', 'ephemeral_24h'] as const;
type IntakePurposePreset = (typeof intakePurposePresets)[number];

export const materialType = materialFact.type;
export const captureMaterial = 'activity.captureTextMaterial';
export const intakeFactType = 'activity.intakeDocument';
export const captureIntakeCommand = 'activity.captureIntake';
export const correctIntakeCommand = 'activity.correctIntakeText';
export const enableIntakeLearningCommand = 'capture.enableIntakeLearning';
export const setIntakeResearchCommand = 'capture.setIntakeResearch';
export const completeCloudIntakeCommand = 'activity.completeCloudIntake';
export const retryVisionIntakeCommand = 'activity.retryVisionIntake';
export const appendIntakePagesCommand = 'activity.appendIntakePages';

export const materialTextLimit = 4000;
export const intakeTextLimit = 2_000_000;
export const intakeFileLimit = 25 * 1024 * 1024;
export const maxIntakePhotoPages = 6;
export const intakeMultiPageBodyLimit = 60 * 1024 * 1024;

export class IntakeLearningConflict extends Error {}
export class IntakeResearchConflict extends Error {}
export class IntakeVisionRetryConflict extends Error {}
export class IntakeAppendPagesConflict extends Error {}

const intakeMediaTypes = [
  'application/pdf', 'image/avif', 'image/heic', 'image/heif', 'image/jpeg',
  'image/png', 'image/tiff', 'image/webp', 'text/markdown', 'text/plain',
] as const;
type IntakeMediaType = (typeof intakeMediaTypes)[number];

const intakeFailureText = '这份原件已保存，但未能自动抽取文字。请打开材料详情下载原件，或在这里手动补充文字。';
const intakePendingText = '原件已保存，正在由 MinerU 云识别。';
const intakeVisionPendingText = '原件已保存，正在由视觉模型识别公式与手写内容。';

const extractionStatuses = ['ok', 'partial', 'failed', 'corrected', 'pending'] as const;
const extractionMethods = ['pdfkit', 'vision', 'pdfkit+vision', 'utf8', 'learner', 'mineru', 'vision_llm', 'vision_fallback'] as const;
const extractionStages = ['queued', 'extracting', 'ready', 'fallback', 'failed'] as const;
const pageExtractionStatuses = ['pending', 'ready', 'fallback', 'failed'] as const;

type IntakeExtractionStatus = (typeof extractionStatuses)[number];
type IntakeExtractionMethod = (typeof extractionMethods)[number];
export type IntakeRequestedExtraction = 'mineru' | 'vision_llm';
export type IntakeExtractionStage = (typeof extractionStages)[number];
type IntakePageExtractionStatus = (typeof pageExtractionStatuses)[number];

export type IntakeOriginal = { readonly name: string; readonly mediaType: IntakeMediaType; readonly size: number; readonly sha256: string };
export type IntakePageOriginal = IntakeOriginal & { readonly page: number };
export type IntakePageExtraction = {
  readonly page: number; readonly status: IntakePageExtractionStatus; readonly method: 'vision_llm' | 'vision_fallback';
  readonly text: string; readonly error: string | null; readonly warnings: readonly string[];
  readonly questionCount: number; readonly paperTitle?: string | null; readonly subject?: string | null;
};
export type IntakeExtraction = {
  readonly status: IntakeExtractionStatus; readonly method: IntakeExtractionMethod;
  readonly text: string; readonly error: string | null; readonly warnings: readonly string[];
  readonly pages: number | null; readonly truncated: boolean; readonly characterCount: number;
  readonly stage?: IntakeExtractionStage; readonly drafts?: StructuredPaperDrafts;
  readonly pageExtractions?: readonly IntakePageExtraction[]; readonly paperProcess?: readonly PaperProcessPage[];
};
export type IntakeDocument = {
  readonly blindDrop?: true; readonly paperReview?: ReturnType<typeof paperRunReview>;
  readonly purposePreset?: Exclude<IntakePurposePreset, 'ephemeral_24h'>;
  readonly materialId: FactId; readonly title: string; readonly learnerNote?: string;
  readonly original: IntakeOriginal; readonly originals?: readonly IntakePageOriginal[];
  readonly extraction: IntakeExtraction; readonly requestedExtraction?: IntakeRequestedExtraction;
};
export type CorrectIntakeInput = { readonly expectedRev: number; readonly materialId: FactId; readonly intakeId: FactId } & (
  | { readonly text: string } | { readonly draftId: string; readonly partId?: string; readonly text: string | null }
);
type MultiPageVisionLocalInput = {
  readonly status: 'ok' | 'partial' | 'failed'; readonly text: string; readonly error: string | null;
  readonly warnings: readonly string[]; readonly pages: number | null; readonly truncated: boolean;
};
type MultiPageVisionOutcomeInput =
  | { readonly page: number; readonly kind: 'vision_llm'; readonly ocr: StructuredPaperOcr }
  | { readonly page: number; readonly kind: 'vision_fallback'; readonly fallbackReason: string; readonly local: MultiPageVisionLocalInput }
  | { readonly page: number; readonly kind: 'preserved'; readonly extraction: IntakePageExtraction; readonly questions: readonly StructuredPaperDraftQuestion[] };

export const retainedWithoutExtraction: IntakeExtraction = {
  status: 'failed', method: 'learner', text: '', error: '按所选用途仅保留原件，未安排识别。',
  warnings: [], pages: null, truncated: false, characterCount: 0,
};

export function intakePreset(value: unknown): IntakePurposePreset {
  if (value === undefined) return 'save_only';
  if ((intakePurposePresets as readonly unknown[]).includes(value)) return value as IntakePurposePreset;
  throw new Error('交入用途无效。');
}

export function intakePurposes(preset: IntakePurposePreset): readonly string[] {
  switch (preset) {
    case 'save_only': return [intakePurpose];
    case 'learning': return [intakePurpose, 'teaching', intakeResearchPurpose];
    case 'turn_only': return [intakePurpose, 'turn-only'];
    case 'ephemeral_24h': return [];
  }
}

export function intakeRetention(purposePreset: IntakePurposePreset, expiresAt: unknown, createdAtMs: number):
  { purposePreset: IntakeDocument['purposePreset'] & string; expiresAt?: never } |
  { purposePreset: 'ephemeral_24h'; expiresAt: string } {
  const maximum = createdAtMs + 24 * 60 * 60 * 1000;
  if (purposePreset !== 'ephemeral_24h') {
    if (expiresAt !== undefined) throw new Error('仅临时交入可设置到期时间。');
    return { purposePreset };
  }
  const expiry = expiresAt === undefined ? maximum : typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(expiry) || expiry <= createdAtMs || expiry > maximum) {
    throw new Error('临时交入的到期时间须在未来 24 小时内。');
  }
  return { purposePreset, expiresAt: new Date(expiry).toISOString() };
}

function text(input: unknown, label: string, limit = 1_000, allowEmpty = false): string {
  if (typeof input !== 'string') throw new Error(`${label}必须是文本。`);
  if (!input.isWellFormed() || input.includes('\u0000')) throw new Error(`${label}包含无效字符。`);
  if (!allowEmpty && !input.trim()) throw new Error(`${label}不能为空。`);
  if (input.length > limit) throw new Error(`${label}超过 ${limit} 字。`);
  return input;
}

const parseRev = (value: unknown, message: string) => captureInt(value, 1, Number.MAX_SAFE_INTEGER, '', message);

function parseIntakeTarget(row: Record<string, unknown>, includeMaterialRev = false) {
  const expectedRev = parseRev(row.expectedRev, '缺少有效的原文版本。');
  const expectedMaterialRev = includeMaterialRev && row.expectedMaterialRev !== undefined
    ? parseRev(row.expectedMaterialRev, '缺少有效的材料版本。') : undefined;
  return {
    materialId: factId(text(row.materialId, '材料标识', 26)),
    intakeId: factId(text(row.intakeId, '交入记录标识', 26)),
    expectedRev,
    ...(expectedMaterialRev === undefined ? {} : { expectedMaterialRev }),
  };
}

export function intakeLearningInput(input: unknown) {
  const row = object(input);
  return { ...parseIntakeTarget(row), phase: row.phase === 'activate' ? 'activate' as const : 'authorize' as const };
}

export function intakeResearchPermission(input: unknown) {
  const { materialId, intakeId, expectedRev, enabled } = object(input);
  if (typeof enabled !== 'boolean') throw new Error('原件版本或后台用途无效。');
  return {
    materialId: factId(String(materialId)), intakeId: factId(String(intakeId)),
    expectedRev: parseRev(expectedRev, '原件版本或后台用途无效。'), enabled,
  };
}

export function intakeDocumentPages(document: IntakeDocument): readonly IntakePageOriginal[] {
  return document.originals?.length ? document.originals : [{ ...document.original, page: 1 }];
}

export function retryableVisionPages(document: IntakeDocument): readonly number[] {
  const { extraction } = document;
  if (document.purposePreset && document.purposePreset !== 'learning') return [];
  if (!visionOcrSupports(document.original.mediaType) &&
      !(document.original.mediaType === 'application/pdf' && document.requestedExtraction === 'vision_llm')) return [];
  if (extraction.status === 'corrected' || extraction.method === 'learner' || extraction.status === 'pending') return [];
  if (extraction.pageExtractions?.length) {
    return extraction.pageExtractions.filter(item => item.status === 'fallback' || item.status === 'failed').map(item => item.page);
  }
  if (extraction.method === 'vision' || extraction.method === 'vision_fallback' ||
      extraction.stage === 'fallback' || extraction.status === 'failed' ||
      (document.original.mediaType === 'application/pdf' && extraction.status === 'partial')) {
    return intakeDocumentPages(document).map(item => item.page);
  }
  return [];
}

export function canRetryVisionExtraction(document: IntakeDocument): boolean {
  return retryableVisionPages(document).length > 0;
}

export function archivedIntake(input: unknown): IntakeDocument & { readonly envelope: SourceEnvelope } {
  const document = intakeDocument(input);
  const { original, materialId, extraction, title } = document;
  const kind = original.mediaType.startsWith('image/') ? 'photo' : original.mediaType === 'application/pdf' ? 'pdf' : 'text';
  const pages = intakeDocumentPages(document);
  return {
    ...document,
    envelope: sourceEnvelope({
      kind, occurredAt: null, recordedAt: null, retentionPolicy: 'retained',
      originals: pages.map(({ page, ...meta }) => ({ ...meta, blobRef: page === 1 ? `intake:${materialId}` : `intake:${materialId}:page:${page}` })),
      unit: {
        kind: 'capture', title,
        blocks: kind === 'text' && extraction.text ? [{
          id: 'text', parentId: null,
          body: {
            kind: 'capture', layer: 'source', status: 'known', text: extraction.text,
            ...(extraction.status === 'corrected' ? { author: 'learner', sticky: true } : {}),
          },
        }] : [],
      },
    }),
  };
}

function originalName(input: unknown): string {
  const name = text(input, '原件名称', 180);
  if (name === '.' || name === '..' || name.includes('/')) throw new Error('原件名称包含无效字符。');
  return name;
}

export function intakeFilename(value: unknown) {
  return typeof value === 'string' && value !== '' ? originalName(value) : '';
}

export function intakeTitle(value: unknown, fallback: string) {
  let title = typeof value === 'string' ? value.trim() : '';
  title = title.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 240);
  if (!title || !title.isWellFormed() || title.includes('\u0000')) title = fallback;
  return title.slice(0, 240).toWellFormed() || '未命名材料';
}

export function learnerNoteText(value: unknown): string {
  return text(value, '学习者备注', 240);
}

export function intakeOriginal(input: unknown): IntakeOriginal {
  const value = object(input);
  if (typeof value.mediaType !== 'string' || !(intakeMediaTypes as readonly string[]).includes(value.mediaType)) {
    throw new Error('原件类型不受支持。');
  }
  return {
    name: originalName(value.name), mediaType: value.mediaType as IntakeMediaType,
    size: captureInt(value.size, 1, intakeFileLimit, '原件大小'),
    sha256: sha256(value.sha256, '原件摘要必须是 64 位小写十六进制数。'),
  };
}

export function pendingPageExtraction(page: number): IntakePageExtraction {
  return { page, status: 'pending', method: 'vision_llm', text: '', error: null, warnings: [], questionCount: 0 };
}

function failedPageExtraction(page: number, method: 'vision_llm' | 'vision_fallback', error: string): IntakePageExtraction {
  return { page, status: 'failed', method, text: '', error, warnings: [], questionCount: 0 };
}

function buildDrafts(paperTitle: string | null, subject: string | null, questions: readonly StructuredPaperDraftQuestion[]): StructuredPaperDrafts {
  return validateStructuredPaperDrafts({
    version: visionPaperDraftsVersion, confirmationRequired: true, paperTitle, subject, questions,
    pendingConfirmationCount: questions.length > 0 ? questions.length : 1,
  });
}

export function preserveReadyDrafts(
  drafts: StructuredPaperDrafts | undefined, readyPages: ReadonlySet<number>, defaultPageOne = false,
): StructuredPaperDrafts | undefined {
  if (!drafts || readyPages.size === 0) return undefined;
  const kept = drafts.questions
    .map(question => (defaultPageOne ? { ...question, pageNumber: question.pageNumber ?? 1 } : question))
    .filter(question => question.pageNumber !== undefined && readyPages.has(question.pageNumber))
    .map((question, index) => ({ ...question, index: index + 1 }));
  return kept.length > 0 ? buildDrafts(drafts.paperTitle, drafts.subject, kept) : undefined;
}

function parseExtractionBody(
  value: Record<string, unknown>,
  label: string,
  awaitingText: boolean,
  isFailed: boolean,
  msgs: { readonly hasBody: string; readonly emptyBody: string; readonly noErr: string; readonly needErr: string },
) {
  if (!Array.isArray(value.warnings) || value.warnings.length > 8) throw new Error(`${label}提示无效。`);
  const warnings = value.warnings.map(item => text(item, `${label}提示`, 500, true));
  const bodyText = text(value.text, `${label}文字`, intakeTextLimit, awaitingText);
  if (awaitingText && bodyText.length !== 0) throw new Error(msgs.hasBody);
  if (!awaitingText && !bodyText.trim()) throw new Error(msgs.emptyBody);
  const error = value.error === null ? null : text(value.error, `${label}错误`, 1_000, true);
  if (isFailed && (error === null || !error.trim())) throw new Error(msgs.needErr);
  if (!isFailed && error !== null) throw new Error(msgs.noErr);
  return { text: bodyText, error, warnings };
}

function intakePageExtraction(input: unknown): IntakePageExtraction {
  const value = object(input);
  const page = captureInt(value.page, 1, maxIntakePhotoPages, '分页识别页码');
  const status = value.status;
  if (!(pageExtractionStatuses as readonly unknown[]).includes(status)) throw new Error('分页识别状态无效。');
  const method = value.method;
  if (method !== 'vision_llm' && method !== 'vision_fallback') throw new Error('分页识别方式无效。');
  const body = parseExtractionBody(value, '分页识别', status === 'pending' || status === 'failed', status === 'failed', {
    hasBody: '未完成或失败页面不能保存正文。', emptyBody: '识别成功的页面必须包含文字。',
    needErr: '失败页面必须说明原因。', noErr: '非失败页面不能附带错误。',
  });
  const questionCount = captureInt(value.questionCount, 0, 120, '分页题目数量');
  const paperTitle = value.paperTitle === undefined ? undefined
    : value.paperTitle === null ? null : text(value.paperTitle, '分页标题', 240, true);
  const subject = value.subject === undefined ? undefined
    : value.subject === null ? null : text(value.subject, '分页科目', 40, true);
  return {
    page, status: status as IntakePageExtractionStatus, method, ...body, questionCount,
    ...(paperTitle !== undefined ? { paperTitle } : {}),
    ...(subject !== undefined ? { subject } : {}),
  };
}

function validatePageExtractions(input: unknown, status: IntakeExtractionStatus, pages: number | null): readonly IntakePageExtraction[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length === 0 || input.length > maxIntakePhotoPages) throw new Error('分页识别记录数量无效。');
  const items = input.map(intakePageExtraction);
  if (items.some((item, index) => item.page !== index + 1)) throw new Error('分页识别页码必须从 1 起连续递增。');
  if (status === 'pending') {
    if (!items.some(item => item.status === 'pending')) throw new Error('待识别多页记录至少需要一个待识别页面。');
  } else {
    if (items.some(item => item.status === 'pending')) throw new Error('已完成记录不能包含待识别页面。');
    if (pages !== null && pages !== items.length) throw new Error('分页识别页数与总页数不匹配。');
  }
  return items;
}

function failedExtraction(
  method: IntakeExtractionMethod, error: string,
  extra?: Partial<Pick<IntakeExtraction, 'pages' | 'stage' | 'pageExtractions'>>,
): IntakeExtraction {
  return { status: 'failed', method, text: '', error, warnings: [], pages: null, truncated: false, characterCount: 0, ...extra };
}

function buildTextExtraction(
  method: 'mineru' | 'vision_llm',
  raw: string,
  pages: number | null,
  rawWarnings: readonly string[],
  onEmpty: () => IntakeExtraction,
  extra?: Partial<Pick<IntakeExtraction, 'stage' | 'drafts'>>,
): IntakeExtraction {
  if (!raw.trim() || !raw.isWellFormed() || raw.includes('\u0000')) return onEmpty();
  const truncated = raw.length > intakeTextLimit;
  const content = truncated ? raw.slice(0, intakeTextLimit).toWellFormed() : raw;
  if (!content.trim()) return onEmpty();
  return {
    status: truncated ? 'partial' : 'ok', method, text: content, error: null,
    pages: pages !== null && Number.isSafeInteger(pages) && pages >= 0 && pages <= 1_000 ? pages : null,
    warnings: [...(truncated ? ['识别正文超过保存上限，已保留前 200 万字。'] : []), ...rawWarnings].slice(0, 8),
    truncated, characterCount: content.length, ...extra,
  };
}

export function pendingMineruExtraction(): IntakeExtraction {
  return { status: 'pending', method: 'mineru', text: '', error: null, warnings: [], pages: null, truncated: false, characterCount: 0 };
}

export function failedMineruExtraction(error: string): IntakeExtraction {
  return failedExtraction('mineru', sanitizeText(error, 1_000) || 'MinerU 识别失败。');
}

export function completeMineruExtraction(raw: string, pages: number | null): IntakeExtraction {
  return buildTextExtraction('mineru', raw, pages, [], () => failedMineruExtraction('MinerU 没有返回可用正文。'));
}

function intakeExtraction(input: unknown): IntakeExtraction {
  const value = object(input);
  const status = value.status as IntakeExtractionStatus;
  const method = value.method as IntakeExtractionMethod;
  if (!(extractionStatuses as readonly unknown[]).includes(status)) throw new Error('抽取状态无效。');
  if (!(extractionMethods as readonly unknown[]).includes(method)) throw new Error('抽取方式无效。');
  const body = parseExtractionBody(value, '抽取', status === 'failed' || status === 'pending', status === 'failed', {
    hasBody: '尚无抽取结果时不能保存正文。', emptyBody: '成功的抽取必须包含文字。',
    needErr: '失败状态必须说明原因。',
    noErr: status === 'partial' ? '部分成功状态不能用错误掩盖。' : '成功状态不能有抽取错误。',
  });
  const pages = value.pages === null ? null : captureInt(value.pages, 0, 1_000, '页数');
  const stage = value.stage as IntakeExtractionStage | undefined;
  if (stage !== undefined && !(extractionStages as readonly unknown[]).includes(stage)) throw new Error('抽取阶段无效。');
  const drafts = value.drafts === undefined ? undefined : validateStructuredPaperDrafts(value.drafts);
  const pageExtractions = validatePageExtractions(value.pageExtractions, status, pages);
  const paperProcess = value.paperProcess === undefined ? undefined : paperProcessPages(value.paperProcess);
  if (status === 'pending' && ((method !== 'mineru' && method !== 'vision_llm') || pages !== null || value.truncated !== false)) {
    throw new Error('待识别结果格式无效。');
  }
  if (status === 'pending' && stage !== undefined && stage !== 'queued' && stage !== 'extracting') throw new Error('待识别结果阶段无效。');
  if (typeof value.truncated !== 'boolean') throw new Error('抽取截断标记无效。');
  if (value.characterCount !== body.text.length) throw new Error('抽取字数与文字不匹配。');
  const allowsPendingPreservedDrafts = status === 'pending' && method === 'vision_llm' &&
    Boolean(pageExtractions?.some(item => item.status === 'ready'));
  if (drafts !== undefined) {
    if (!allowsPendingPreservedDrafts &&
        (status === 'pending' || status === 'failed' || status === 'corrected' || (method !== 'vision_llm' && method !== 'vision_fallback'))) {
      throw new Error('切题草案只能附在成功的视觉识别结果上。');
    }
    if (allowsPendingPreservedDrafts && pageExtractions) {
      const readyPages = new Set(pageExtractions.filter(item => item.status === 'ready').map(item => item.page));
      if (drafts.questions.some(question => question.pageNumber === undefined || !readyPages.has(question.pageNumber))) {
        throw new Error('保留的切题草案只能归属已完成页面。');
      }
    }
  }
  return {
    status, method, ...body, pages, truncated: value.truncated, characterCount: body.text.length,
    ...(stage !== undefined ? { stage } : {}),
    ...(drafts !== undefined ? { drafts } : {}),
    ...(pageExtractions !== undefined ? { pageExtractions } : {}),
    ...(paperProcess !== undefined ? { paperProcess } : {}),
  };
}

export function intakeDocument(input: unknown): IntakeDocument {
  const value = object(input);
  if (value.requestedExtraction !== undefined && value.requestedExtraction !== 'mineru' && value.requestedExtraction !== 'vision_llm') {
    throw new Error('交入识别方式无效。');
  }
  const extraction = intakeExtraction(value.extraction);
  if (extraction.method === 'mineru' && value.requestedExtraction !== 'mineru') throw new Error('云识别结果缺少对应的交入请求。');
  if ((extraction.method === 'vision_llm' || extraction.method === 'vision_fallback') && value.requestedExtraction !== 'vision_llm') {
    throw new Error('视觉识别结果缺少对应的交入请求。');
  }
  const original = intakeOriginal(value.original);
  let originals: readonly IntakePageOriginal[] | undefined;
  if (value.originals !== undefined) {
    if (!Array.isArray(value.originals) || value.originals.length === 0 || value.originals.length > maxIntakePhotoPages) {
      throw new Error(`多页拍卷支持 1 到 ${maxIntakePhotoPages} 页照片。`);
    }
    originals = value.originals.map(entry => {
      const row = object(entry);
      return { ...intakeOriginal(row), page: captureInt(row.page, 1, maxIntakePhotoPages, '多页原件页码') };
    });
    for (let index = 0; index < originals.length; index += 1) {
      const page = originals[index]!;
      if (page.page !== index + 1) throw new Error('多页原件页码必须从 1 起连续递增。');
      if (originals.length > 1 && !visionOcrSupports(page.mediaType)) throw new Error('多页合并拍卷仅支持照片文件。');
    }
    const first = originals[0]!;
    if (first.name !== original.name || first.mediaType !== original.mediaType || first.size !== original.size || first.sha256 !== original.sha256) {
      throw new Error('多页原件首页必须与主原件信息一致。');
    }
    if (extraction.pageExtractions && extraction.pageExtractions.length !== originals.length) {
      throw new Error('分页识别页数与原件页数不匹配。');
    }
  } else if (extraction.pageExtractions && extraction.pageExtractions.length !== 1) {
    throw new Error('单页原件不能包含多页识别记录。');
  }
  const preset = value.purposePreset === undefined ? undefined : intakePreset(value.purposePreset);
  if (preset === 'ephemeral_24h' || value.expiresAt !== undefined) throw new Error('临时原件不能写入留存记录。');
  const document: IntakeDocument = {
    ...(value.blindDrop === true ? { blindDrop: true } : {}),
    ...(preset === undefined ? {} : { purposePreset: preset }),
    materialId: factId(text(value.materialId, '材料标识', 26, false)),
    title: materialFact.schema.parse({ title: value.title, text: '占位' }).title,
    ...(value.learnerNote === undefined ? {} : { learnerNote: learnerNoteText(value.learnerNote) }),
    original, ...(originals !== undefined ? { originals } : {}), extraction,
    ...(value.paperReview === undefined ? {} : { paperReview: paperRunReview(value.paperReview) }),
    ...(value.requestedExtraction === 'mineru' || value.requestedExtraction === 'vision_llm' ? { requestedExtraction: value.requestedExtraction } : {}),
  };
  const witnesses = intakeDocumentPages(document);
  for (const question of extraction.drafts?.questions ?? []) {
    const ref = question.diagramCropRef;
    if (!ref) continue;
    const matches = original.mediaType === 'application/pdf'
      ? ref.sha256 === original.sha256 && ref.page <= (extraction.pages ?? 0)
      : ref.rasterSha256 === undefined && witnesses.some(witness => witness.page === ref.page && witness.sha256 === ref.sha256);
    if (!document.blindDrop || ref.page !== (question.pageNumber ?? 1) || !matches) throw new Error('图式裁切与原件不匹配。');
  }
  if (extraction.paperProcess?.some(page => original.mediaType === 'application/pdf'
    ? page.originalSha256 !== original.sha256 || page.page > (extraction.pages ?? 0)
    : page.originalSha256 !== undefined || !witnesses.some(witness => witness.page === page.page && witness.sha256 === page.sha256))) {
    throw new Error('纸面过程与原件不匹配。');
  }
  if (document.materialId.length !== 26) throw new Error('材料标识无效。');
  return document;
}

function materialPreview(body: string): { readonly text: string; readonly truncated: boolean } {
  if (body.length <= materialTextLimit) return { text: body, truncated: false };
  for (let prefixLength = materialTextLimit; prefixLength >= 0; prefixLength -= 1) {
    const suffix = `\n\n…（全文共 ${body.length} 字；材料卡片只显示前 ${prefixLength} 字，完整抽取与原件见材料详情。）`;
    if (prefixLength + suffix.length <= materialTextLimit && body.slice(0, prefixLength).isWellFormed()) {
      return { text: body.slice(0, prefixLength) + suffix, truncated: true };
    }
  }
  return { text: body.slice(0, materialTextLimit).toWellFormed(), truncated: true };
}

function intakePreview(extraction: IntakeExtraction): string {
  if (extraction.status === 'pending') return extraction.method === 'vision_llm' ? intakeVisionPendingText : intakePendingText;
  if (extraction.status === 'failed') return extraction.error === retainedWithoutExtraction.error ? retainedWithoutExtraction.error! : intakeFailureText;
  const learnerAnswers: string[] = [];
  for (const question of extraction.drafts?.questions ?? []) {
    const label = `${question.pageNumber === undefined ? '' : `第 ${question.pageNumber} 页 · `}第 ${question.questionNumber} 题`;
    if (question.studentAnswer.learnerCorrected) learnerAnswers.push(`- ${label}：${question.studentAnswer.text ?? '未作答'}`);
    for (const part of question.parts ?? []) {
      if (part.studentAnswer?.learnerCorrected) learnerAnswers.push(`- ${label} ${part.label}：${part.studentAnswer.text ?? '未作答'}`);
    }
  }
  const display = learnerAnswers.length === 0
    ? extraction.text
    : `${['## 本人更正的原答', ...learnerAnswers].join('\n\n')}\n\n## 机器识别原文\n\n${extraction.text}`.slice(0, intakeTextLimit).toWellFormed();
  return materialPreview(display).text;
}

export function pendingVisionExtraction(
  stage: 'queued' | 'extracting' = 'queued',
  options?: {
    readonly pageCount?: number; readonly pageExtractions?: readonly IntakePageExtraction[];
    readonly preservedDrafts?: StructuredPaperDrafts; readonly preservedProcess?: readonly PaperProcessPage[];
  },
): IntakeExtraction {
  const pageExtractions = options?.pageExtractions ?? (
    options?.pageCount !== undefined && options.pageCount > 1
      ? Array.from({ length: options.pageCount }, (_, index) => pendingPageExtraction(index + 1)) : undefined
  );
  return {
    status: 'pending', method: 'vision_llm', text: '', error: null, warnings: [],
    pages: null, truncated: false, characterCount: 0, stage,
    ...(pageExtractions ? { pageExtractions } : {}),
    ...(options?.preservedDrafts ? { drafts: options.preservedDrafts } : {}),
    ...(options?.preservedProcess?.length ? { paperProcess: options.preservedProcess } : {}),
  };
}

export function failedVisionExtraction(error: string, method: 'vision_llm' | 'vision_fallback' = 'vision_llm', pageCount?: number): IntakeExtraction {
  const safeError = sanitizeText(error, 1_000) || '视觉识别失败。';
  const multiPage = pageCount !== undefined && Number.isSafeInteger(pageCount) && pageCount > 1 && pageCount <= maxIntakePhotoPages;
  return failedExtraction(method, safeError, {
    pages: multiPage ? pageCount : null, stage: 'failed',
    ...(multiPage ? { pageExtractions: Array.from({ length: pageCount }, (_, index) => failedPageExtraction(index + 1, method, safeError)) } : {}),
  });
}

export function completeVisionExtraction(ocr: StructuredPaperOcr, pages: number | null = null): IntakeExtraction {
  return buildTextExtraction(
    'vision_llm', renderStructuredPaperMarkdown(ocr), pages, ocr.warnings,
    () => failedVisionExtraction('视觉模型没有返回可用正文。'),
    { stage: 'ready', drafts: structuredPaperToDrafts(ocr) },
  );
}

export function fallbackVisionExtraction(local: MultiPageVisionLocalInput, fallbackReason: string): IntakeExtraction {
  const notice = sanitizeText(fallbackReason, 500) || '视觉识别不可用，已改用本地识别。';
  const cleanedLocalText = local.text.replaceAll('\0', '').toWellFormed();
  const truncatedByLimit = cleanedLocalText.length > intakeTextLimit;
  const safeLocalText = truncatedByLimit ? cleanedLocalText.slice(0, intakeTextLimit).toWellFormed() : cleanedLocalText;
  if (local.status === 'failed' || !safeLocalText.trim()) {
    const detail = local.error ? sanitizeText(local.error, 400) : '';
    const message = detail ? `${notice}；本地识别也失败：${detail}` : `${notice}，本地识别也没有可用结果。`;
    return failedExtraction('vision_fallback', message.slice(0, 1_000).toWellFormed(), { stage: 'failed' });
  }
  const truncated = local.truncated || truncatedByLimit;
  const warnings = [notice, ...(truncatedByLimit ? ['本地回退识别正文超过保存上限，已保留前 200 万字。'] : []), ...local.warnings]
    .slice(0, 8).map(item => sanitizeText(item, 500, false));
  return {
    status: truncated ? 'partial' : local.status, method: 'vision_fallback', text: safeLocalText,
    error: null, warnings, pages: local.pages, truncated, characterCount: safeLocalText.length, stage: 'fallback',
  };
}

export function captureIntakeInput(input: unknown) {
  const value = object(input);
  const materialId = factId(text(value.materialId, '材料标识', 26));
  const intakeId = factId(text(value.intakeId, '交入记录标识', 26));
  const document = intakeDocument({ ...value, materialId });
  if (document.purposePreset && intakePreset(document.purposePreset) !== 'learning' && document.requestedExtraction) {
    throw new Error('所选用途不允许后台识别。');
  }
  const material = materialFact.schema.parse({
    title: document.title, text: intakePreview(document.extraction),
    ...(value.savedAt === undefined ? {} : { savedAt: value.savedAt }),
  });
  return { materialId, intakeId, data: { material, document } };
}

export function correctIntakeInput(input: unknown): CorrectIntakeInput {
  const value = object(input);
  const target = parseIntakeTarget(value);
  if (value.draftId === undefined && value.partId === undefined) return { ...target, text: text(value.text, '更正文字', intakeTextLimit) };
  return {
    ...target, draftId: text(value.draftId, '题卡标识', 80),
    ...(value.partId === undefined ? {} : { partId: text(value.partId, '小题标识', 80) }),
    text: value.text === null ? null : text(value.text, '原答', 8_000).trim(),
  };
}

export function planMultiPageVisionWork(document: IntakeDocument) {
  const allPages = intakeDocumentPages(document);
  const existing = document.extraction.pageExtractions;
  if (!existing || existing.length !== allPages.length) return { totalPages: allPages.length, pagesToRun: allPages, preservedPages: [] };
  const byPage = new Map(existing.map(item => [item.page, item]));
  const pagesToRun: IntakePageOriginal[] = [];
  const preservedPages: Extract<MultiPageVisionOutcomeInput, { readonly kind: 'preserved' }>[] = [];
  const draftQuestions = document.extraction.drafts?.questions ?? [];
  for (const page of allPages) {
    const state = byPage.get(page.page);
    if (!state || state.status === 'pending') pagesToRun.push(page);
    else preservedPages.push({ page: page.page, kind: 'preserved', extraction: state, questions: draftQuestions.filter(q => q.pageNumber === page.page) });
  }
  return { totalPages: allPages.length, pagesToRun, preservedPages };
}

function uniqueDraftId(base: string, seen: Set<string>): string {
  const seed = sanitizeText(base, 80) || 'draft-q';
  if (!seen.has(seed)) {
    seen.add(seed);
    return seed;
  }
  for (let suffix = 2; ; suffix += 1) {
    const tag = `-${suffix}`;
    const candidate = `${seed.slice(0, 80 - tag.length).toWellFormed()}${tag}`;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      return candidate;
    }
  }
}

export function completeMultiPageVisionExtraction(outcomes: readonly MultiPageVisionOutcomeInput[], options?: { readonly titleHint?: string }): IntakeExtraction {
  if (outcomes.length === 0 || outcomes.length > maxIntakePhotoPages) throw new Error(`多页识别结果页数必须在 1 到 ${maxIntakePhotoPages} 之间。`);
  const sorted = [...outcomes].sort((left, right) => left.page - right.page);
  if (sorted.some((item, index) => item.page !== index + 1)) throw new Error('多页识别结果页码必须从 1 起连续递增。');
  const safeTitleHint = typeof options?.titleHint === 'string'
    ? options.titleHint.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 240).toWellFormed() : '';
  if (sorted.length === 1) {
    const single = sorted[0]!;
    if (single.kind === 'vision_llm') return completeVisionExtraction(single.ocr, 1);
    if (single.kind === 'vision_fallback') return fallbackVisionExtraction(single.local, single.fallbackReason);
    if (single.extraction.status === 'pending') throw new Error('已完成合并不能包含待识别页面。');
    if (single.extraction.status === 'failed') return failedVisionExtraction(single.extraction.error ?? '视觉识别失败。', single.extraction.method);
    const safeSingleText = single.extraction.text.replaceAll('\0', '').toWellFormed();
    if (!safeSingleText.trim()) return failedVisionExtraction('保留页面缺少可用正文。', single.extraction.method);
    return {
      status: single.extraction.status === 'fallback' ? 'partial' : 'ok', method: single.extraction.method,
      text: safeSingleText, error: null, warnings: single.extraction.warnings, pages: 1, truncated: false,
      characterCount: safeSingleText.length, stage: single.extraction.status === 'fallback' ? 'fallback' : 'ready',
      ...(single.questions.length > 0 ? {
        drafts: buildDrafts(single.extraction.paperTitle ?? (safeTitleHint || null), single.extraction.subject ?? null,
          single.questions.map((q, index) => ({ ...q, index: index + 1 }))),
      } : {}),
    };
  }

  const totalPages = sorted.length;
  const pageExtractions: IntakePageExtraction[] = [];
  const mergedQuestions: StructuredPaperDraftQuestion[] = [];
  const seenDraftIds = new Set<string>();
  const collectedWarnings: string[] = [];
  const fallbackPages: number[] = [];
  const failedPages: number[] = [];
  let readyPages = 0;
  let truncatedQuestions = false;
  let paperTitle: string | null = null;
  let subject: string | null = null;

  const appendQuestions = (questions: readonly StructuredPaperDraftQuestion[], page: number) => {
    for (const question of questions) {
      if (mergedQuestions.length >= 120) {
        truncatedQuestions = true;
        break;
      }
      mergedQuestions.push({ ...question, draftId: uniqueDraftId(question.draftId, seenDraftIds), index: mergedQuestions.length + 1, pageNumber: page });
    }
  };

  const recordPage = (entry: IntakePageExtraction, questions?: readonly StructuredPaperDraftQuestion[], title?: string | null, pageSubject?: string | null) => {
    pageExtractions.push(entry);
    if (entry.status === 'ready') {
      readyPages += 1;
      paperTitle ??= title ?? null;
      subject ??= pageSubject ?? null;
      if (questions) appendQuestions(questions, entry.page);
    } else if (entry.status === 'fallback') fallbackPages.push(entry.page);
    else failedPages.push(entry.page);
  };

  for (const item of sorted) {
    if (item.kind === 'vision_llm') {
      const rendered = renderStructuredPaperMarkdown(item.ocr);
      if (!rendered.trim() || !rendered.isWellFormed() || rendered.includes('\u0000')) {
        recordPage(failedPageExtraction(item.page, 'vision_llm', '视觉模型没有返回可用正文。'));
        continue;
      }
      for (const warning of item.ocr.warnings) collectedWarnings.push(`第 ${item.page} 页：${warning}`);
      recordPage({
        page: item.page, status: 'ready', method: 'vision_llm',
        text: rendered.length > intakeTextLimit ? rendered.slice(0, intakeTextLimit).toWellFormed() : rendered,
        error: null, warnings: item.ocr.warnings.slice(0, 8), questionCount: item.ocr.questions.length,
        ...(item.ocr.paperTitle !== null ? { paperTitle: item.ocr.paperTitle } : {}),
        ...(item.ocr.subject !== null ? { subject: item.ocr.subject } : {}),
      }, structuredPaperToDrafts(item.ocr, { pageNumber: item.page }).questions, item.ocr.paperTitle, item.ocr.subject);
    } else if (item.kind === 'preserved') {
      if (item.extraction.status === 'pending') throw new Error('已完成合并不能包含待识别页面。');
      recordPage(item.extraction, item.questions, item.extraction.paperTitle, item.extraction.subject);
    } else {
      const fb = fallbackVisionExtraction(item.local, item.fallbackReason);
      recordPage(fb.status === 'failed'
        ? failedPageExtraction(item.page, 'vision_fallback', fb.error ?? '视觉与本地识别均失败。')
        : { page: item.page, status: 'fallback', method: 'vision_fallback', text: fb.text, error: null, warnings: fb.warnings, questionCount: 0 });
    }
  }

  if (readyPages === 0 && fallbackPages.length === 0) {
    return failedExtraction('vision_fallback', `全部 ${totalPages} 页视觉识别失败，请点击重试视觉识别。`, { pages: totalPages, stage: 'failed', pageExtractions });
  }

  const resolvedTitle = intakeTitle(paperTitle ?? safeTitleHint, '多页拍照试卷');
  const lines = [`# ${resolvedTitle}`, '', `> ${[`共 ${totalPages} 页`, ...(subject ? [`科目：${subject}`] : [])].join('　')}`, ''];
  for (const page of pageExtractions) {
    lines.push(`## 第 ${page.page} 页`, '');
    if (page.status === 'ready') lines.push(page.text.replace(/^#\s+[^\n]*\n+(?:>\s+[^\n]*\n+)?/, '').trim() || page.text.trim(), '');
    else if (page.status === 'fallback') lines.push(`> 第 ${page.page} 页视觉识别回退本地识别，建议对该页点击重试视觉识别。`, '', page.text.trim(), '');
    else lines.push(`> 第 ${page.page} 页识别失败：${page.error ?? '请重试视觉识别。'}`, '');
  }
  const rawMerged = (lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n').replaceAll('\0', '').toWellFormed();
  const truncated = rawMerged.length > intakeTextLimit;
  const content = truncated ? rawMerged.slice(0, intakeTextLimit).toWellFormed() : rawMerged;

  const warnings: string[] = [];
  if (truncated) warnings.push('合并识别正文超过保存上限，已保留前 200 万字。');
  if (truncatedQuestions) warnings.push('多页合并题目超过 120 题上限，已保留前 120 道切题草案，其余题目请查看全文正文。');
  const hasRetryable = fallbackPages.length > 0 || failedPages.length > 0;
  if (hasRetryable) {
    const label = [...fallbackPages, ...failedPages].sort((a, b) => a - b).map(page => `第 ${page} 页`).join('、');
    warnings.push(readyPages > 0
      ? `${label}视觉识别回退或失败，已保留其余 ${readyPages} 页清晰结果；可仅针对失败页重试视觉识别。`
      : `${label}已回退本地识别或失败，建议点击重试视觉识别。`);
  }
  for (const warning of collectedWarnings) {
    if (warnings.length >= 8) break;
    warnings.push(sanitizeText(warning, 500, false));
  }

  return {
    status: truncated || hasRetryable ? 'partial' : 'ok', method: readyPages > 0 ? 'vision_llm' : 'vision_fallback',
    text: content, error: null, warnings: warnings.slice(0, 8), pages: totalPages, truncated,
    characterCount: content.length, stage: hasRetryable ? 'fallback' : 'ready',
    ...(readyPages > 0 ? { drafts: buildDrafts(paperTitle ?? (safeTitleHint || null), subject, mergedQuestions) } : {}),
    pageExtractions,
  };
}

export function retryVisionIntakeInput(input: unknown) {
  const value = object(input);
  const target = parseIntakeTarget(value, true);
  let pages: number[] | undefined;
  if (value.pages !== undefined) {
    if (!Array.isArray(value.pages) || value.pages.length === 0 || value.pages.length > maxIntakePhotoPages) throw new Error('指定重试页码无效。');
    const seen = new Set<number>();
    pages = value.pages.map(raw => {
      const page = captureInt(raw, 1, maxIntakePhotoPages, '', '指定重试页码无效或重复。');
      if (seen.has(page)) throw new Error('指定重试页码无效或重复。');
      seen.add(page);
      return page;
    }).sort((left, right) => left - right);
  }
  return { ...target, ...(pages === undefined ? {} : { pages }) };
}

export function appendIntakePagesInput(input: unknown) {
  const value = object(input);
  const target = parseIntakeTarget(value, true);
  if (!Array.isArray(value.pages) || value.pages.length === 0 || value.pages.length >= maxIntakePhotoPages) {
    throw new Error(`单次续拍可追加 1 到 ${maxIntakePhotoPages - 1} 页照片。`);
  }
  const pages = value.pages.map(intakeOriginal);
  if (pages.some(page => !visionOcrSupports(page.mediaType))) throw new Error('续拍加页仅支持照片文件。');
  return { ...target, pages };
}

export async function readEditableIntake(
  ctx: CommandContext,
  input: { readonly intakeId: FactId; readonly materialId: FactId; readonly expectedRev: number; readonly expectedMaterialRev?: number },
  conflict: (msg: string) => Error,
  revMessage: string,
) {
  const document = await ctx.read.fact(input.intakeId, { mode: 'following' });
  if (document.type !== intakeFactType) throw new FactNotFoundError(input.intakeId);
  if (document.ref.rev !== input.expectedRev) throw conflict(revMessage);
  const archived = intakeDocument(document.value);
  if (archived.materialId !== input.materialId) throw conflict('材料标识与交入记录不匹配。');
  const material = await ctx.read.fact(archived.materialId, { mode: 'following' });
  if (material.type !== materialType) throw new FactNotFoundError(archived.materialId);
  if (input.expectedMaterialRev !== undefined && material.ref.rev !== input.expectedMaterialRev) {
    throw conflict('材料版本已经变更，请刷新后再试。');
  }
  return { document, material, archived };
}

export function intakeUpdateWrites(material: FactSnapshot, intakeId: FactId, intakeRev: Revision, nextDocument: IntakeDocument): readonly FactWrite[] {
  const saved = materialFact.schema.parse(material.value);
  return [
    {
      kind: 'correct', id: material.ref.id, expectedRev: material.ref.rev,
      data: { title: nextDocument.title, text: intakePreview(nextDocument.extraction), ...(saved.savedAt === undefined ? {} : { savedAt: saved.savedAt }) },
    },
    { kind: 'correct', id: intakeId, expectedRev: intakeRev, data: nextDocument },
  ];
}

export function parseIntakeCompletionInput(input: unknown, label: string, valid: (extraction: IntakeExtraction) => boolean) {
  const row = captureRecord(input, `${label}缺少有效的交入版本。`);
  if (typeof row.intakeId !== 'string' || !('extraction' in row)) throw new Error(`${label}缺少有效的交入版本。`);
  const expectedRev = parseRev(row.expectedRev, `${label}缺少有效的交入版本。`) as Revision;
  const expectedMaterialRev = parseRev(row.expectedMaterialRev, `${label}缺少有效的交入版本。`) as Revision;
  const extraction = intakeExtraction(row.extraction);
  if (!valid(extraction)) throw new Error(`${label}没有可保存的结果。`);
  return { intakeId: factId(row.intakeId), expectedRev, expectedMaterialRev, extraction };
}

export async function writeIntakeCompletion(
  ctx: CommandContext, input: ReturnType<typeof parseIntakeCompletionInput>, requested: IntakeRequestedExtraction,
): Promise<readonly FactWrite[]> {
  const document = await ctx.read.fact(input.intakeId, { mode: 'following' });
  if (document.type !== intakeFactType || document.ref.rev !== input.expectedRev) return [];
  const archived = intakeDocument(document.value);
  if (archived.requestedExtraction !== requested || archived.extraction.status !== 'pending') return [];
  const material = await ctx.read.fact(archived.materialId, { mode: 'following' });
  if (material.type !== materialType || material.ref.rev !== input.expectedMaterialRev) return [];
  return intakeUpdateWrites(material, input.intakeId, document.ref.rev, { ...archived, extraction: input.extraction });
}
