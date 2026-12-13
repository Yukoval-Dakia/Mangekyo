import { isRecord, type Asset as KernelAsset, type FactId, type JsonObject } from '@mangekyo/kernel';
import { parseAssetBlocks, type Block as AssetBlock, type ContentUnit } from '@mangekyo/module-content/views/asset-contract';
import { captureId, captureObject as object, captureText as text, compact, opt, paperAssignment } from './parse.ts';
import {
  blockLayers, captureBlockBody, consent, externalMetadata, hasLearnerEdit, intakeBlob, parseWorkbookAttachment, timestamp,
} from '../facts/source/envelope.ts';
import type { ExternalRoot } from './external-values.ts';
import { paperProcessPages, type PaperProcessPage } from './paper-process.ts';
import { readStrokeTrace, type StrokeTrace } from './anchored-pdf-strokes.ts';
import { pdfProcessDiagnostic } from './pdf-process-diagnostic.ts';

export const captureSourceType = 'capture.source';
export const captureSourceCommand = 'capture.ingest';
export const appendPaperRevisionCommand = 'capture.appendPaperRevision';
export const confirmSourceCommand = 'capture.confirmSource';
const sourceKinds = ['photo', 'pdf', 'text', 'document', 'url', 'voice', 'anki', 'external', 'paper-return'] as const;
const localSourceKinds = new Set<string>(sourceKinds.filter(kind => kind !== 'external'));

const hasExternalIdentifier = (row: Record<string, unknown>) =>
  typeof row.sourceSelectionId === 'string' || typeof row.connectorId === 'string';

export function isExternalSourceData(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { kind } = value;
  return (typeof kind === 'string' && kind.length > 0 && !localSourceKinds.has(kind)) || hasExternalIdentifier(value);
}

type SourceKind = (typeof sourceKinds)[number];
type Layer = (typeof blockLayers)[number];
type Original = { readonly blobRef: string; readonly name: string; readonly mediaType: string; readonly size: number; readonly sha256: string };
type Crop = { readonly original: number; readonly page: number; readonly bbox: readonly [number, number, number, number] };
type Location = {
  readonly kind: 'capture'; readonly layer: Layer; readonly itemId?: string;
  readonly slotId?: string; readonly contentHash?: string; readonly crop_ref?: Crop;
};
type CaptureBlockBody = Location & (
  | { readonly status: 'known'; readonly text: string; readonly author?: 'learner'; readonly sticky?: true; readonly externalBody?: JsonObject }
  | { readonly status: 'unknown'; readonly crop_ref: Crop; readonly candidates: readonly string[]; readonly clarification: 'pending' | 'asked' }
);
export type Block = AssetBlock<CaptureBlockBody>;
type Asset = KernelAsset<ContentUnit & { readonly kind: 'capture' }, Block>;
type WorkbookAttachmentSource = { readonly paperId: FactId; readonly itemId?: string; readonly scope: 'inherit' | 'once' };

export type SourceEnvelope = {
  readonly kind: SourceKind; readonly connectorId?: string; readonly externalId?: string;
  readonly sourceSelectionId?: string; readonly sourceSelectionEpoch?: string; readonly sourceRoot?: ExternalRoot;
  readonly externalBlockRevisions?: Readonly<Record<string, number>>;
  readonly occurredAt: string | null; readonly recordedAt: string | null;
  readonly retentionPolicy: 'retained'; readonly originals: readonly Original[]; readonly unit: Asset;
  readonly url?: string; readonly transcriptConfirmed?: true; readonly retainAudio?: true; readonly urlReadConfirmed?: true;
  readonly paperReturn?: ReturnType<typeof paperAssignment>; readonly paperProcess?: readonly PaperProcessPage[];
  readonly pdfReturn?: { readonly warped: boolean; readonly strokeTrace?: StrokeTrace; readonly diagnostic?: ReturnType<typeof pdfProcessDiagnostic> };
  readonly paperAnswerEdits?: readonly { readonly runId: FactId; readonly block: Block }[];
  readonly workbookAttachment?: WorkbookAttachmentSource;
};

export function sourceBlocks(input: unknown, kind: SourceKind, originals: readonly Original[]): readonly Block[] {
  const blocks = parseAssetBlocks(input, captureBlockBody);
  const seen = new Set<string>();
  for (const { id, body, parentId } of blocks) {
    if (parentId !== null && !seen.has(parentId)) throw new Error('父块须在子块之前。');
    seen.add(id);
    if (body.crop_ref && !originals[body.crop_ref.original]) throw new Error('内容块缺少原图。');
    if ((kind === 'photo' || kind === 'pdf' || kind === 'paper-return') && !body.crop_ref) throw new Error('卷面内容块缺少坐标。');
    if (kind === 'external' && (body.layer !== 'source' || body.status !== 'known' || !body.contentHash || !body.externalBody || body.sticky)) {
      throw new Error('外部原件块须保留源码语义与内容哈希。');
    }
    if (kind !== 'external' && body.status === 'known' && body.externalBody !== undefined) {
      throw new Error('只有外部原件能附带外部语义块。');
    }
  }
  return blocks;
}

