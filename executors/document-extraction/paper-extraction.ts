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
  const { width, height } = info;
  const scores: number[] = [];
  for (let top = 2; top < height - 2; top += 40) for (let left = 2; left < width - 2; left += 40) {
    // Both axes must resolve edges. Motion can preserve the perpendicular edges alone.
    const horizontal = gradientScore(data, width, height, left, top, 1, width);
    const vertical = gradientScore(data, width, height, left, top, width, 1);
    // Long straight edges have no focus information along their length. Only
    // two-axis patches (e.g. the ends of a bar) may vote. No votes fails closed.
    if (horizontal.strong + vertical.strong < 8 ||
        horizontal.score === undefined || vertical.score === undefined) continue;
    scores.push(Math.min(horizontal.score, vertical.score));
  }
  scores.sort((a, b) => a - b);
  return !scores.length || scores[Math.floor(scores.length / 2)]! < 1;
}

function gradientScore(data: Buffer, width: number, height: number, left: number, top: number,
  step: number, across: number) {
  // Median across the stroke rejects impulse noise without smoothing the edge along the gradient.
  function sample(i: number) {
    const a = data[i - across]!, b = data[i]!, c = data[i + across]!;
    return Math.max(Math.min(a, b), Math.min(c, Math.max(a, b)));
  }
  let count = 0, strong = 0, fine = 0, coarse = 0;
  for (let y = top; y < Math.min(height - 2, top + 40); y++) {
    for (let x = left; x < Math.min(width - 2, left + 40); x++) {
      const i = y * width + x;
      const gradient = sample(i + step) - sample(i);
      const wide = sample(i + 2 * step) - sample(i - step);
      const contrast = Math.max(Math.abs(gradient), Math.abs(wide));
      if (contrast < 8) continue;
      if (contrast >= 36) strong++;
      count++;
      fine += gradient * gradient;
      coarse += wide * wide;
    }
  }
  // A sharp step has 1/3 of its three-pixel energy at one pixel, a ramp only 1/9.
  // Require both relative sharpness and enough absolute contrast to resolve the stroke.
  return { strong, score: count < 16 ? undefined : fine / Math.max(0.17 * coarse, 28 ** 2 * count) };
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
