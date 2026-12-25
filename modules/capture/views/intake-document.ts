import { factId, type FactId } from '@mangekyo/kernel';
import materialFact from '@mangekyo/module-content/facts/material';
import { assertUnique, captureChoice, captureInt, captureObject as object, captureRev, compact, opt, sanitizeText, sha256 } from './parse.ts';
import { sourceEnvelope, type SourceEnvelope } from './source.ts';
import type { PaperProcessPage } from './paper-process.ts';
import { paperRunReview } from './paper-process-review.ts';
import {
  buildDrafts, emptyPageExtraction, extractionMethods, extractionStages, extractionStatuses, failedPageExtraction, intakeExtraction,
  intakeLimits, pageExtractionStatuses, photoPages, text,
} from '../facts/intake/extraction.ts';
import {
  boardAnnotations, localBoardArtifact, renderStructuredPaperMarkdown, structuredPaperToDrafts, visionOcrSupports, type PaperArtifact,
  type StructuredPaperDraftQuestion, type StructuredPaperDrafts, type StructuredPaperOcr,
} from './vision-paper-ocr.ts';

export { completeVisionIntakeCommand } from './vision-paper-ocr.ts';
export {
  executionSlipTypes, neutralPaperChoices, paperLossKinds, paperStepId,
  type EvidenceCropRef, type ExecutionSlipType, type PaperChoice, type PaperLossKind, type PaperProcessPage, type PaperProcessStep,
} from './paper-process.ts';
export type { paperRunReview } from './paper-process-review.ts';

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
export const intakeTextLimit = intakeLimits.text;
export const intakeFileLimit = 25 * 1024 * 1024;
export const maxIntakePhotoPages = intakeLimits.photos;
export const intakeMultiPageBodyLimit = 60 * 1024 * 1024;

export class IntakeLearningConflict extends Error {
  constructor(message: string, readonly code = 'intake_learning_conflict') {
    super(message);
    this.name = 'IntakeLearningConflict';
  }
}
export class IntakeResearchConflict extends Error {}
export class IntakeVisionRetryConflict extends Error {}
export class IntakeAppendPagesConflict extends Error {}
export class IntakeCorrectionConflict extends Error {
  constructor(message: string, readonly code = 'intake_correction_conflict') {
    super(message);
    this.name = 'IntakeCorrectionConflict';
  }
}

const intakeMediaTypes = [
  'application/pdf', 'image/avif', 'image/heic', 'image/heif', 'image/jpeg',
  'image/png', 'image/tiff', 'image/webp', 'text/markdown', 'text/plain',
] as const;
type IntakeMediaType = (typeof intakeMediaTypes)[number];

const emptyExtraction = { text: '', error: null, warnings: [], pages: null, truncated: false, characterCount: 0 } as const;

type IntakeExtractionStatus = (typeof extractionStatuses)[number];
type IntakeExtractionMethod = (typeof extractionMethods)[number];
export type IntakeRequestedExtraction = 'mineru' | 'vision_llm';
export type IntakeExtractionStage = (typeof extractionStages)[number];
type IntakePageExtractionStatus = (typeof pageExtractionStatuses)[number];

export type IntakeOriginal = { readonly name: string; readonly mediaType: IntakeMediaType; readonly size: number; readonly sha256: string };
export type IntakePageOriginal = IntakeOriginal & { readonly page: number };
export type IntakePageExtraction = PaperArtifact & {
  readonly page: number; readonly status: IntakePageExtractionStatus; readonly method: 'vision_llm' | 'vision_fallback';
  readonly text: string; readonly error: string | null; readonly warnings: readonly string[];
  readonly questionCount: number; readonly paperTitle?: string | null; readonly subject?: string | null;
  readonly chapterTitle?: string | null; readonly chapterId?: string | null;
};
export type IntakeExtraction = PaperArtifact & {
  readonly requiresVisionConsent?: true;
  readonly status: IntakeExtractionStatus; readonly method: IntakeExtractionMethod;
  readonly text: string; readonly error: string | null; readonly warnings: readonly string[];
  readonly pages: number | null; readonly truncated: boolean; readonly characterCount: number;
  readonly stage?: IntakeExtractionStage; readonly drafts?: StructuredPaperDrafts;
  readonly pageExtractions?: readonly IntakePageExtraction[]; readonly paperProcess?: readonly PaperProcessPage[];
};
export type IntakeDocument = {
  readonly examReturn?: true;
  readonly examReturnedAt?: string | null;
  readonly visionConsent?: string;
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
  ...emptyExtraction, status: 'failed', method: 'learner', error: '按所选用途仅保留原件，未安排识别。',
};