export const validSourceCropPage = (crop: Crop | undefined, originals: readonly Original[]): boolean =>
  !crop || originals[crop.original]?.mediaType === 'application/pdf' || crop.page === 1;

export function requireSourceCropPage(crop: Crop | undefined, originals: readonly Original[]): void {
  if (!validSourceCropPage(crop, originals)) throw new Error('单幅图片只支持原图第 1 页。');
}

function parsePaperAnswerEdits(input: unknown, kind: SourceKind, originals: readonly Original[]) {
  if (kind !== 'paper-return' || !Array.isArray(input)) throw new Error('纸卷作答更正无效。');
  return input.map(entry => {
    const { runId, block: raw } = object(entry);
    const [block] = sourceBlocks([raw], kind, originals);
    if (!block || block.body.layer !== 'handwriting' || !block.body.itemId || !block.body.slotId || !hasLearnerEdit(block)) {
      throw new Error('纸卷作答更正缺少本人修订或题位。');
    }
    return { runId: captureId(runId, '作答标识'), block };
  });
}

function paperMetadata(row: Record<string, unknown>, kind: SourceKind, originals: readonly Original[]) {
  const paperReturn = opt(row.paperReturn, paperAssignment);
  if (paperReturn && (kind !== 'paper-return' || !originals[paperReturn.original])) throw new Error('回收归属缺少原图。');
  const paperProcess = opt(row.paperProcess, paperProcessPages);
  const pdfReturn = opt(row.pdfReturn, object);
  const strokeTrace = opt(pdfReturn?.strokeTrace, readStrokeTrace);
  if (pdfReturn && (!paperReturn || typeof pdfReturn.warped !== 'boolean' || strokeTrace?.pages.some(page => page.page !== paperReturn.page))) {
    throw new Error('PDF 回收与原件页码不匹配。');
  }
  if (paperProcess?.some(page => !paperReturn || page.page !== paperReturn.page || page.sha256 !== originals[paperReturn.original]?.sha256)) {
    throw new Error('纸面过程与回收原图不匹配。');
  }
  const process = paperProcess?.[0];
  if (pdfReturn?.diagnostic !== undefined && !process) throw new Error('PDF 诊断缺少回收页。');
  const diagnostic = process && opt(pdfReturn?.diagnostic, value => pdfProcessDiagnostic(value, process));
  return {
    paperReturn, paperProcess,
    paperAnswerEdits: opt(row.paperAnswerEdits, value => parsePaperAnswerEdits(value, kind, originals)),
    workbookAttachment: opt(row.workbookAttachment, value => parseWorkbookAttachment(value, kind, originals)),
    pdfReturn: pdfReturn ? compact({ warped: pdfReturn.warped === true, strokeTrace, diagnostic }) : undefined,
  };
}

export function sourceEnvelope(input: unknown): SourceEnvelope {
  const row = object(input);
  const { kind: rawKind, connectorId: explicit } = row;
  const knownKind = sourceKinds.find(kind => kind === rawKind);
  const legacyExternal = !knownKind && typeof rawKind === 'string' && hasExternalIdentifier(row);
  const kind = legacyExternal ? 'external' : knownKind;
  const connector = typeof explicit === 'string' && explicit.trim() ? explicit : legacyExternal ? rawKind : undefined;
  const connectorId = opt(connector, value => text(value, '连接器标识', 64));
  if (!kind || row.retentionPolicy !== 'retained' || !Array.isArray(row.originals)) throw new Error('原件类型或留存策略无效。');
  const originals = row.originals.map(intakeBlob);
  const asset = object(row.unit);
  if (asset.kind !== 'capture') throw new Error('原件内容单元无效。');
  const unit = { kind: 'capture' as const, title: text(asset.title, '内容标题', 240), blocks: sourceBlocks(asset.blocks, kind, originals) };
  const paper = paperMetadata(row, kind, originals);
  const external = externalMetadata(row, kind, unit.blocks);
  if (['photo', 'pdf', 'document', 'paper-return'].includes(kind) && originals.length === 0) throw new Error('没有保存原件。');
  if (kind === 'voice' && (row.transcriptConfirmed !== true ||
      !unit.blocks.some(({ body }) => body.status === 'known' && body.layer === 'source' && body.text.trim()))) {
    throw new Error('请先确认口述转写。');
  }
  const retainAudio = kind === 'voice' ? consent(row.retainAudio, originals.length > 0, '保存录音须单独同意。') : undefined;
  const url = kind === 'url' ? text(row.url, '原始链接', 4000) : undefined;
  let urlReadConfirmed: true | undefined;
  if (url) {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('链接格式无效。');
    urlReadConfirmed = consent(row.urlReadConfirmed, originals.length + unit.blocks.length > 0, '读取链接须单独同意。');
  }
  return compact({
    kind, retentionPolicy: 'retained' as const, originals, unit,
    occurredAt: timestamp(row.occurredAt, kind),
    recordedAt: timestamp(row.recordedAt, kind),
    connectorId, ...external, url, ...paper,
    transcriptConfirmed: kind === 'voice' ? true as const : undefined,
    retainAudio, urlReadConfirmed,
  });
}
