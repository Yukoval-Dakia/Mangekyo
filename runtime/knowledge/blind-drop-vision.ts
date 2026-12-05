import { digest } from '@mangekyo/executor-document-extraction/original';
import { readDocumentImage } from '@mangekyo/executor-document-extraction/image';
import { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import type { DiagramCropRef, PaperBox } from '../../modules/capture/diagram-crop.ts';
import { maxIntakePhotoPages } from '../../modules/capture/intake-values.ts';

const imageLimits = { maxInputPixels: 64_000_000, maxCropBytes: 32 * 1024 * 1024 };

async function cropPage(bytes: Buffer, mediaType: string, [left, top, right, bottom]: PaperBox) {
  const size = await readDocumentImage(bytes, mediaType, undefined, imageLimits);
  if (size.kind !== 'available') return undefined;
  const x = Math.floor(left * size.width / 1000), y = Math.floor(top * size.height / 1000);
  const result = await readDocumentImage(bytes, mediaType, {
    left: x, top: y, width: Math.ceil(right * size.width / 1000) - x, height: Math.ceil(bottom * size.height / 1000) - y,
  }, imageLimits);
  return result.kind === 'available' ? result.image : undefined;
}

export async function renderBlindDropDiagram(original: {
  readonly bytes: Buffer; readonly mediaType: string;
}, ref: DiagramCropRef, rasterize = rasterizeIntakePdf) {
  if (digest(original.bytes) !== ref.sha256) return;
  if (original.mediaType !== 'application/pdf') return cropPage(original.bytes, original.mediaType, ref.bbox);
  const page = (await rasterize(original.bytes, maxIntakePhotoPages))[ref.page - 1];
  if (!page || (ref.rasterSha256 !== undefined && digest(page) !== ref.rasterSha256)) return;
  return cropPage(page, 'image/png', ref.bbox);
}
