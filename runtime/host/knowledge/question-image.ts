import { readDocumentImage } from '@mangekyo/executor-document-extraction/image';
import { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import { digest } from '@mangekyo/executor-document-extraction/original';
import { createCommandReadContext, factId, type Db, type FactSnapshot, type ReadTransaction } from '../../../kernel/src/host-api.ts';
import { workbookPaper, workbookPaperType } from '../../../modules/activity/views/workbook-values.ts';
import { readIntakeWorkbookDiagram } from '../../../modules/capture/views/intake-question-cards.ts';
import { intakeDocument, intakeDocumentPages, maxIntakePhotoPages } from '../../../modules/capture/views/intake-document.ts';
import { assetType, checkQuestionTeachingSources, publicQuestionBlocks, questionAsset } from '../../../modules/content/views/asset-contract.ts';
import { revision } from '../../../modules/content/views/parse.ts';
import { publicQuestionImage } from '../../../modules/content/question-public-capture.ts';
import { studioHost } from '../core/identity.ts';
import { openIntakeObjects } from '../core/intake-objects.ts';

const publicLimits = { maxInputPixels: 16_000_000, maxCropBytes: 1100 * 1024 };
const blindDropLimits = { maxInputPixels: 64_000_000, maxCropBytes: 32 * 1024 * 1024 };

async function cropImage(
  bytes: Buffer, mediaType: string, limits: { maxInputPixels: number; maxCropBytes: number },
  rect: (w: number, h: number) => { left: number; top: number; width: number; height: number },
) {
  const size = await readDocumentImage(bytes, mediaType, undefined, limits);
  if (size.kind !== 'available') return undefined;
  const box = rect(size.width, size.height);
  const crop = box.width > 0 && box.height > 0 ? await readDocumentImage(bytes, mediaType, box, limits) : undefined;
  return crop?.kind === 'available' && crop.image ? Buffer.from(crop.image.data, 'base64') : undefined;
}

export async function readIntakeDiagramPng(db: Db, fact: FactSnapshot, draftId: string) {
  const doc = intakeDocument(fact.value);
  const ref = doc.extraction.drafts?.questions.find(d => d.draftId === draftId)?.diagramCropRef;
  if (!ref || ref.bbox.every((edge, i) => edge === (i < 2 ? 0 : 1000))) return;
  const pageNum = doc.original.mediaType === 'application/pdf' ? 1 : ref.page;
  const original = intakeDocumentPages(doc).find(i => i.page === pageNum);
  if (!original || original.sha256 !== ref.sha256) return;
  const bytes = await openIntakeObjects(db).readPage(doc.materialId, pageNum, original);
  if (digest(bytes) !== ref.sha256) return;
  let targetBytes: Buffer = bytes;
  let targetType = original.mediaType;
  if (original.mediaType === 'application/pdf') {
    const page = (await rasterizeIntakePdf(bytes, maxIntakePhotoPages))[ref.page - 1];
    if (!page || (ref.rasterSha256 !== undefined && digest(page) !== ref.rasterSha256)) return;
    targetBytes = page;
    targetType = 'image/png';
  }
  const [left, top, right, bottom] = ref.bbox;
  return cropImage(targetBytes, targetType, blindDropLimits, (w, h) => ({
    left: Math.floor(left * w / 1000), top: Math.floor(top * h / 1000),
    width: Math.ceil(right * w / 1000) - Math.floor(left * w / 1000), height: Math.ceil(bottom * h / 1000) - Math.floor(top * h / 1000),
  }));
}

export function readWorkbookQuestionImage(db: Db, id: string, rev: number, itemId: string, send: (image: Buffer) => void) {
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    const read = host.read(tx, 'storage');
    const fact = await read.fact(factId(id), { mode: 'pinned', rev: revision(rev) });
    if (fact.type !== workbookPaperType) return false;
    const paper = workbookPaper(fact.value);
    const question = paper.questions.find(q => q.id === itemId);
    const diagram = question?.kind !== 'bank' ? question?.intakeDiagram : undefined;
    const document = diagram && paper.materialId ? await readIntakeWorkbookDiagram(read, factId(paper.materialId), diagram) : undefined;
    const image = document && await readIntakeDiagramPng(host.boundDb(tx), document, diagram!.draftId);
    if (!image) return false;
    send(image);
    return true;
  });
}

export function readQuestionImage(db: Db, id: string, rev: number, blockId: string, send?: (image: Buffer) => void) {
  const host = studioHost(db);
  const readImage = async (tx: ReadTransaction, storage: Db) => {
    const read = createCommandReadContext(tx, 'teaching');
    const fact = await read.fact(factId(id), { mode: 'pinned', rev: revision(rev), requirePurpose: 'teaching' });
    if (fact.type !== assetType) return;
    const asset = questionAsset(fact.value);
    const body = publicQuestionBlocks(asset).find(b => b.id === blockId)?.body;
    if (body?.kind !== 'image') return;
    await checkQuestionTeachingSources(read, asset);
    const image = await publicQuestionImage(read, asset, body.source);
    if (!image) return;
    if (image.kind === 'intake') return readIntakeDiagramPng(storage, image.document, image.draftId);
    const bytes = await openIntakeObjects(storage).readPage(image.owner, image.page, image.original);
    // Round inwards so no pixel outside the public rectangle is included.
    return cropImage(bytes, image.original.mediaType, publicLimits, (w, h) => ({
      left: Math.ceil(image.bounds.left * w), top: Math.ceil(image.bounds.top * h),
      width: Math.floor(image.bounds.right * w) - Math.ceil(image.bounds.left * w), height: Math.floor(image.bounds.bottom * h) - Math.ceil(image.bounds.top * h),
    }));
  };
  return send ? host.lockedTx(async tx => {
    const image = await readImage(tx, host.boundDb(tx));
    if (image) send(image);
    return image;
  }) : host.snapshot(tx => readImage(tx, db));
}