export const intakePreset = (value: unknown): IntakePurposePreset =>
  (value === undefined ? 'save_only' : captureChoice(value, intakePurposePresets, '交入用途无效。'));

const presetPurposes: Record<IntakePurposePreset, readonly string[]> = {
  save_only: [intakePurpose],
  learning: [intakePurpose, 'teaching', intakeResearchPurpose],
  turn_only: [intakePurpose, 'turn-only'],
  ephemeral_24h: [],
};

export const intakePurposes = (preset: IntakePurposePreset): readonly string[] => presetPurposes[preset];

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

function parseIntakeTarget(row: Record<string, unknown>, includeMaterialRev = false) {
  return compact({
    materialId: factId(text(row.materialId, '材料标识', 26)),
    intakeId: factId(text(row.intakeId, '交入记录标识', 26)),
    expectedRev: captureRev(row.expectedRev, '缺少有效的原文版本。') as number,
    expectedMaterialRev: includeMaterialRev ? opt(row.expectedMaterialRev, value => captureRev(value, '缺少有效的材料版本。') as number) : undefined,
  });
}
export function intakeLearningInput(input: unknown) {
  const row = object(input);
  const phase = row.phase === 'activate' ? ('activate' as const) : ('authorize' as const);
  return compact({
    ...parseIntakeTarget(row, true), phase,
    unsealConfirmed: row.unsealConfirmed === true ? true as const : undefined,
    teachingConfirmed: row.teachingConfirmed === true ? true as const : undefined,
    backgroundResearch: typeof row.backgroundResearch === 'boolean' ? row.backgroundResearch : undefined,
    visionConsent: opt(row.visionConsent, value => text(value, '识别授权', 26)),
  });
}
export function intakeResearchPermission(input: unknown) {
  const { materialId, intakeId, expectedRev, enabled } = object(input);
  if (typeof enabled !== 'boolean') throw new Error('原件版本或后台用途无效。');
  return {
    materialId: factId(String(materialId)), intakeId: factId(String(intakeId)),
    expectedRev: captureRev(expectedRev, '原件版本或后台用途无效。') as number, enabled,
  };
}

export const intakeDocumentPages = (document: IntakeDocument): readonly IntakePageOriginal[] =>
  (document.originals?.length ? document.originals : [{ ...document.original, page: 1 }]);

export const isSealedIntake = (title: string) => title.startsWith('【考后封存】');

export const isPendingLearningIntake = (document: Pick<IntakeDocument, 'purposePreset' | 'extraction'>) =>
  document.purposePreset === 'learning' && document.extraction.status === 'pending';

export function needsIntakeVision({ extraction, original }: IntakeDocument) {
  return !extraction.text.trim() && !extraction.drafts && !extraction.paperProcess?.length &&
    (original.mediaType === 'application/pdf' || visionOcrSupports(original.mediaType));
}

