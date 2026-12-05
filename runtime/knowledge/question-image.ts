import { readDocumentImage } from '@mangekyo/executor-document-extraction/image';
import { createCommandReadContext, factId, type Db, type FactSnapshot, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { workbookPaper, workbookPaperType } from '../../modules/activity/workbook-values.ts';
import { intakeDocument, intakeDocumentPages } from '../../modules/capture/intake-values.ts';
import { readIntakeWorkbookDiagram } from '../../modules/capture/intake-question-cards.ts';
import { assetType, checkQuestionTeachingSources, publicQuestionBlocks, questionAsset } from '../../modules/content/asset.ts';
import { revision } from '../../modules/content/parse.ts';
import { publicQuestionImage } from '../../modules/content/question-public-capture.ts';
import { studioHost } from '../host-core/identity.ts';
import { openIntakeObjects } from '../host-core/intake-objects.ts';
import { renderBlindDropDiagram } from './blind-drop-vision.ts';

const limits = { maxInputPixels: 16_000_000, maxCropBytes: 1100 * 1024 };

export async function readIntakeDiagramPng(db: Db, fact: FactSnapshot, draftId: string) {
  const doc = intakeDocument(fact.value);
  const ref = doc.extraction.drafts?.questions.find(draft => draft.draftId === draftId)?.diagramCropRef;
  if (!ref || ref.bbox.every((edge, i) => edge === (i < 2 ? 0 : 1000))) return;
  const page = doc.original.mediaType === 'application/pdf' ? 1 : ref.page;
  const original = intakeDocumentPages(doc).find(original => original.page === page);
  if (!original || original.sha256 !== ref.sha256) return;
  const bytes = await openIntakeObjects(db).readPage(doc.materialId, page, original);
  const image = await renderBlindDropDiagram({ ...original, bytes }, ref);
  return image ? Buffer.from(image.data, 'base64') : undefined;
}

export function readWorkbookQuestionImage(db: Db, id: string, rev: number, itemId: string,
  send: (image: Buffer) => void) {
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    const read = host.read(tx, 'storage');
    const fact = await read.fact(factId(id), { mode: 'pinned', rev: revision(rev) });
    if (fact.type !== workbookPaperType) return false;
    const paper = workbookPaper(fact.value);
    const question = paper.questions.find(question => question.id === itemId);
    const diagram = question?.kind !== 'bank' ? question?.intakeDiagram : undefined;
    if (!diagram || !paper.materialId) return false;
    const document = await readIntakeWorkbookDiagram(read, factId(paper.materialId), diagram);
    if (!document) return false;
    const image = await readIntakeDiagramPng(host.boundDb(tx), document, diagram.draftId);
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
    const body = publicQuestionBlocks(asset).find(block => block.id === blockId)?.body;
    if (body?.kind !== 'image') return;
    await checkQuestionTeachingSources(read, asset);
    const image = await publicQuestionImage(read, asset, body.source);
    if (!image) return;
    if (image.kind === 'intake') return readIntakeDiagramPng(storage, image.document, image.draftId);
    const { owner, page, original, bounds } = image;
    const bytes = await openIntakeObjects(storage).readPage(owner, page, original);
    const size = await readDocumentImage(bytes, original.mediaType, undefined, limits);
    if (size.kind !== 'available') return;
    // Round inwards so no pixel outside the public rectangle is included.
    const left = Math.ceil(bounds.left * size.width), top = Math.ceil(bounds.top * size.height);
    const width = Math.floor(bounds.right * size.width) - left, height = Math.floor(bounds.bottom * size.height) - top;
    if (width <= 0 || height <= 0) return;
    const crop = await readDocumentImage(bytes, original.mediaType, { left, top, width, height }, limits);
    return crop.kind === 'available' && crop.image ? Buffer.from(crop.image.data, 'base64') : undefined;
  };
  return send ? host.lockedTx(async tx => {
    const image = await readImage(tx, host.boundDb(tx));
    if (image) send(image);
    return image;
  }) : host.snapshot(tx => readImage(tx, db));
}
