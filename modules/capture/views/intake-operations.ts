import { factId, stableId, type FactId } from '@mangekyo/kernel';
import materialFact from '@mangekyo/module-content/facts/material';
import {
  appendIntakePagesCommand, appendIntakePagesInput, captureIntakeCommand, completeCloudIntakeCommand,
  completeVisionIntakeCommand, correctIntakeCommand, correctIntakeInput, enableIntakeLearningCommand,
  intakeDocument, intakeFactType, intakeFileLimit, intakeFilename, intakeMultiPageBodyLimit, intakeOriginal,
  intakePreset, intakePurposes, intakeResearchPermission, intakeRetention, intakeTextLimit, intakeTitle,
  isSealedIntake, learnerNoteText, materialType, maxIntakePhotoPages, retainedWithoutExtraction, retryVisionIntakeCommand,
  retryVisionIntakeInput, setIntakeResearchCommand, type IntakeExtraction, type IntakeOriginal, type IntakePageOriginal,
} from './intake-document.ts';
import { adaptPublicLinkSource } from './extraction-pipeline.ts';
import { cardsFromDocument } from './intake-question-cards.ts';
import { projectIntakeMetadata, type IntakeMetadata } from './intake-view.ts';
import { visionOcrSupports } from './vision-paper-ocr.ts';
import { paperReturnSelection } from './paper.ts';
import { compact } from './parse.ts';
import { captureSourceCommand, captureSourceType, confirmSourceCommand, sourceEnvelope } from './source.ts';

type IntakeFailure = 'invalid' | 'confirmation-required' | 'missing' | 'too-large' | 'unsupported';
export class IntakeInputError extends Error {
  readonly reason: IntakeFailure;
  constructor(reason: IntakeFailure, message: string, readonly field?: string) {
    super(message);
    this.reason = reason;
  }
}

export function intakeRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(value)) throw new IntakeInputError('invalid', '这次操作无效，请重试。');
  return value;
}

