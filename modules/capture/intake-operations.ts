import { classifyKernelError, factId, isFactNotFound, isFactUnavailable, isRecord, LifecycleError, type FactId } from '@mangekyo/kernel';
import materialFact from '@mangekyo/module-content/facts/material';
import {
  appendIntakePagesCommand, appendIntakePagesInput, captureIntakeCommand, completeCloudIntakeCommand,
  completeVisionIntakeCommand, correctIntakeCommand, correctIntakeInput, enableIntakeLearningCommand,
  IntakeAppendPagesConflict, intakeDocument, intakeFactType, intakeFileLimit, intakeFilename,
  IntakeLearningConflict, intakeMultiPageBodyLimit, intakeOriginal, intakePreset, IntakeResearchConflict,
  intakeResearchPermission, intakeRetention, intakeTextLimit, intakeTitle, IntakeVisionRetryConflict,
  learnerNoteText, materialType, maxIntakePhotoPages, retryVisionIntakeCommand, retryVisionIntakeInput,
  setIntakeResearchCommand, type IntakeOriginal, type IntakePageOriginal,
} from './views/intake-document.ts';
import { projectIntakeMetadata, type IntakeMetadata } from './views/intake-view.ts';
import { visionOcrSupports } from './vision-paper-ocr.ts';
import { paperReturnSelection } from './paper.ts';
import { compact } from './parse.ts';
import { clientRequest, RequestError } from './views/request.ts';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from './source.ts';

type HttpHeaders = Record<string, string | string[] | undefined>;
type LifecycleView = { readonly status: number; readonly message: string; readonly code?: string | undefined };
type IntakePrivacyInput = { readonly purposePreset?: unknown; readonly expiresAt?: unknown; readonly signal?: AbortSignal | undefined };
type PageFileInput<B extends Uint8Array = Uint8Array> = { readonly filename?: unknown; readonly declaredType?: unknown; readonly bytes: B };
type CaptureCommon = IntakePrivacyInput & {
  readonly requestId: unknown; readonly title?: unknown; readonly learnerNote?: unknown;
  readonly extraction?: unknown; readonly deletionWatermark?: unknown;
};
type MaterialRevReq = { readonly materialId: unknown; readonly requestId: unknown; readonly expectedRev: unknown };
export type IntakeCaptureInput = CaptureCommon & PageFileInput<Uint8Array>;
export type IntakeMultiPageCaptureInput<B extends Uint8Array = Uint8Array> = CaptureCommon & {
  readonly pages: readonly PageFileInput<B>[];
};
export type IntakeAppendPagesInput<B extends Uint8Array = Uint8Array> = MaterialRevReq & {
  readonly expectedMaterialRev?: unknown; readonly pages: readonly PageFileInput<B>[];
};
export type IntakeCorrectInput = MaterialRevReq & { readonly text: unknown; readonly draftId?: unknown; readonly partId?: unknown };
export type IntakeRetryVisionInput = MaterialRevReq & { readonly expectedMaterialRev?: unknown; readonly pages?: unknown };
export type DetectedDocument = { readonly kind: string; readonly mediaType: string };
export const PDF_PAGE_BATCH_SIZE = maxIntakePhotoPages;
export const MAX_LONG_PDF_PAGES = 120;
export type PdfPageBatch = {
  readonly batchIndex: number; readonly totalBatches: number;
  readonly startPage: number; readonly endPage: number; readonly pageNumbers: readonly number[];
};
export type PdfBatchPlan = {
  readonly totalPages: number; readonly processedPages: number;
  readonly truncated: boolean; readonly batchSize: number; readonly batches: readonly PdfPageBatch[];
};
export type PdfBatchFailure = { readonly batchIndex: number; readonly startPage: number; readonly endPage: number; readonly error: string };
type PdfBatchOptions = { readonly batchSize?: number; readonly maxPages?: number };
type CapturePrepareTools<D extends DetectedDocument> = {
  readonly isBuffer: (value: unknown) => boolean;
  readonly materialIdFor: (requestId: string) => FactId;
  readonly parseWatermark: (input: { deletionWatermark?: unknown }) => string;
  readonly identify: (bytes: Uint8Array, extension: string, declaredType: unknown) => D | null;
  readonly sha256: (bytes: Uint8Array) => string;
};
type UploadTools<D extends DetectedDocument> = Pick<CapturePrepareTools<D>, 'isBuffer' | 'identify' | 'sha256'>;
type ErrorOpts = {
  readonly includeCode?: boolean | undefined; readonly syntaxMessage?: string | undefined; readonly notFoundAs404?: boolean | undefined;
};
type BytesCapture<B extends Uint8Array> = Omit<IntakeCaptureInput, 'bytes'> & { readonly bytes: B };
const PHOTO_FORMATS = '照片（PNG/JPEG/HEIC/HEIF/AVIF/TIFF/WebP）';
export const isWebpMagicBytes = (b: Uint8Array): boolean =>
  b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
export const detectMagicDocument = (bytes: Uint8Array): DetectedDocument | null =>
  isWebpMagicBytes(bytes) ? { kind: 'image', mediaType: 'image/webp' } : null;
