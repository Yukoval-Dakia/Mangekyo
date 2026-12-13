import sharp from 'sharp';
import { readDocumentImage } from './image.ts';
import { digest } from './original.ts';
import { firstPassImage } from './paper-ink.ts';

export async function paperFirstPass(bytes: Buffer) {
  return (await firstPassImage(bytes))?.masked;
}

export type PixelBox = readonly [number, number, number, number];
export type PaperOriginal = { readonly bytes: Buffer; readonly mediaType: string; readonly sha256: string };
type Page = { readonly width: number; readonly height: number };
type CropRef = { readonly sha256: string; readonly bbox: PixelBox };
type Target = { readonly index: number; readonly bbox: PixelBox; readonly result: string };
export type PaperImage = NonNullable<Extract<Awaited<ReturnType<typeof readDocumentImage>>, { kind: 'available' }>['image']>;

const limits = { maxInputPixels: 64_000_000, maxCropBytes: 6 * 1024 * 1024 };

/** Coordinate space is always the encoded pixels of the retained image. */
export async function resolvePaperCrop(original: PaperOriginal, ref: CropRef): Promise<PaperImage | undefined> {
  if (original.sha256 !== ref.sha256 || digest(original.bytes) !== ref.sha256) return;
  return cropImage(original, ref.bbox);
}

async function cropImage(original: PaperOriginal, [left, top, right, bottom]: PixelBox): Promise<PaperImage | undefined> {
  if (![left, top, right, bottom].every(Number.isSafeInteger) || left < 0 || top < 0 || right <= left || bottom <= top) return;
  const decoded = await readDocumentImage(original.bytes, original.mediaType,
    { left, top, width: right - left, height: bottom - top }, limits);
  if (decoded.kind === 'available') return decoded.image;
  return undefined;
}

export function pagePixelBox(value: PixelBox, [left, top, right, bottom]: PixelBox): PixelBox {
  return [
    left + Math.floor(value[0] * (right - left) / 1000),
    top + Math.floor(value[1] * (bottom - top) / 1000),
    left + Math.ceil(value[2] * (right - left) / 1000),
    top + Math.ceil(value[3] * (bottom - top) / 1000),
  ];
}

async function inspectPage(original: PaperOriginal) {
  const decoded = await readDocumentImage(original.bytes, original.mediaType, undefined, limits);
  if (decoded.kind !== 'available') return;
  const { width, height } = decoded;
  const preview = sharp(original.bytes, { limitInputPixels: limits.maxInputPixels })
    .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true });
  return { width, height, image: await blurryPaperPreview(preview, { width, height }) ? undefined : {
    mediaType: 'image/png' as const, data: (await preview.png().toBuffer()).toString('base64'),
  } };
}

export function paperImageIsBlurry(bytes: Buffer, original: Page) {
  const preview = sharp(bytes, { limitInputPixels: limits.maxInputPixels })
    .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true });
  return blurryPaperPreview(preview, original);
}

async function blurryPaperPreview(preview: ReturnType<typeof sharp>, original: Page) {
  if (original.width < 160 || original.height < 160) return true;
  const { data, info } = await preview.clone().flatten({ background: '#fff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  let sharpEdges = 0;
  for (let y = 1; y < info.height - 1; y++) {
    for (let x = 1; x < info.width - 1; x++) {
      const i = y * info.width + x;
      const center = data[i] ?? 0;
      const neighbors = (data[i - 1] ?? 0) + (data[i + 1] ?? 0) +
        (data[i - info.width] ?? 0) + (data[i + info.width] ?? 0);
      if (Math.abs(4 * center - neighbors) >= 24) sharpEdges++;
    }
  }
  return sharpEdges * 1000 < data.length;
}

export async function extractPaperPage<TargetItem extends Target, Question>(original: PaperOriginal, stages: {
  readonly segment: (image: PaperImage, page: Page) => Promise<readonly TargetItem[]>;
  readonly refine: (image: PaperImage, target: TargetItem, page: Page) => Promise<Question | undefined>;
}) {
  if (digest(original.bytes) !== original.sha256) return;
  const inspected = await inspectPage(original);
  if (!inspected) return;
  const { width, height, image } = inspected;
  const page = { width, height };
  if (!image) return { ...page, state: 'blurred' as const, items: [], questions: [] };
  const items = await stages.segment(image, page);
  const questions = await refinePaperPage(original, items, (crop, item) => stages.refine(crop, item, page));
  return { ...page, state: 'ready' as const, items, questions };
}

export async function refinePaperPage<TargetItem extends Target, Question>(original: PaperOriginal,
  items: readonly TargetItem[], refine: (image: PaperImage, target: TargetItem) => Promise<Question | undefined>) {
  if (digest(original.bytes) !== original.sha256) return [];
  const questions: Question[] = [];
  // A stable order makes the per-page budget independent of model output order.
  const targets = items.filter(item => item.result === 'incorrect').toSorted((a, b) => a.index - b.index).slice(0, 3);
  for (const item of targets) {
    const crop = await cropImage(original, item.bbox);
    if (!crop) continue;
    const question = await refine(crop, item);
    if (question !== undefined) questions.push(question);
  }
  return questions;
}