type IntakePrivacyInput = { readonly purposePreset?: unknown; readonly expiresAt?: unknown };
type PageFileInput<B extends Uint8Array = Uint8Array> = { readonly filename?: unknown; readonly declaredType?: unknown; readonly bytes: B };
type CaptureCommon = IntakePrivacyInput & {
  readonly examReturn?: true;
  readonly examReturnedAt?: string | undefined;
  readonly requestId: unknown; readonly title?: unknown; readonly learnerNote?: unknown;
  readonly extraction?: unknown;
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
export type IntakeRetryVisionInput = MaterialRevReq & {
  readonly expectedMaterialRev?: unknown; readonly pages?: unknown; readonly visionConsent?: unknown;
};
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
type PdfBatchOptions = { readonly batchSize?: number; readonly maxPages?: number };
export type IdentifyIntakeDocument<D extends DetectedDocument = DetectedDocument> = (
  bytes: Uint8Array, extension: string, declaredType: unknown,
) => D | null;
export type HashIntakeBytes = (bytes: Uint8Array) => string;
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
  if (!Number.isSafeInteger(totalPages) || totalPages < 1) throw new IntakeInputError('invalid', 'PDF 页数无效。');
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
function validateIntakeValue<T>(fn: () => T, fallback: string, field?: string): T {
  try { return fn(); } catch (error) { throw new IntakeInputError('invalid', error instanceof Error ? error.message : fallback, field); }
}
export function parseIntakePrivacy(input: IntakePrivacyInput, now = Date.now()) {
  const preset = validateIntakeValue(() => intakePreset(input.purposePreset), '交入用途无效。', 'purposePreset');
  return validateIntakeValue(() => intakeRetention(preset, input.expiresAt, now), '交入到期时间无效。', 'expiresAt');
}
const extensionOf = (name: string): string => /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1]?.toLowerCase() ?? '';
type FileUploadOpts = {
  readonly empty: string; readonly overFile: string; readonly unsupported: string;
  readonly invalid: string; readonly fallbackName: string; readonly requireVision: boolean;
};
function prepareUploadedFile<D extends DetectedDocument, B extends Uint8Array>(
  entry: PageFileInput<B>, identify: IdentifyIntakeDocument<D>, sha256: HashIntakeBytes, opts: FileUploadOpts,
) {
  if (!(entry.bytes instanceof Uint8Array) || entry.bytes.length === 0) throw new IntakeInputError('invalid', opts.empty);
  if (entry.bytes.length > intakeFileLimit) throw new IntakeInputError('too-large', opts.overFile);
  const filename = validateIntakeValue(() => intakeFilename(entry.filename), '原件名称无效。');
  const identified = identify(entry.bytes, extensionOf(filename.trimEnd()), entry.declaredType);
  const magic = detectMagicDocument(entry.bytes) as D | null;
  const detected = identified && !(magic && identified.kind === 'text') ? identified : (magic ?? identified);
  if (!detected || (opts.requireVision && !visionOcrSupports(detected.mediaType)))
    throw new IntakeInputError('unsupported', opts.unsupported);
  const meta = { name: filename || opts.fallbackName, mediaType: detected.mediaType, size: entry.bytes.length };
  const original = validateIntakeValue(() => intakeOriginal({ ...meta, sha256: sha256(entry.bytes) }), opts.invalid);
  return { bytes: entry.bytes, detected, original };
}
function preparePhotoPages<D extends DetectedDocument, B extends Uint8Array>(
  entries: readonly PageFileInput<B>[], identify: IdentifyIntakeDocument<D>, sha256: HashIntakeBytes,
  opts: Pick<FileUploadOpts, 'unsupported' | 'invalid' | 'requireVision'> & {
    readonly itemLabel: string; readonly overTotal: string; readonly fallbackPrefix: string;
  },
) {
  let totalBytes = 0;
  return entries.map((entry, index) => {
    const page = index + 1;
    const item = prepareUploadedFile(entry, identify, sha256, {
      ...opts, empty: `第 ${page} ${opts.itemLabel}为空。`, overFile: `第 ${page} ${opts.itemLabel}超过 25 MB。`,
      fallbackName: `${opts.fallbackPrefix}第${page}页`,
    });
    if ((totalBytes += entry.bytes.length) > intakeMultiPageBodyLimit) throw new IntakeInputError('too-large', opts.overTotal);
    return { page, ...item };
  });
}
function prepareCaptureMeta(
  input: CaptureCommon, privacy: ReturnType<typeof parseIntakePrivacy>, requestId: string,
  fallbackTitle: string, invalidTitle: string,
) {
  const title = intakeTitle(input.title, fallbackTitle);
  if (input.examReturn && (privacy.purposePreset !== 'save_only' || !isSealedIntake(title))) {
    throw new IntakeInputError('invalid', '请先将返卷放入封存盒，仅自己保存。');
  }
  const learnerNote = input.learnerNote === undefined ? undefined
    : validateIntakeValue(() => learnerNoteText(input.learnerNote), '学习者备注无效。');
  validateIntakeValue(() => materialFact.schema.parse({ title, text: '原件' }), invalidTitle);
  const materialId = factId(stableId('intake-material', requestId));
  const { examReturn, examReturnedAt } = input;
  return { ...compact({ requestId, materialId, title, learnerNote, examReturn, examReturnedAt }), ...privacy };
}
export function prepareIntakeLink(input: IntakeCaptureInput, recordedAt: string) {
  const { purposePreset } = parseIntakePrivacy(input);
  if (purposePreset === 'ephemeral_24h') throw new IntakeInputError('invalid', '阅后即焚不读取网页，请粘贴需要的正文。');
  const requestId = intakeRequestId(input.requestId);
  const id = factId(stableId('intake-material', requestId));
  const url = new TextDecoder().decode(input.bytes).trim();
  const parsed = url.length <= 4000 && /^https?:\/\/\S+$/i.test(url) ? URL.parse(url) : null;
  if (!parsed || parsed.username || parsed.password || /[\u0000-\u001f\u007f\uFFFD]/.test(url)) {
    throw new IntakeInputError('invalid', '请粘贴一个有效的公开链接。');
  }
  const title = intakeTitle(input.title, parsed.hostname);
  if (isSealedIntake(title) && purposePreset !== 'save_only') {
    throw new IntakeInputError('invalid', '考后封存件请先选择仅保存，再从原件详情核对用途。');
  }
  const envelope = adaptPublicLinkSource({ title, url, recordedAt });
  const purpose = purposePreset === 'learning' ? ['storage', 'teaching'] : [...intakePurposes(purposePreset)];
  return { requestId, purposePreset, url, title, command: { id, purpose, envelope } };
}