export function retryableVisionPages(document: IntakeDocument): readonly number[] {
  const { extraction } = document;
  if (document.purposePreset && document.purposePreset !== 'learning') return [];
  const retryPdf = document.original.mediaType === 'application/pdf' && (document.requestedExtraction === 'vision_llm' ||
    (document.requestedExtraction === 'mineru' && isSealedIntake(document.title)));
  if (!visionOcrSupports(document.original.mediaType) && !retryPdf) return [];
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

export function archivedIntake(input: unknown): IntakeDocument & { readonly envelope: SourceEnvelope } {
  const document = intakeDocument(input);
  const { original, materialId, extraction, title } = document;
  const kind = original.mediaType.startsWith('image/') ? 'photo' : original.mediaType === 'application/pdf' ? 'pdf' : 'text';
  return {
    ...document,
    envelope: sourceEnvelope({
      kind, occurredAt: null, recordedAt: null, retentionPolicy: 'retained',
      originals: intakeDocumentPages(document).map(({ page, ...meta }) => ({
        ...meta, blobRef: page === 1 ? `intake:${materialId}` : `intake:${materialId}:page:${page}`,
      })),
      unit: {
        kind: 'capture', title,
        blocks: kind === 'text' && extraction.text ? [{
          id: 'text', parentId: null,
          body: compact({
            kind: 'capture', layer: 'source', status: 'known', text: extraction.text,
            author: extraction.status === 'corrected' ? 'learner' : undefined,
            sticky: extraction.status === 'corrected' ? true : undefined,
          }),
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

export const intakeFilename = (value: unknown) => (typeof value === 'string' && value !== '' ? originalName(value) : '');
const cleanTitle = (value: unknown) => (typeof value === 'string' ? value.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 240) : '');

export function intakeTitle(value: unknown, fallback: string) {
  let title = cleanTitle(value);
  if (!title || !title.isWellFormed() || title.includes('\u0000')) title = fallback;
  return title.slice(0, 240).toWellFormed() || '未命名材料';
}

export const learnerNoteText = (value: unknown): string => text(value, '学习者备注', 240);

export function intakeOriginal(input: unknown): IntakeOriginal {
  const value = object(input);
  return {
    mediaType: captureChoice(value.mediaType, intakeMediaTypes, '原件类型不受支持。'),
    name: originalName(value.name),
    size: captureInt(value.size, 1, intakeFileLimit, '原件大小'),
    sha256: sha256(value.sha256, '原件摘要必须是 64 位小写十六进制数。'),
  };
}

export const pendingPageExtraction = (page: number): IntakePageExtraction =>
  ({ ...emptyPageExtraction, page, status: 'pending', method: 'vision_llm' });

const failedExtraction = (
  method: IntakeExtractionMethod, error: string, extra?: Partial<Pick<IntakeExtraction, 'pages' | 'stage' | 'pageExtractions'>>,
): IntakeExtraction => ({ ...emptyExtraction, status: 'failed', method, error, ...extra });

function buildTextExtraction(
  method: 'mineru' | 'vision_llm', raw: string, pages: number | null, rawWarnings: readonly string[],
  onEmpty: () => IntakeExtraction, extra?: Partial<Pick<IntakeExtraction, 'stage' | 'drafts'>>,
): IntakeExtraction {
  const truncated = raw.length > intakeTextLimit;
  const content = truncated ? raw.slice(0, intakeTextLimit).toWellFormed() : raw;
  if (!content.trim() || !raw.isWellFormed() || raw.includes('\u0000')) return onEmpty();
  return {
    status: truncated ? 'partial' : 'ok', method, text: content, error: null,
    pages: pages !== null && Number.isSafeInteger(pages) && pages >= 0 && pages <= 1_000 ? pages : null,
    warnings: [...(truncated ? ['识别正文超过保存上限，已保留前 200 万字。'] : []), ...rawWarnings].slice(0, 8),
    truncated, characterCount: content.length, ...extra,
  };
}

export const pendingMineruExtraction = (): IntakeExtraction => ({ ...emptyExtraction, status: 'pending', method: 'mineru' });
export const failedMineruExtraction = (error: string): IntakeExtraction => failedExtraction('mineru', sanitizeText(error, 1_000) || 'MinerU 识别失败。');
export const completeMineruExtraction = (raw: string, pages: number | null): IntakeExtraction =>
  buildTextExtraction('mineru', raw, pages, [], () => failedMineruExtraction('MinerU 没有返回可用正文。'));

export function intakeDocument(input: unknown): IntakeDocument {
  const value = object(input);
  const requestedExtraction = opt(value.requestedExtraction, raw => captureChoice(raw, ['mineru', 'vision_llm'] as const, '交入识别方式无效。'));
  const extraction = intakeExtraction(value.extraction);
  if (extraction.method === 'mineru' && requestedExtraction !== 'mineru') throw new Error('云识别结果缺少对应的交入请求。');
  if ((extraction.drafts || extraction.method === 'vision_llm' || extraction.method === 'vision_fallback') && requestedExtraction !== 'vision_llm') {
    throw new Error('视觉识别结果缺少对应的交入请求。');
  }
  const original = intakeOriginal(value.original);
  const originals = opt(value.originals, raw => {
    const pages = photoPages(raw, `多页拍卷支持 1 到 ${maxIntakePhotoPages} 页照片。`);
    const items = pages.map((entry, index) => {
      const row = object(entry);
      const item = { ...intakeOriginal(row), page: captureInt(row.page, 1, maxIntakePhotoPages, '多页原件页码') };
      if (item.page !== index + 1) throw new Error('多页原件页码必须从 1 起连续递增。');
      if (pages.length > 1 && !visionOcrSupports(item.mediaType)) throw new Error('多页合并拍卷仅支持照片文件。');
      return item;
    });
    const first = items[0]!;
    if (first.name !== original.name || first.mediaType !== original.mediaType || first.size !== original.size || first.sha256 !== original.sha256) {
      throw new Error('多页原件首页必须与主原件信息一致。');
    }
    return items;
  });
  if (extraction.pageExtractions && extraction.pageExtractions.length !== (originals?.length ?? 1)) {
    throw new Error(originals ? '分页识别页数与原件页数不匹配。' : '单页原件不能包含多页识别记录。');
  }
  const preset = opt(value.purposePreset, intakePreset);
  if (preset === 'ephemeral_24h' || value.expiresAt !== undefined) throw new Error('临时原件不能写入留存记录。');
  const document: IntakeDocument = compact({
    examReturn: value.examReturn === true ? true as const : undefined,
    examReturnedAt: value.examReturn === true && value.examReturnedAt !== undefined
      ? typeof value.examReturnedAt === 'string' ? value.examReturnedAt : null
      : undefined,
    visionConsent: opt(value.visionConsent, raw => text(raw, '识别授权', 26)),
    blindDrop: value.blindDrop === true ? true as const : undefined,
    purposePreset: preset,
    materialId: factId(text(value.materialId, '材料标识', 26, false)),
    title: materialFact.schema.parse({ title: value.title, text: '占位' }).title,
    learnerNote: opt(value.learnerNote, learnerNoteText),
    original, originals, extraction,
    paperReview: opt(value.paperReview, paperRunReview),
    requestedExtraction,
  });
  const pages = intakeDocumentPages(document);
  const pdf = original.mediaType === 'application/pdf';
  const matches = (page: number, hash: string | undefined) => pdf
    ? hash === original.sha256 && page <= (extraction.pages ?? 0) : hash !== undefined && pages[page - 1]?.sha256 === hash;
  if (extraction.spatialAnchors?.some(a => a.page > (pdf ? extraction.pages ?? 0 : pages.length))) {
    throw new Error('课堂笔记锚点与原件页码不匹配。');
  }
  if (extraction.drafts?.questions.some(({ diagramCropRef: ref, pageNumber }) => ref && (
    (!document.blindDrop && document.requestedExtraction !== 'vision_llm') || ref.page !== (pageNumber ?? 1) ||
    (!pdf && ref.rasterSha256 !== undefined) || !matches(ref.page, ref.sha256)))) {
    throw new Error('图式裁切与原件不匹配。');
  }
  if (extraction.paperProcess?.some(({ page, originalSha256, sha256 }) =>
    (!pdf && originalSha256 !== undefined) || !matches(page, pdf ? originalSha256 : sha256))) {
    throw new Error('纸面过程与原件不匹配。');
  }
  if (document.materialId.length !== 26) throw new Error('材料标识无效。');
  return document;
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
  return compact({
    ...emptyExtraction, status: 'pending' as const, method: 'vision_llm' as const, stage,
    pageExtractions, drafts: options?.preservedDrafts,
    paperProcess: options?.preservedProcess?.length ? options.preservedProcess : undefined,
  });
}

export function failedVisionExtraction(error: string, method: 'vision_llm' | 'vision_fallback' = 'vision_llm', pageCount?: number): IntakeExtraction {
  const safeError = sanitizeText(error, 1_000) || '视觉识别失败。';
  const multiPage = pageCount !== undefined && Number.isSafeInteger(pageCount) && pageCount > 1 && pageCount <= maxIntakePhotoPages;
  return failedExtraction(method, safeError, compact({
    pages: multiPage ? pageCount : null, stage: 'failed' as const,
    pageExtractions: multiPage ? Array.from({ length: pageCount }, (_, index) => failedPageExtraction(index + 1, method, safeError)) : undefined,
  }));
}

function paperForStorage(input: StructuredPaperOcr) {
  return input.artifactKind === 'board_or_notes' ? { ...input, ...boardAnnotations(input) } : input;
}

export function completeVisionExtraction(input: StructuredPaperOcr, pages: number | null = null): IntakeExtraction {
  const ocr = paperForStorage(input);
  return compact({
    ...buildTextExtraction('vision_llm', renderStructuredPaperMarkdown(ocr), pages, ocr.warnings,
      () => failedVisionExtraction('视觉模型没有返回可用正文。'), { stage: 'ready', drafts: structuredPaperToDrafts(ocr) }),
    artifactKind: ocr.artifactKind, spatialAnchors: ocr.spatialAnchors,
  });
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

export function correctIntakeInput(input: unknown): CorrectIntakeInput {
  const value = object(input);
  const target = parseIntakeTarget(value);
  if (value.draftId === undefined && value.partId === undefined) return { ...target, text: text(value.text, '更正文字', intakeTextLimit) };
  return compact({
    ...target, draftId: text(value.draftId, '题卡标识', 80),
    partId: opt(value.partId, raw => text(raw, '小题标识', 80)),
    text: value.text === null ? null : text(value.text, '原答', 8_000).trim(),
  });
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

// 只恢复已归档的有效页和更正，不接收被中止的模型调用返回的内容。
export function interruptedVisionExtraction(document: IntakeDocument, reason: string): IntakeExtraction {
  const { pagesToRun, preservedPages, totalPages } = planMultiPageVisionWork(document);
  const failed = pagesToRun.map(({ page }) => ({
    page, kind: 'preserved' as const, extraction: failedPageExtraction(page, 'vision_llm', reason), questions: [],
  }));
  const result = preservedPages.length
    ? completeMultiPageVisionExtraction([...preservedPages, ...failed], { titleHint: document.title })
    : failedVisionExtraction(reason, 'vision_llm', totalPages);
  return compact({
    ...result, requiresVisionConsent: true as const, paperProcess: document.extraction.paperProcess,
    ...(result.status === 'failed' ? { error: reason } : { warnings: [reason, ...result.warnings].slice(0, 8) }),
  });
}

function uniqueDraftId(base: string, seen: Set<string>): string {
  const seed = sanitizeText(base, 80) || 'draft-q';
  let candidate = seed;
  for (let suffix = 2; seen.has(candidate); suffix += 1) {
    const tag = `-${suffix}`;
    candidate = `${seed.slice(0, 80 - tag.length).toWellFormed()}${tag}`;
  }
  seen.add(candidate);
  return candidate;
}

function singleVisionResult(item: MultiPageVisionOutcomeInput, title: string | null): IntakeExtraction {
  if (item.kind === 'vision_llm') return completeVisionExtraction(item.ocr, 1);
  if (item.kind === 'vision_fallback') {
    const result = fallbackVisionExtraction(item.local, item.fallbackReason);
    return { ...result, ...localBoardArtifact(title ?? '', result.text) };
  }
  const { extraction: page, questions } = item;
  if (page.status === 'pending') throw new Error('已完成合并不能包含待识别页面。');
  if (page.status === 'failed') return failedVisionExtraction(page.error ?? '视觉识别失败。', page.method);
  const text = page.text.replaceAll('\0', '').toWellFormed();
  if (!text.trim()) return failedVisionExtraction('保留页面缺少可用正文。', page.method);
  const chapter = compact({ chapterTitle: page.chapterTitle ?? undefined, chapterId: page.chapterId ?? undefined });
  const drafts = questions.length || Object.keys(chapter).length ? buildDrafts(page.paperTitle ?? title, page.subject ?? null,
    questions.map((question, index) => ({ ...question, index: index + 1 })), chapter) : undefined;
  return compact({
    artifactKind: page.artifactKind, spatialAnchors: page.spatialAnchors,
    status: page.status === 'fallback' ? 'partial' as const : 'ok' as const, method: page.method,
    text, error: null, warnings: page.warnings, pages: 1, truncated: false, characterCount: text.length, stage: page.status, drafts,
  });
}

function visionPage(item: MultiPageVisionOutcomeInput, title: string) {
  const { page, kind } = item;
  if (kind === 'preserved') return item;
  if (kind === 'vision_fallback') {
    const { status, error, text, warnings } = fallbackVisionExtraction(item.local, item.fallbackReason);
    const extraction: IntakePageExtraction = status === 'failed'
      ? failedPageExtraction(page, kind, error ?? '视觉与本地识别均失败。')
      : { page, status: 'fallback', method: kind, text, error: null, warnings, questionCount: 0 };
    const board = localBoardArtifact(title, text);
    if (board.spatialAnchors) return {
      extraction: { ...extraction, ...board, spatialAnchors: board.spatialAnchors.map(a => ({ ...a, page, id: 'board-' + page + '-0' })) },
      questions: [],
    };
    return { extraction, questions: [] };
  }
  const ocr = paperForStorage(item.ocr);
  const rendered = renderStructuredPaperMarkdown(ocr);
  if (!rendered.trim() || !rendered.isWellFormed() || rendered.includes('\0')) {
    return { extraction: failedPageExtraction(page, kind, '视觉模型没有返回可用正文。'), questions: [] };
  }
  const extraction = compact({
    page, status: 'ready' as const, method: kind, text: rendered.slice(0, intakeTextLimit).toWellFormed(),
    error: null, warnings: ocr.warnings.slice(0, 8), questionCount: ocr.questions.length,
    paperTitle: ocr.paperTitle ?? undefined, subject: ocr.subject ?? undefined,
    chapterTitle: ocr.chapterTitle ?? undefined, chapterId: ocr.chapterId ?? undefined,
    artifactKind: ocr.artifactKind,
    spatialAnchors: ocr.spatialAnchors?.map((a, i) => ({ ...a, page, id: 'board-' + page + '-' + i })),
  });
  return { extraction, questions: structuredPaperToDrafts(ocr, { pageNumber: page }).questions };
}

export function completeMultiPageVisionExtraction(
  outcomes: readonly MultiPageVisionOutcomeInput[], options?: { readonly titleHint?: string },
): IntakeExtraction {
  const totalPages = outcomes.length;
  if (!totalPages || totalPages > maxIntakePhotoPages) throw new Error(`多页识别结果页数必须在 1 到 ${maxIntakePhotoPages} 之间。`);
  const sorted = [...outcomes].sort((left, right) => left.page - right.page);
  if (sorted.some((item, index) => item.page !== index + 1)) throw new Error('多页识别结果页码必须从 1 起连续递增。');
  const titleHint = cleanTitle(options?.titleHint).toWellFormed() || null;
  if (totalPages === 1) return singleVisionResult(sorted[0]!, titleHint);

  const mergedQuestions: StructuredPaperDraftQuestion[] = [];
  const seenDraftIds = new Set<string>();
  const collectedWarnings: string[] = [];
  const retry: string[] = [];
  let truncatedQuestions = false;
  let paperTitle: string | null = null;
  let subject: string | null = null;
  let chapterTitle: string | undefined;
  let chapterId: string | undefined;
  const pageExtractions = sorted.map((item): IntakePageExtraction => {
    const { extraction, questions } = visionPage(item, titleHint ?? '');
    const { page } = extraction;
    if (extraction.status === 'pending') throw new Error('已完成合并不能包含待识别页面。');
    if (extraction.status !== 'ready') {
      retry.push(`第 ${page} 页`);
      return extraction;
    }
    if (item.kind === 'vision_llm') collectedWarnings.push(...extraction.warnings.map(warning => `第 ${page} 页：${warning}`));
    paperTitle ??= extraction.paperTitle ?? null;
    subject ??= extraction.subject ?? null;
    chapterTitle ??= extraction.chapterTitle ?? undefined;
    chapterId ??= extraction.chapterId ?? undefined;
    const remaining = 120 - mergedQuestions.length;
    if ((questions?.length ?? 0) > remaining) truncatedQuestions = true;
    for (const question of questions?.slice(0, remaining) ?? []) {
      const draftId = uniqueDraftId(question.draftId, seenDraftIds);
      mergedQuestions.push({ ...question, draftId, index: mergedQuestions.length + 1, pageNumber: page });
    }
    return extraction;
  });
  if (pageExtractions.every(page => page.status === 'failed')) {
    return failedExtraction('vision_fallback', `全部 ${totalPages} 页视觉识别失败，请点击重试视觉识别。`, {
      pages: totalPages, stage: 'failed', pageExtractions,
    });
  }

  const spatialAnchors = pageExtractions.flatMap(page => page.spatialAnchors ?? []);
  const title = paperTitle ?? titleHint;
  const header = `> 共 ${totalPages} 页${subject ? `　科目：${subject}` : ''}`;
  const board = !mergedQuestions.length && spatialAnchors.length > 0;
  const lines = ['# ' + intakeTitle(title, board ? '课堂板书与笔记' : '多页拍照试卷'), '', header, ''];
  for (const page of pageExtractions) {
    lines.push(`## 第 ${page.page} 页`, '');
    if (page.status === 'ready') lines.push(page.text.replace(/^#\s+[^\n]*\n+(?:>\s+[^\n]*\n+)?/, '').trim() || page.text.trim(), '');
    else if (page.status === 'fallback') lines.push(`> 第 ${page.page} 页视觉识别回退本地识别，建议对该页点击重试视觉识别。`, '', page.text.trim(), '');
    else lines.push(`> 第 ${page.page} 页识别失败：${page.error ?? '请重试视觉识别。'}`, '');
  }
  const rawMerged = (lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n').replaceAll('\0', '').toWellFormed();
  const truncated = rawMerged.length > intakeTextLimit;
  const content = truncated ? rawMerged.slice(0, intakeTextLimit).toWellFormed() : rawMerged;
  const readyPages = totalPages - retry.length;
  const retryLabel = retry.join('、');
  const warnings = [
    ...(truncated ? ['合并识别正文超过保存上限，已保留前 200 万字。'] : []),
    ...(truncatedQuestions ? ['多页合并题目超过 120 题上限，已保留前 120 道切题草案，其余题目请查看全文正文。'] : []),
    ...(retryLabel ? [readyPages > 0
      ? `${retryLabel}视觉识别回退或失败，已保留其余 ${readyPages} 页清晰结果；可仅针对失败页重试视觉识别。`
      : `${retryLabel}已回退本地识别或失败，建议点击重试视觉识别。`] : []),
    ...collectedWarnings.map(warning => sanitizeText(warning, 500, false)),
  ].slice(0, 8);

  return compact({
    status: truncated || retryLabel ? 'partial' as const : 'ok' as const,
    method: readyPages > 0 ? 'vision_llm' as const : 'vision_fallback' as const,
    text: content, error: null, warnings, pages: totalPages, truncated,
    characterCount: content.length, stage: retryLabel ? 'fallback' as const : 'ready' as const,
    artifactKind: board ? 'board_or_notes' as const : mergedQuestions.length ? 'exam_sheet' as const : undefined,
    spatialAnchors: board ? spatialAnchors : undefined,
    drafts: readyPages > 0 ? buildDrafts(title, subject, mergedQuestions, compact({ chapterTitle, chapterId })) : undefined,
    pageExtractions,
  });
}

export function retryVisionIntakeInput(input: unknown) {
  const value = object(input);
  const target = parseIntakeTarget(value, true);
  const pages = opt(value.pages, raw => photoPages(raw, '指定重试页码无效。')
    .map(page => captureInt(page, 1, maxIntakePhotoPages, '', '指定重试页码无效或重复。')).sort((a, b) => a - b));
  if (pages) assertUnique(pages, page => page, '指定重试页码无效或重复。');
  return compact({ ...target, pages, visionConsent: opt(value.visionConsent, raw => text(raw, '识别授权', 26)) });
}

export function appendIntakePagesInput(input: unknown) {
  const value = object(input);
  const target = parseIntakeTarget(value, true);
  const limit = maxIntakePhotoPages - 1;
  const pages = photoPages(value.pages, `单次续拍可追加 1 到 ${limit} 页照片。`, limit).map(intakeOriginal);
  if (pages.some(page => !visionOcrSupports(page.mediaType))) throw new Error('续拍加页仅支持照片文件。');
  return { ...target, pages };
}