export function estimatePdfPageCount(bytes: Uint8Array): number | null {
  if (bytes.length < 6 || bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46 || bytes[4] !== 0x2d) {
    return null;
  }
  const text = new TextDecoder('latin1').decode(bytes);
  let maxTree = 0;
  for (const m of text.matchAll(/<<[^<>]{0,512}\/Type\s*\/Pages(?![A-Za-z0-9_])[^<>]{0,512}>>/g)) {
    const count = Number(/\/Count\s+(\d{1,6})\b/.exec(m[0])?.[1] ?? 0);
    if (Number.isSafeInteger(count) && count > maxTree) maxTree = count;
  }
  let leaves = 0;
  for (const _ of text.matchAll(/\/Type\s*\/Page(?![A-Za-z0-9_])/g)) leaves += 1;
  return Math.max(maxTree, leaves) || null;
}
export function planPdfPageBatches(totalPages: number, options?: PdfBatchOptions): PdfBatchPlan {
  if (!Number.isSafeInteger(totalPages) || totalPages < 1) throw new RequestError(400, 'PDF 页数无效。');
  const clamp = (val: number | undefined, def: number, hi: number) => Math.min(hi, Math.max(1, Number.isSafeInteger(val) ? val! : def));
  const batchSize = clamp(options?.batchSize, PDF_PAGE_BATCH_SIZE, maxIntakePhotoPages);
  const maxPages = clamp(options?.maxPages, MAX_LONG_PDF_PAGES, MAX_LONG_PDF_PAGES);
  const processedPages = Math.min(totalPages, maxPages);
  const totalBatches = Math.ceil(processedPages / batchSize);
  const batches = Array.from({ length: totalBatches }, (_, batchIndex) => {
    const startPage = batchIndex * batchSize + 1;
    const endPage = Math.min(processedPages, startPage + batchSize - 1);
    const pageNumbers = Array.from({ length: endPage - startPage + 1 }, (__, i) => startPage + i);
    return { batchIndex, totalBatches, startPage, endPage, pageNumbers };
  });
  return { totalPages, processedPages, truncated: totalPages > maxPages, batchSize, batches };
}
export async function processPdfPageBatches<T>(
  totalPages: number, runBatch: (batch: PdfPageBatch) => Promise<readonly T[]>,
  options?: PdfBatchOptions & { readonly signal?: AbortSignal },
) {
  const { processedPages, truncated, batches } = planPdfPageBatches(totalPages, options);
  const items: T[] = [];
  const failedBatches: PdfBatchFailure[] = [];
  for (const batch of batches) {
    options?.signal?.throwIfAborted();
    try { items.push(...(await runBatch(batch))); } catch (err) {
      if (options?.signal?.aborted) throw err;
      const error = err instanceof Error ? err.message : String(err);
      failedBatches.push({ batchIndex: batch.batchIndex, startPage: batch.startPage, endPage: batch.endPage, error });
    }
    await Promise.resolve();
  }
  return { items, totalPages, processedPages, truncated, batchCount: batches.length, failedBatches };
}
function wrapRequestError<T>(fn: () => T, fallback: string): T {
  try { return fn(); } catch (error) { throw new RequestError(400, error instanceof Error ? error.message : fallback); }
}
export const parseIntakePrivacy = (input: IntakePrivacyInput, now = Date.now()) =>
  wrapRequestError(() => intakeRetention(intakePreset(input.purposePreset), input.expiresAt, now), '交入用途无效。');