export function prepareIntakeCapture<D extends DetectedDocument>(
  input: IntakeCaptureInput, identify: IdentifyIntakeDocument<D>, sha256: HashIntakeBytes,
) {
  const privacy = parseIntakePrivacy(input);
  const requestId = intakeRequestId(input.requestId);
  const { detected, original } = prepareUploadedFile(input, identify, sha256, {
    empty: '请选择要交入的文件。', overFile: '文件超过 25 MB。',
    unsupported: `只支持 PDF、${PHOTO_FORMATS}和 UTF-8 的 txt/Markdown。`,
    invalid: '交入材料无效。', fallbackName: '材料原件', requireVision: false,
  });
  const pdfPages = detected.mediaType === 'application/pdf' ? estimatePdfPageCount(input.bytes) : null;
  const pdfBatchPlan = pdfPages !== null && pdfPages > maxIntakePhotoPages ? planPdfPageBatches(pdfPages) : undefined;
  const meta = prepareCaptureMeta(input, privacy, requestId, original.name.replace(/\.[^.]+$/, '').trim() || '材料原件', '交入材料无效。');
  return { ...meta, detected, original, ...(pdfBatchPlan ? { pdfBatchPlan } : {}) };
}
export function prepareIntakeMultiPageCapture<D extends DetectedDocument, B extends Uint8Array = Uint8Array>(
  input: IntakeMultiPageCaptureInput<B>, identify: IdentifyIntakeDocument<D>, sha256: HashIntakeBytes,
) {
  const privacy = parseIntakePrivacy(input);
  const requestId = intakeRequestId(input.requestId);
  if (!Array.isArray(input.pages) || input.pages.length === 0) throw new IntakeInputError('invalid', '请选择要交入的文件。');
  if (input.pages.length > maxIntakePhotoPages) throw new IntakeInputError('invalid', `单次最多合并 ${maxIntakePhotoPages} 页试卷照片。`);
  const pages = preparePhotoPages<D, B>(input.pages, identify, sha256, {
    itemLabel: '页文件', overTotal: '多页合并文件总大小超过 60 MB。', unsupported: `多页合并拍卷仅支持${PHOTO_FORMATS}。`,
    invalid: '交入材料无效。', fallbackPrefix: '试卷', requireVision: input.pages.length > 1,
  }).map(item => ({ ...item, original: { ...item.original, page: item.page } as IntakePageOriginal }));
  const firstOriginal = pages[0]!.original;
  const baseName = firstOriginal.name.replace(/\.[^.]+$/, '').trim() || '多页试卷';
  const fallback = pages.length > 1 ? `${baseName}（共 ${pages.length} 页）` : baseName;
  const meta = prepareCaptureMeta(input, privacy, requestId, fallback, '交入标题无效。');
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
  input: IntakeAppendPagesInput<B>,
  identify: IdentifyIntakeDocument<D>,
  sha256: HashIntakeBytes,
  intakeIdFor: (id: FactId) => FactId = id => factId(stableId('intake-document', id)),
) {
  const requestId = intakeRequestId(input.requestId);
  const materialId = validateIntakeValue(() => factId(input.materialId as string), '材料标识无效。');
  if (!Array.isArray(input.pages) || input.pages.length === 0 || input.pages.length >= maxIntakePhotoPages) {
    throw new IntakeInputError('invalid', `单次续拍可追加 1 到 ${maxIntakePhotoPages - 1} 页照片。`);
  }
  const prepared = preparePhotoPages<D, B>(input.pages, identify, sha256, {
    itemLabel: '张续拍照片', overTotal: '续拍照片总大小超过 60 MB。', unsupported: `续拍加页仅支持${PHOTO_FORMATS}。`,
    invalid: '续拍照片无效。', fallbackPrefix: '续拍', requireVision: true,
  }).map(({ bytes, original }) => ({ bytes, original }));
  const data = validateIntakeValue(() => appendIntakePagesInput(compact({
    materialId, intakeId: intakeIdFor(materialId), expectedRev: input.expectedRev,
    expectedMaterialRev: input.expectedMaterialRev, pages: prepared.map(item => item.original),
  })), '续拍加页请求无效。');
  return { materialId, requestId, data, pages: prepared };
}

