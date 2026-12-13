import sharp from 'sharp';
import type { PaperImage, PixelBox } from './paper-extraction.ts';

const redInk = 1;
const darkInk = 2;
const isRed = (r: number, g: number, b: number) => r > 65 && r > g + 35 && r > b + 25;

export async function confirmPaperLosses<T extends { readonly index: number; readonly observedLoss?: { readonly points: number; readonly bbox?: PixelBox } }>(
  bytes: Buffer, items: readonly T[],
) {
  if (!items.some(item => item.observedLoss)) return items;
  const { data, info } = await sharp(bytes, { limitInputPixels: 64_000_000 })
    .flatten({ background: '#fff' }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return items.map(item => {
    if (!item.observedLoss) return item;
    const [left, top, right, bottom] = item.observedLoss.bbox ?? [0, 0, 0, 0];
    let redPixels = 0;
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const i = (y * info.width + x) * info.channels;
        if (isRed(data[i]!, data[i + 1]!, data[i + 2]!) && ++redPixels >= 9) return item;
      }
    }
    const clean: { -readonly [K in keyof T]: T[K] } = { ...item };
    delete clean.observedLoss;
    return clean;
  });
}

export async function firstPassImage(bytes: Buffer, classify = false) {
  const { data, info: { width, height } } = await sharp(bytes, { limitInputPixels: 64_000_000 })
    .flatten({ background: '#ffffff' }).toColourspace('srgb').removeAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const ink = Buffer.alloc(classify ? width * height : 0);
  let hasRed = false;
  for (let position = 0; position < width * height; position++) {
    const offset = position * 3;
    const red = data[offset] ?? 255;
    const green = data[offset + 1] ?? 255;
    const blue = data[offset + 2] ?? 255;
    if (isRed(red, green, blue)) {
      if (classify) ink[position] = redInk;
      data.fill(255, offset, offset + 3);
      hasRed = true;
    } else if (classify && 0.2126 * red + 0.7152 * green + 0.0722 * blue < 175) {
      ink[position] = darkInk;
    }
  }
  if (!hasRed) return;
  const masked = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  return { masked, ink, width, height };
}

/** Evidence crops still resolve to the original. */
export async function maskRedPaperInk(image: PaperImage, [originX, originY]: PixelBox) {
  const separated = await firstPassImage(Buffer.from(image.data, 'base64'), true);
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
