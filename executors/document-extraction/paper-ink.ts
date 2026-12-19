import sharp from 'sharp';
import type { PaperImage, PixelBox } from './paper-extraction.ts';
import { classifyPaperInk, darkInk, hasRedStroke, redInk } from './paper-pixels.ts';

async function readInk(bytes: Buffer, includeDark = false) {
  const { data, info } = await sharp(bytes, { limitInputPixels: 64_000_000 })
    .flatten({ background: '#fff' }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const page = { data, width: info.width, height: info.height };
  return { ...page, ink: classifyPaperInk(page, 3, includeDark) };
}

export async function confirmPaperLosses<T extends { readonly index: number; readonly observedLoss?: { readonly points: number; readonly bbox?: PixelBox } }>(
  bytes: Buffer, items: readonly T[],
) {
  if (!items.some(item => item.observedLoss)) return items;
  const page = await readInk(bytes);
  return items.map(item => {
    if (!item.observedLoss) return item;
    const { bbox } = item.observedLoss;
    if (bbox && hasRedStroke(page, bbox, p => page.ink[p] === redInk)) return item;
    const clean: { -readonly [K in keyof T]: T[K] } = { ...item };
    delete clean.observedLoss;
    return clean;
  });
}

export async function firstPassImage(bytes: Buffer) {
  const { data, ink, width, height } = await readInk(bytes, true);
  if (!ink.includes(redInk)) return;
  for (let p = 0; p < ink.length; p++) {
    if (ink[p] === redInk) data.fill(255, p * 3, p * 3 + 3);
  }
  const masked = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  return { masked, ink, width, height };
}

/** Evidence crops still resolve to the original. */
export async function maskRedPaperInk(image: PaperImage, [originX, originY]: PixelBox) {
  const separated = await firstPassImage(Buffer.from(image.data, 'base64'));
  if (!separated) return { image, redOnlyAt: () => false, annotationUrl: undefined };
  const { masked, ink, width, height } = separated;
  const data = Buffer.alloc(width * height * 3, 255);
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] === redInk) data.fill(0, i * 3 + 1, i * 3 + 3);
  }
  const annotation = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const redOnlyAt = ([left, top, right, bottom]: PixelBox) => {
    let red = false;
    for (let y = Math.max(0, top - originY); y < Math.min(height, bottom - originY); y++) {
      for (let x = Math.max(0, left - originX); x < Math.min(width, right - originX); x++) {
        const pixel = ink[y * width + x];
        if (pixel === darkInk) return false;
        if (pixel === redInk) red = true;
      }
    }
    return red;
  };
  return {
    image: { mediaType: 'image/png' as const, data: masked.toString('base64') }, redOnlyAt,
    annotationUrl: `data:image/png;base64,${annotation.toString('base64')}`,
  };
}