const extensionOf = (name: string): string => /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1]?.toLowerCase() ?? '';
const decodeLatin1Utf8 = (value: string): string => new TextDecoder('utf-8').decode(Uint8Array.from(value, ch => ch.charCodeAt(0) & 0xff));
function originalDownloadHeaders(original: { readonly name: string; readonly mediaType: string }, size: number): Record<string, string> {
  const ascii = (original.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').replace(/\.+$/g, '_') || 'document').slice(0, 120);
  const rfc5987 = encodeURIComponent(original.name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  return {
    'Content-Type': original.mediaType, 'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987}`,
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Length': String(size),
  };
}
function intakeFormText(form: FormData, field: string): string | undefined {
  const values = form.getAll(field);
  if (values.length === 0) return undefined;
  if (values.length !== 1 || typeof values[0] !== 'string') throw new RequestError(400, '交入表单包含重复或无效的字段：' + field);
  return values[0];
}
function multipartFiles(form: FormData, allowMultiple = true): readonly File[] {
  const single = form.getAll('file');
  const multi = form.getAll('files');
  if (single.length > 0 && multi.length > 0) throw new RequestError(400, '请统一使用 file 或 files 字段上传文件，不要混用。');
  const raw = single.length > 0 ? single : multi;
  if (raw.some(v => !v || typeof v === 'string')) throw new RequestError(400, '文件表单字段无效。');
  const files = raw as File[];
  if (files.length === 0 || (!allowMultiple && files.length !== 1)) throw new RequestError(400, '请选择一个文件。');
  return files;
}
export function parseMultipartIntakeForm(
  form: FormData, hasPapers: boolean, parseWatermark: (input: { deletionWatermark?: unknown }) => string,
  options?: { readonly allowMultiple?: boolean },
) {
  const files = multipartFiles(form, options?.allowMultiple ?? true);
  const field = (name: string) => intakeFormText(form, name);
  const watermark = parseWatermark({ deletionWatermark: field('deletionWatermark') });
  const intent = field('intent');
  const baseFields = {
    deletionWatermark: watermark, requestId: field('requestId'), title: field('title'), learnerNote: field('learnerNote'),
    extraction: field('extraction'), purposePreset: field('purposePreset'), expiresAt: field('expiresAt'),
  };
  const singleFields = (file: File) => ({ ...baseFields, filename: file.name, declaredType: file.type });
  if (intent === 'paper-return' && hasPapers) {
    if (baseFields.purposePreset !== undefined || baseFields.expiresAt !== undefined) throw new RequestError(400, '纸卷拍回使用独立的授权入口。');
    if (files.length !== 1) throw new RequestError(400, '纸卷拍回单次仅支持上传一个文件。');
    return {
      kind: 'paper-return' as const, file: files[0]!, watermark, fields: singleFields(files[0]!),
      paperFields: { issuanceId: field('issuanceId'), page: field('page'), purpose: field('purpose'), retryId: field('retryId') },
    };
  }
  if (intent === undefined) {
    if (files.length === 1) return { kind: 'capture' as const, file: files[0]!, files, watermark, fields: singleFields(files[0]!) };
    if (files.length > maxIntakePhotoPages) throw new RequestError(400, `单次最多合并 ${maxIntakePhotoPages} 页试卷照片。`);
    return { kind: 'capture-pages' as const, files, watermark, fields: baseFields };
  }
  throw new RequestError(400, '交入用途无效。');
}
function parseMultipartAppendPagesForm(form: FormData) {
  const files = multipartFiles(form);
  if (files.length >= maxIntakePhotoPages) throw new RequestError(400, `单次续拍最多追加 ${maxIntakePhotoPages - 1} 页照片。`);
  const parsePosInt = (raw: string | undefined) => (raw !== undefined && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN);
  const expectedMaterialRevRaw = intakeFormText(form, 'expectedMaterialRev');
  return compact({
    files, requestId: intakeFormText(form, 'requestId'), expectedRev: parsePosInt(intakeFormText(form, 'expectedRev')),
    expectedMaterialRev: expectedMaterialRevRaw === undefined ? undefined : parsePosInt(expectedMaterialRevRaw),
  });
}
export function requireHeaderRequestId(headers: HttpHeaders): string {
  const requestId = headers['x-request-id'];
  if (typeof requestId !== 'string' || requestId.trim() === '') throw new RequestError(400, '请求标识无效。');
  return requestId;
}
export function buildHeaderIntakeInput(
  headers: HttpHeaders, requestId: string, contentType: string,
  parseWatermark: (input: { deletionWatermark?: unknown }) => string,
) {
  const watermark = parseWatermark({ deletionWatermark: headers['x-deletion-watermark'] });
  const decode = (key: string) => (typeof headers[key] === 'string' ? decodeLatin1Utf8(headers[key] as string) : undefined);
  const fields = {
    requestId, deletionWatermark: watermark, title: decode('x-title'), learnerNote: decode('x-learner-note'),
    filename: decode('x-filename'), declaredType: contentType, extraction: headers['x-intake-extraction'],
    purposePreset: headers['x-intake-purpose-preset'], expiresAt: headers['x-intake-expires-at'],
  };
  return { watermark, fields };
}
type FileUploadOpts = {
  readonly empty: string; readonly overFile: string; readonly unsupported: string;
  readonly invalid: string; readonly fallbackName: string; readonly requireVision: boolean;
};
function prepareUploadedFile<D extends DetectedDocument, B extends Uint8Array>(
  entry: PageFileInput<B>, tools: UploadTools<D>, opts: FileUploadOpts,
) {
  if (!tools.isBuffer(entry.bytes) || entry.bytes.length === 0) throw new RequestError(400, opts.empty);
  if (entry.bytes.length > intakeFileLimit) throw new RequestError(413, opts.overFile);
  const filename = wrapRequestError(() => intakeFilename(entry.filename), '原件名称无效。');
  const identified = tools.identify(entry.bytes, extensionOf(filename.trimEnd()), entry.declaredType);
  const magic = detectMagicDocument(entry.bytes) as D | null;
  const detected = identified && !(magic && identified.kind === 'text') ? identified : (magic ?? identified);
  if (!detected || (opts.requireVision && !visionOcrSupports(detected.mediaType))) throw new RequestError(415, opts.unsupported);
  const meta = { name: filename || opts.fallbackName, mediaType: detected.mediaType, size: entry.bytes.length };
  const original = wrapRequestError(() => intakeOriginal({ ...meta, sha256: tools.sha256(entry.bytes) }), opts.invalid);
  return { bytes: entry.bytes, detected, original };
}
function preparePhotoPages<D extends DetectedDocument, B extends Uint8Array>(
  entries: readonly PageFileInput<B>[], tools: UploadTools<D>,
  opts: Pick<FileUploadOpts, 'unsupported' | 'invalid' | 'requireVision'> & {
    readonly itemLabel: string; readonly overTotal: string; readonly fallbackPrefix: string;
  },
) {
  let totalBytes = 0;
  return entries.map((entry, index) => {
    const page = index + 1;
    const item = prepareUploadedFile(entry, tools, {
      ...opts, empty: `第 ${page} ${opts.itemLabel}为空。`, overFile: `第 ${page} ${opts.itemLabel}超过 25 MB。`,
      fallbackName: `${opts.fallbackPrefix}第${page}页`,
    });
    if ((totalBytes += entry.bytes.length) > intakeMultiPageBodyLimit) throw new RequestError(413, opts.overTotal);
    return { page, ...item };
  });
}
function prepareCaptureMeta<D extends DetectedDocument>(
  input: CaptureCommon, privacy: ReturnType<typeof parseIntakePrivacy>, requestId: string,
  deps: CapturePrepareTools<D>, fallbackTitle: string, invalidTitle: string,
) {
  const title = intakeTitle(input.title, fallbackTitle);
  const learnerNote = input.learnerNote === undefined ? undefined : wrapRequestError(() => learnerNoteText(input.learnerNote), '学习者备注无效。');
  wrapRequestError(() => materialFact.schema.parse({ title, text: '原件' }), invalidTitle);
  const materialId = deps.materialIdFor(requestId);
  return { ...compact({ requestId, materialId, deletionWatermark: deps.parseWatermark(input), title, learnerNote }), ...privacy };
}
export function prepareIntakeCapture<D extends DetectedDocument>(input: IntakeCaptureInput, deps: CapturePrepareTools<D>) {
  const privacy = parseIntakePrivacy(input);
  const requestId = clientRequest(input.requestId);
  const { detected, original } = prepareUploadedFile(input, deps, {
    empty: '请选择要交入的文件。', overFile: '文件超过 25 MB。',
    unsupported: `只支持 PDF、${PHOTO_FORMATS}和 UTF-8 的 txt/Markdown。`,
    invalid: '交入材料无效。', fallbackName: '材料原件', requireVision: false,
  });
  const pdfPages = detected.mediaType === 'application/pdf' ? estimatePdfPageCount(input.bytes) : null;
  const pdfBatchPlan = pdfPages !== null && pdfPages > maxIntakePhotoPages ? planPdfPageBatches(pdfPages) : undefined;
  const meta = prepareCaptureMeta(input, privacy, requestId, deps, original.name.replace(/\.[^.]+$/, '').trim() || '材料原件', '交入材料无效。');
  return { ...meta, detected, original, ...(pdfBatchPlan ? { pdfBatchPlan } : {}) };
}
export function prepareIntakeMultiPageCapture<D extends DetectedDocument, B extends Uint8Array = Uint8Array>(
  input: IntakeMultiPageCaptureInput<B>, deps: CapturePrepareTools<D>,
) {
  const privacy = parseIntakePrivacy(input);
  const requestId = clientRequest(input.requestId);
  if (!Array.isArray(input.pages) || input.pages.length === 0) throw new RequestError(400, '请选择要交入的文件。');
  if (input.pages.length > maxIntakePhotoPages) throw new RequestError(400, `单次最多合并 ${maxIntakePhotoPages} 页试卷照片。`);
  const pages = preparePhotoPages<D, B>(input.pages, deps, {
    itemLabel: '页文件', overTotal: '多页合并文件总大小超过 60 MB。', unsupported: `多页合并拍卷仅支持${PHOTO_FORMATS}。`,
    invalid: '交入材料无效。', fallbackPrefix: '试卷', requireVision: input.pages.length > 1,
  }).map(item => ({ ...item, original: { ...item.original, page: item.page } as IntakePageOriginal }));
  const firstOriginal = pages[0]!.original;
  const baseName = firstOriginal.name.replace(/\.[^.]+$/, '').trim() || '多页试卷';
  const fallback = pages.length > 1 ? `${baseName}（共 ${pages.length} 页）` : baseName;
  const meta = prepareCaptureMeta(input, privacy, requestId, deps, fallback, '交入标题无效。');
  const { page: _firstPage, ...coverOriginal } = firstOriginal;
  return { ...meta, original: coverOriginal as IntakeOriginal, originals: pages.map(item => item.original), pages };
}
export function matchesMultiPageCaptureReplay(
  prior: IntakeMetadata, originals: readonly IntakePageOriginal[], title: string,
  requested: 'local' | 'mineru' | 'vision_llm', learnerNote?: string,
): boolean {
  const priorPages: readonly IntakePageOriginal[] = prior.originals?.length
    ? prior.originals : [{ ...prior.original, mediaType: prior.original.mediaType as IntakeOriginal['mediaType'], page: 1 }];
  if ((prior.learnerNote ?? undefined) !== learnerNote || prior.title !== title ||
      (prior.requestedExtraction ?? 'local') !== requested || priorPages.length !== originals.length) return false;
  return originals.every((page, index) => {
    const existing = priorPages[index]!;
    return existing.page === page.page && existing.sha256 === page.sha256 &&
      existing.name === page.name && existing.mediaType === page.mediaType && existing.size === page.size;
  });
}
export function matchesCaptureReplay(
  prior: IntakeMetadata, original: IntakeOriginal, title: string, mediaType: string,
  requested: 'local' | 'mineru' | 'vision_llm', learnerNote?: string,
): boolean {
  const single: IntakePageOriginal = { ...original, mediaType: mediaType as IntakeOriginal['mediaType'], page: 1 };
  return (prior.originals?.length ?? 1) === 1 && prior.original.mediaType === mediaType
    && matchesMultiPageCaptureReplay(prior, [single], title, requested, learnerNote);
}
export function prepareIntakeAppendPages<D extends DetectedDocument, B extends Uint8Array = Uint8Array>(
  input: IntakeAppendPagesInput<B>, intakeIdFor: (id: FactId) => FactId, deps: UploadTools<D>,
) {
  const requestId = clientRequest(input.requestId);
  const materialId = wrapRequestError(() => factId(input.materialId as string), '材料标识无效。');
  if (!Array.isArray(input.pages) || input.pages.length === 0 || input.pages.length >= maxIntakePhotoPages) {
    throw new RequestError(400, `单次续拍可追加 1 到 ${maxIntakePhotoPages - 1} 页照片。`);
  }
  const prepared = preparePhotoPages<D, B>(input.pages, deps, {
    itemLabel: '张续拍照片', overTotal: '续拍照片总大小超过 60 MB。', unsupported: `续拍加页仅支持${PHOTO_FORMATS}。`,
    invalid: '续拍照片无效。', fallbackPrefix: '续拍', requireVision: true,
  }).map(({ bytes, original }) => ({ bytes, original }));
  const data = wrapRequestError(() => appendIntakePagesInput(compact({
    materialId, intakeId: intakeIdFor(materialId), expectedRev: input.expectedRev,
    expectedMaterialRev: input.expectedMaterialRev, pages: prepared.map(item => item.original),
  })), '续拍加页请求无效。');
  return { materialId, requestId, data, pages: prepared };
}

function translateIntakeCommandError(
  error: unknown, isDenied: boolean,
  opts: { readonly conflict?: (error: unknown) => string | null; readonly revConflict?: string; readonly duplicateCommand?: string },
): unknown {
  const custom = opts.conflict?.(error);
  if (custom) return new RequestError(409, custom);
  const { kind } = classifyKernelError(error);
  if (opts.revConflict && kind === 'revision_conflict') return new RequestError(409, opts.revConflict);
  if (isDenied || kind === 'not_found' || kind === 'denied') return new RequestError(404, '找不到这份原件。');
  if (opts.duplicateCommand && kind === 'duplicate_command') return new RequestError(409, opts.duplicateCommand);
  return error;
}
const translateWith = (
  opts: { readonly conflict?: (error: unknown) => string | null; readonly revConflict?: string; readonly duplicateCommand?: string },
) => (error: unknown, isDenied = false): unknown => translateIntakeCommandError(error, isDenied, opts);
export const translateIntakeAppendPagesError = translateWith({
  conflict: err => (err instanceof IntakeAppendPagesConflict ? err.message : null),
  revConflict: '原文版本已经变更，请刷新后再续拍加页。', duplicateCommand: '同一个续拍标识已经用于不同照片。',
});
export const translateIntakeCorrectionError = translateWith({
  conflict: err => (err instanceof Error && ['原文版本已经变更。', '题卡已变化，请重新核对。'].includes(err.message)
    ? '这份文字已有新版本，请打开原文核对后再保存。' : null),
  revConflict: '这份文字已有新版本，请打开原文核对后再保存。', duplicateCommand: '同一个更正标识已经用于不同文字。',
});
export const translateIntakeVisionRetryError = translateWith({
  conflict: err => (err instanceof IntakeVisionRetryConflict ? err.message : null),
  revConflict: '原文版本已经变更，请刷新后再重试视觉识别。', duplicateCommand: '同一个重试标识已经用于不同请求。',
});
export const translateIntakeResearchError = translateWith({
  conflict: err => (err instanceof IntakeResearchConflict || err instanceof IntakeLearningConflict ? err.message : null),
});
export function translateIntakeReadError(error: unknown, isLifecycle = error instanceof LifecycleError, isDenied = false): Error {
  if (isLifecycle || error instanceof RequestError) return error as Error;
  if (isDenied || isFactUnavailable(error)) return new RequestError(404, '这份材料或它的交入记录不存在。');
  return new RequestError(500, '这份材料的交入记录无法读取。');
}

export function resolveCaptureExtraction(
  extraction: unknown, mediaType: string, mineruSupports: (mediaType: string) => boolean,
  options?: { readonly asyncPhotoDefault?: boolean },
): { readonly requested: 'local' | 'mineru' | 'vision_llm'; readonly cloud: boolean; readonly asyncVision: boolean } {
  const requested = extraction ?? 'local';
  if (requested !== 'local' && requested !== 'mineru' && requested !== 'vision_llm') throw new RequestError(400, '请选择有效的识别方式。');
  if (requested === 'vision_llm') {
    if (!visionOcrSupports(mediaType) && mediaType !== 'application/pdf') throw new RequestError(415, '强视觉识别支持照片和 PDF。');
    return { requested: 'vision_llm', cloud: false, asyncVision: true };
  }
  const cloud = requested === 'mineru';
  if (cloud && !mineruSupports(mediaType)) throw new RequestError(415, 'MinerU 支持 PDF、PNG 和 JPEG。');
  if (!cloud && extraction === undefined && options?.asyncPhotoDefault === true && visionOcrSupports(mediaType)) {
    return { requested: 'vision_llm', cloud: false, asyncVision: true };
  }
  return { requested, cloud, asyncVision: false };
}
export function resolvePaperReturnSelection(
  input: Parameters<typeof paperReturnSelection>[0] & { readonly extraction?: unknown }, materialId: FactId, detectedKind: string,
) {
  if (detectedKind === 'text') throw new RequestError(415, '纸卷拍回需要照片或 PDF。');
  if (input.extraction !== undefined) throw new RequestError(400, '纸卷拍回只保存原件，请移除识别选项。');
  try { return paperReturnSelection(input, materialId); }
  catch { throw new RequestError(400, '请选择已发行纸卷、页码和原件用途。'); }
}
export function projectIntakeFacts(
  materialId: FactId, materialValue: unknown, documentValue: unknown, documentRev: number, documentPurpose: readonly string[],
): IntakeMetadata {
  const material = materialFact.schema.parse(materialValue);
  const document = intakeDocument(documentValue);
  if (document.materialId.toString() !== materialId) throw new RequestError(404, '这份材料的交入记录不匹配。');
  const metadata = projectIntakeMetadata(document, material, documentRev, documentPurpose);
  return document.learnerNote === undefined ? metadata : { ...metadata, learnerNote: document.learnerNote };
}
const intakeEraseCommands = [
  captureIntakeCommand, correctIntakeCommand, completeCloudIntakeCommand, completeVisionIntakeCommand,
  retryVisionIntakeCommand, appendIntakePagesCommand, setIntakeResearchCommand, enableIntakeLearningCommand,
];
export function parseIntakeErasureRequest(id: string, input: Record<string, unknown>) {
  const root = factId(id);
  if (input.confirmation !== 'permanently-delete-original') throw new RequestError(403, '请明确确认永久删除原件和历次抽取。');
  const rev = input.expectedRev;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) throw new RequestError(400, '材料版本无效。');
  return { root, rev, requestKey: clientRequest(input.requestId) };
}
export function extractPaperReturnOriginal(source: { readonly type: string; readonly value: unknown }, id: FactId) {
  if (source.type !== captureSourceType) return null;
  const envelope = sourceEnvelope(source.value);
  return (envelope.kind === 'paper-return' || envelope.workbookAttachment) &&
    envelope.originals.length === 1 && envelope.originals[0]?.blobRef === id ? envelope.originals[0] : null;
}
export function planIntakeErasureTarget(
  root: FactId, rev: number,
  material: { readonly type: string; readonly rev: number; readonly value: unknown },
  document?: { readonly id: FactId; readonly type: string; readonly rev: number; readonly value: unknown },
) {
  if (material.type === captureSourceType) {
    if (!extractPaperReturnOriginal(material, root)) throw new RequestError(404, '找不到这份交入原件。');
    return material.rev !== rev ? { kind: 'conflict' as const, message: '原件已有新版本。请重新查看后确认。' }
      : { kind: 'ok' as const, ids: [root], commandTypes: [captureSourceCommand] };
  }
  const okDoc = document && material.type === materialType && document.type === intakeFactType;
  if (!okDoc || intakeDocument(document.value).materialId !== root) throw new RequestError(404, '找不到这份交入原件。');
  return document.rev !== rev ? { kind: 'conflict' as const, message: '材料已有新版本。请重新查看后确认。' }
    : { kind: 'ok' as const, ids: [root, document.id], commandTypes: intakeEraseCommands };
}
export function isExpectedCloudCompletion(
  work: { readonly slotType: string; readonly slotKey: string } | null | undefined, expectedSlotType: string,
  documentRef: { readonly id: string; readonly rev: number }, materialRef: { readonly id: string; readonly rev: number },
  changes: readonly { readonly kind: string; readonly ref: { readonly id: string; readonly rev: number } }[],
): boolean {
  return work?.slotType === expectedSlotType && work.slotKey === documentRef.id
    && [documentRef, materialRef].every(t => changes.some(c => c.kind === 'correct' && c.ref.id === t.id && c.ref.rev === t.rev + 1));
}
export function prepareIntakeCorrection(input: IntakeCorrectInput, intakeIdFor: (id: FactId) => FactId) {
  const materialId = factId(input.materialId as string);
  const { expectedRev, draftId, partId, text } = input;
  const data = wrapRequestError(
    () => correctIntakeInput({ materialId, intakeId: intakeIdFor(materialId), expectedRev, draftId, partId, text }), '更正无效。',
  );
  return { materialId, requestId: clientRequest(input.requestId), data };
}
export function prepareIntakeVisionRetry(input: IntakeRetryVisionInput, intakeIdFor: (id: FactId) => FactId) {
  const requestId = clientRequest(input.requestId);
  return wrapRequestError(() => {
    const materialId = factId(input.materialId as string);
    const { expectedRev, expectedMaterialRev, pages } = input;
    const payload = compact({ materialId, intakeId: intakeIdFor(materialId), expectedRev, expectedMaterialRev, pages });
    return { materialId, requestId, data: retryVisionIntakeInput(payload) };
  }, '视觉重识别请求无效。');
}
export function prepareIntakeResearchPermission(materialId: string, input: unknown, intakeIdFor: (id: FactId) => FactId) {
  const id = factId(materialId);
  try { return { id, data: intakeResearchPermission({ ...(input as object), materialId, intakeId: intakeIdFor(id) }) }; }
  catch { throw new RequestError(400, '原件版本或后台用途无效。'); }
}
type IntakeRoute =
  | { readonly kind: 'lifecycle' | 'options' | 'intake' }
  | { readonly kind: 'erasure' | (typeof materialActions)[keyof typeof materialActions]['kind']; readonly id: string }
  | { readonly kind: 'original-page'; readonly id: string; readonly page: number }
  | { readonly kind: 'method-not-allowed'; readonly error: string };
const materialPathPattern = /^\/api\/materials\/([0-9A-HJKMNP-TV-Z]{26})(?:\/([a-z-]+))?$/;
const materialPageOriginalPattern = /^\/api\/materials\/([0-9A-HJKMNP-TV-Z]{26})\/pages\/([1-9]\d*)\/original$/;
const materialActions = {
  '': { method: 'GET', kind: 'material-read', denied: '这个材料入口只接受读取。' },
  import: { method: 'GET', kind: 'material-read', denied: '这份材料的元数据只接受读取。' },
  original: { method: 'GET', kind: 'original', denied: '原件只接受下载。' },
  pages: { method: 'POST', kind: 'append-pages', denied: '续拍加页只接受提交。' },
  correction: { method: 'POST', kind: 'correction', denied: '更正只接受提交。' },
  'research-permission': { method: 'PUT', kind: 'research-permission', denied: '这个入口只接受用途设置。' },
  'enable-learning': { method: 'POST', kind: 'enable-learning', denied: '学习用途只接受提交。' },
  'retry-vision': { method: 'POST', kind: 'retry-vision', denied: '视觉重识别只接受提交。' },
} as const;
export function parseIntakeRoute(pathname: string, method: string | undefined): IntakeRoute | null {
  if (pathname === '/api/lifecycle' && method === 'GET') return { kind: 'lifecycle' };
  if (pathname === '/api/intake/options' && method === 'GET') return { kind: 'options' };
  if (pathname === '/api/intake') {
    return method === 'POST' ? { kind: 'intake' } : { kind: 'method-not-allowed', error: '这个入口只接受交入请求。' };
  }
  const pageMatch = materialPageOriginalPattern.exec(pathname);
  if (pageMatch?.[1] && pageMatch[2]) {
    const page = Number(pageMatch[2]);
    if (!Number.isSafeInteger(page) || page < 1 || page > maxIntakePhotoPages) return null;
    return method === 'GET' ? { kind: 'original-page', id: pageMatch[1], page }
      : { kind: 'method-not-allowed', error: '分页原件只接受下载。' };
  }
  const match = materialPathPattern.exec(pathname);
  if (!match?.[1]) return null;
  const [, id, action = ''] = match;
  if (action === 'erasure') return method === 'POST' ? { kind: 'erasure', id } : null;
  const entry = materialActions[action as keyof typeof materialActions];
  return entry ? (method === entry.method ? { kind: entry.kind, id } : { kind: 'method-not-allowed', error: entry.denied }) : null;
}
export function formatIntakeErrorResponse(
  error: unknown, fallback: string, options?: ErrorOpts & { readonly lifecycle?: LifecycleView | null },
): { readonly status: number; readonly body: { readonly error: string; readonly code?: string } } {
  if (options?.syntaxMessage && error instanceof SyntaxError) return { status: 400, body: { error: options.syntaxMessage } };
  if (error instanceof RequestError) return { status: error.status, body: { error: error.message } };
  if (options?.lifecycle) {
    const lc = options.lifecycle;
    return { status: lc.status, body: compact({ error: lc.message, code: lc.code || undefined }) };
  }
  if (options?.notFoundAs404) {
    if (error instanceof SyntaxError) return { status: 400, body: { error: error.message } };
    if (isFactNotFound(error) || (error instanceof Error && error.name === 'FactNotFoundError')) {
      return { status: 404, body: { error: error.message } };
    }
  }
  return { status: 500, body: { error: fallback } };
}
type IntakeHttpResult<B extends Uint8Array> =
  | { readonly kind: 'json'; readonly status: number; readonly headers?: Record<string, string>; readonly body: unknown }
  | { readonly kind: 'bytes'; readonly status: number; readonly headers: Record<string, string>; readonly bytes: B };
type PageOriginal<B extends Uint8Array> = { readonly original: Pick<IntakeOriginal, 'name' | 'mediaType'>; readonly bytes: B };
type IntakeHttpAdapter<B extends Uint8Array> = {
  readonly headers: HttpHeaders; readonly hasPapers: boolean; readonly signal?: AbortSignal | undefined; readonly visionRecipient?: string;
  readonly readBody: (limit: number) => Promise<B>; readonly fromArrayBuffer: (buffer: ArrayBuffer) => B;
  readonly decodeUtf8Bytes: (bytes: B) => string; readonly parseWatermark: (input: { deletionWatermark?: unknown }) => string;
  readonly readLifecycleError: (error: unknown, includeCode: boolean) => LifecycleView | null;
  readonly mineruEnabled: () => boolean; readonly visionOcrEnabled?: () => boolean;
  readonly lifecycleState: () => Promise<{ readonly watermark: string }>;
  readonly erase: (id: string, input: Record<string, unknown>) => Promise<unknown>;
  readonly metadata: (id: string) => Promise<unknown>;
  readonly original: (id: string) => Promise<{ readonly metadata: Pick<IntakeMetadata, 'original'>; readonly bytes: B }>;
  readonly originalPage?: (id: string, page: number) => Promise<PageOriginal<B>>;
  readonly capture: (input: BytesCapture<B>) => Promise<unknown>; readonly captureMultipart?: IntakeHttpAdapter<B>['capture'];
  readonly capturePages?: (input: IntakeMultiPageCaptureInput<B>) => Promise<unknown>;
  readonly appendPages?: (input: IntakeAppendPagesInput<B>) => Promise<unknown>;
  readonly paperReturn: (input: BytesCapture<B> & {
    readonly issuanceId: unknown; readonly page: unknown; readonly purpose: unknown; readonly retryId?: unknown;
  }) => Promise<unknown>;
  readonly correct: (input: IntakeCorrectInput) => Promise<unknown>; readonly setResearch: (id: string, input: unknown) => Promise<unknown>;
  readonly enableLearning?: (id: string, input: unknown) => Promise<unknown>;
  readonly retryVision?: (input: IntakeRetryVisionInput) => Promise<unknown>;
};
export async function dispatchIntakeHttp<B extends Uint8Array>(
  pathname: string, method: string | undefined, adapter: IntakeHttpAdapter<B>,
): Promise<IntakeHttpResult<B> | null> {
  const route = parseIntakeRoute(pathname, method);
  if (!route) return null;
  const json = (status: number, body: unknown, headers?: Record<string, string>): IntakeHttpResult<B> =>
    ({ kind: 'json', status, body, ...compact({ headers }) });
  const fail = (error: unknown, fallback: string, options?: ErrorOpts) => {
    const lifecycle = adapter.readLifecycleError(error, Boolean(options?.includeCode));
    const formatted = formatIntakeErrorResponse(error, fallback, { ...options, lifecycle });
    return json(formatted.status, formatted.body);
  };
  const runJson = async (fallback: string, action: () => Promise<unknown>, status = 200, options?: ErrorOpts) => {
    try { return json(status, await action()); } catch (error) { return fail(error, fallback, options); }
  };
  const rawContentType = typeof adapter.headers['content-type'] === 'string' ? adapter.headers['content-type'] : '';
  const mediaType = rawContentType.split(';')[0]?.toLowerCase() ?? '';
  const readMultipart = async (limit: number, invalidMessage: string) => {
    const bytes = await adapter.readBody(limit);
    try { return await new Response(new Uint8Array(bytes), { headers: { 'Content-Type': rawContentType } }).formData(); }
    catch { throw new RequestError(400, invalidMessage); }
  };
  const readPages = (files: readonly File[]) => Promise.all(files.map(async file => ({
    filename: file.name, declaredType: file.type, bytes: adapter.fromArrayBuffer(await file.arrayBuffer()),
  })));
  const readJson = async (limit: number, requireObject?: string): Promise<Record<string, unknown>> => {
    const value: unknown = JSON.parse(adapter.decodeUtf8Bytes(await adapter.readBody(limit)));
    if (requireObject && !isRecord(value)) throw new RequestError(400, requireObject);
    return value as Record<string, unknown>;
  };
  switch (route.kind) {
    case 'method-not-allowed': return json(405, { error: route.error });
    case 'lifecycle': return adapter.lifecycleState().then(s => json(200, s, { 'X-Deletion-Watermark': s.watermark }));
    case 'options': {
      const vision = adapter.visionOcrEnabled?.();
      return json(200, vision === undefined ? { mineru: adapter.mineruEnabled() }
        : compact({ mineru: adapter.mineruEnabled(), visionOcr: vision, visionRecipient: adapter.visionRecipient || undefined }));
    }
    case 'intake': {
      try {
        const { signal } = adapter;
        let result: unknown;
        let watermark: string;
        if (mediaType === 'multipart/form-data') {
          const allowMulti = Boolean(adapter.capturePages);
          const form = await readMultipart((allowMulti ? intakeMultiPageBodyLimit : intakeFileLimit) + 512 * 1024, '文件表单无法读取。');
          const parsed = parseMultipartIntakeForm(form, adapter.hasPapers, adapter.parseWatermark, { allowMultiple: allowMulti });
          watermark = parsed.watermark;
          if (parsed.kind === 'capture-pages') {
            result = await adapter.capturePages!({ ...parsed.fields, signal, pages: await readPages(parsed.files) });
          } else {
            const upload = { ...parsed.fields, bytes: adapter.fromArrayBuffer(await parsed.file.arrayBuffer()) };
            result = parsed.kind === 'paper-return'
              ? await adapter.paperReturn({ ...upload, ...parsed.paperFields })
              : await (adapter.captureMultipart ?? adapter.capture)({ ...upload, signal });
          }
        } else {
          const reqId = requireHeaderRequestId(adapter.headers);
          const parsed = buildHeaderIntakeInput(adapter.headers, reqId, mediaType, adapter.parseWatermark);
          watermark = parsed.watermark;
          result = await adapter.capture({ ...parsed.fields, signal, bytes: await adapter.readBody(intakeFileLimit) });
        }
        const pending = isRecord(result) && result.requestedExtraction === 'vision_llm'
          && isRecord(result.extraction) && result.extraction.status === 'pending';
        return json(pending ? 202 : 201, result, { 'X-Deletion-Watermark': watermark, 'Cache-Control': 'private, no-store' });
      } catch (error) { return fail(error, '交入未能完成。', { includeCode: true }); }
    }
    case 'material-read': return runJson('这份材料的交入记录无法读取。', () => adapter.metadata(route.id));
    case 'erasure':
      return rawContentType.split(';')[0] !== 'application/json' ? json(415, { error: '需要 JSON 请求。' })
        : runJson('删除未能完成。', async () => adapter.erase(route.id, await readJson(4096, '删除请求格式无效。')), 200, { notFoundAs404: true });
    case 'original':
    case 'original-page': {
      const isPage = route.kind === 'original-page';
      if (isPage && !adapter.originalPage && route.page !== 1) return json(404, { error: '找不到该页原件。' });
      try {
        const { original, bytes } = isPage && adapter.originalPage
          ? await adapter.originalPage(route.id, route.page)
          : await adapter.original(route.id).then(res => ({ original: res.metadata.original, bytes: res.bytes }));
        return { kind: 'bytes', status: 200, headers: originalDownloadHeaders(original, bytes.length), bytes };
      } catch (error) { return fail(error, isPage && adapter.originalPage ? '分页原件未能读取。' : '原件未能读取。'); }
    }
    case 'append-pages':
      if (!adapter.appendPages) return json(404, { error: '找不到这份原件。' });
      if (mediaType !== 'multipart/form-data') return json(415, { error: '续拍加页需要 multipart/form-data 表单。' });
      return runJson('续拍加页未能完成。', async () => {
        const p = parseMultipartAppendPagesForm(await readMultipart(intakeMultiPageBodyLimit + 512 * 1024, '续拍表单无法读取。'));
        return adapter.appendPages!({
          materialId: route.id, requestId: p.requestId, expectedRev: p.expectedRev,
          pages: await readPages(p.files), ...compact({ expectedMaterialRev: p.expectedMaterialRev }),
        });
      }, 202);
    case 'correction': return runJson('更正未能保存。', async () => {
      const { requestId, expectedRev, draftId, partId, text } = await readJson(intakeTextLimit * 4 + 4096);
      return adapter.correct({ materialId: route.id, requestId, expectedRev, draftId, partId, text });
    }, 200, { syntaxMessage: '更正请求格式无效。' });
    case 'enable-learning':
      if (!adapter.enableLearning) return json(404, { error: '找不到这份原件。' });
      return runJson('原件用途未能更新。', async () => adapter.enableLearning!(route.id, await readJson(4096)), 200, { syntaxMessage: '用途请求格式无效。' });
    case 'retry-vision':
      if (!adapter.retryVision) return json(404, { error: '找不到这份原件。' });
      return runJson('视觉重识别未能排队。', async () => {
        const { requestId, expectedRev, expectedMaterialRev, pages } = await readJson(4096, '视觉重识别请求格式无效。');
        return adapter.retryVision!({ materialId: route.id, requestId, expectedRev, ...compact({ expectedMaterialRev, pages }) });
      }, 202, { syntaxMessage: '视觉重识别请求格式无效。' });
    case 'research-permission':
      return runJson('原件用途未能更新。', async () => adapter.setResearch(route.id, await readJson(4096)), 200, { syntaxMessage: '用途请求格式无效。' });
  }
}