export function resolveCaptureExtraction(
  extraction: unknown, mediaType: string, mineruSupports: (mediaType: string) => boolean,
  options?: { readonly asyncPhotoDefault?: boolean },
): { readonly requested: 'local' | 'mineru' | 'vision_llm'; readonly cloud: boolean; readonly asyncVision: boolean } {
  const autoVision = extraction === undefined && options?.asyncPhotoDefault === true && visionOcrSupports(mediaType);
  const requested = autoVision ? 'vision_llm' : extraction ?? 'local';
  if (requested !== 'local' && requested !== 'mineru' && requested !== 'vision_llm') throw new IntakeInputError('invalid', '请选择有效的识别方式。');
  if (requested === 'vision_llm' && !visionOcrSupports(mediaType) && mediaType !== 'application/pdf')
    throw new IntakeInputError('unsupported', '强视觉识别支持照片和 PDF。');
  if (requested === 'mineru' && !mineruSupports(mediaType)) throw new IntakeInputError('unsupported', 'MinerU 支持 PDF、PNG 和 JPEG。');
  return { requested, cloud: requested === 'mineru', asyncVision: requested === 'vision_llm' };
}
export function resolvePaperReturnSelection(
  input: Parameters<typeof paperReturnSelection>[0] & { readonly extraction?: unknown }, materialId: FactId, detectedKind: string,
) {
  if (detectedKind === 'text') throw new IntakeInputError('unsupported', '纸卷拍回需要照片或 PDF。');
  if (input.extraction !== undefined) throw new IntakeInputError('invalid', '纸卷拍回只保存原件，请移除识别选项。');
  try { return paperReturnSelection(input, materialId); }
  catch { throw new IntakeInputError('invalid', '请选择已发行纸卷、页码和原件用途。'); }
}
export function projectIntakeFacts(
  materialId: FactId, materialValue: unknown, documentValue: unknown, documentRev: number, documentPurpose: readonly string[],
) {
  const material = materialFact.schema.parse(materialValue);
  const document = intakeDocument(documentValue);
  if (document.materialId.toString() !== materialId) throw new IntakeInputError('missing', '这份材料的交入记录不匹配。');
  return { ...projectIntakeMetadata(document, material, documentRev, documentPurpose), questionCards: cardsFromDocument(document) };
}
const intakeEraseCommands = [
  captureIntakeCommand, correctIntakeCommand, completeCloudIntakeCommand, completeVisionIntakeCommand,
  retryVisionIntakeCommand, appendIntakePagesCommand, setIntakeResearchCommand, enableIntakeLearningCommand,
];
export function parseIntakeErasureRequest(id: string, input: Record<string, unknown>) {
  const root = factId(id);
  if (input.confirmation !== 'permanently-delete-original') throw new IntakeInputError('confirmation-required', '请明确确认永久删除原件和历次抽取。');
  const rev = input.expectedRev;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) throw new IntakeInputError('invalid', '材料版本无效。');
  return { root, rev, requestKey: intakeRequestId(input.requestId) };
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
    const { kind } = sourceEnvelope(material.value);
    if (kind !== 'voice' && kind !== 'url' && !extractPaperReturnOriginal(material, root)) {
      throw new IntakeInputError('missing', '找不到这份交入原件。');
    }
    const commandTypes = kind === 'voice' ? [confirmSourceCommand] : [captureSourceCommand];
    if (kind === 'url') commandTypes.push(enableIntakeLearningCommand);
    return material.rev !== rev ? { kind: 'conflict' as const, message: '原件已有新版本。请重新查看后确认。' }
      : { kind: 'ok' as const, ids: [root], commandTypes };
  }
  const okDoc = document && material.type === materialType && document.type === intakeFactType;
  if (!okDoc || intakeDocument(document.value).materialId !== root) throw new IntakeInputError('missing', '找不到这份交入原件。');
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
  const requestId = intakeRequestId(input.requestId);
  return validateIntakeValue(() => {
    const materialId = factId(input.materialId as string);
    const { expectedRev, draftId, partId, text } = input;
    return {
      materialId, requestId, data: correctIntakeInput({ materialId, intakeId: intakeIdFor(materialId), expectedRev, draftId, partId, text })
    };
  }, '更正无效。');
}
export function prepareIntakeVisionRetry(input: IntakeRetryVisionInput, intakeIdFor: (id: FactId) => FactId) {
  const requestId = intakeRequestId(input.requestId);
  return validateIntakeValue(() => {
    const materialId = factId(input.materialId as string);
    const { expectedRev, expectedMaterialRev, pages, visionConsent } = input;
    const payload = compact({ materialId, intakeId: intakeIdFor(materialId), expectedRev, expectedMaterialRev, pages, visionConsent });
    return { materialId, requestId, data: retryVisionIntakeInput(payload) };
  }, '视觉重识别请求无效。');
}
export function prepareIntakeResearchPermission(materialId: string, input: unknown, intakeIdFor: (id: FactId) => FactId) {
  const id = factId(materialId);
  try { return { id, data: intakeResearchPermission({ ...(input as object), materialId, intakeId: intakeIdFor(id) }) }; }
  catch { throw new IntakeInputError('invalid', '原件版本或后台用途无效。'); }
}
export function mergeLocalPageExtractions(results: readonly IntakeExtraction[], pageCount: number): IntakeExtraction {
  const readable = results.filter(r => r.text.trim());
  const first = readable[0];
  if (!first) {
    const failure = results.find(r => r.error);
    return {
      ...retainedWithoutExtraction, method: failure?.method ?? results[0]!.method,
      pages: pageCount, error: failure?.error ?? '多页原件已保存，本地识别未得到可读文字。',
    };
  }
  const merged = readable.map(r => r.text.trim()).join('\n\n');
  const text = merged.slice(0, intakeTextLimit).toWellFormed();
  const truncated = merged.length > intakeTextLimit || readable.some(r => r.truncated);
  const warnings = [
    ...(results.length > readable.length ? ['部分页面未识别到文字，原件已保存。'] : []),
    ...(merged.length > intakeTextLimit ? ['合并正文超过保存上限，已保留前 200 万字。'] : []),
    ...readable.flatMap(r => r.warnings),
  ].slice(0, 8);
  return {
    status: truncated || warnings.length > 0 || results.some(r => r.status !== 'ok') ? 'partial' : 'ok',
    method: first.method, text, error: null, warnings, pages: pageCount, truncated, characterCount: text.length,
  };
}
export const isBlindDropMedia = (mediaType: string | undefined) =>
  mediaType === 'application/pdf' || mediaType === 'image/png' || mediaType === 'image/jpeg';
export const isBlindDropUpload = (upload: {
  readonly purposePreset?: unknown; readonly extraction?: unknown; readonly declaredType?: unknown; readonly filename?: unknown;
}): boolean =>
  upload.purposePreset === 'learning' && upload.extraction === 'vision_llm' && (
    isBlindDropMedia(typeof upload.declaredType === 'string' ? upload.declaredType : undefined) ||
    (typeof upload.filename === 'string' && /\.(?:pdf|png|jpe?g)$/i.test(upload.filename))
  );
