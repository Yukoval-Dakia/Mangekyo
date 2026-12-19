import sharp from 'sharp';
import { expect, it } from 'vitest';
import { extractPaperPage, paperImageIsBlurry, resolvePaperCrop } from './paper-extraction.ts';
import { confirmPaperLosses, maskRedPaperInk } from './paper-ink.ts';
import { digest } from './original.ts';

function original(bytes: Buffer) {
  return { bytes, sha256: digest(bytes), mediaType: 'image/png' };
}

async function stripedPage() {
  const width = 400, height = 240;
  const data = Buffer.alloc(width * height * 3, 255);
  for (let row = 0; row < height; row += 10) {
    data.fill(0, row * width * 3, (row + 3) * width * 3);
  }
  data.set([230, 20, 10, 230, 20, 10, 230, 20, 10], (55 * width + 63) * 3);
  return original(await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer());
}

it('rejects a flat indistinct frame before either visual stage', async () => {
  const bytes = await sharp({ create: { width: 400, height: 240, channels: 3, background: '#eee' } }).png().toBuffer();
  const result = await extractPaperPage(original(bytes), {
    async segment() { throw new Error('indistinct frame reached the model'); },
    async refine() { throw new Error('indistinct frame reached refinement'); },
  });
  expect(result).toMatchObject({ state: 'blurred', items: [], questions: [] });
});

it('masks a small red tick while keeping the black stroke and original crop pixels', async () => {
  const page = await stripedPage();
  const bbox = [60, 48, 80, 60] as const;
  const crop = await resolvePaperCrop(page, { sha256: page.sha256, bbox });
  if (!crop) throw new Error('crop did not resolve');
  const mask = await maskRedPaperInk(crop, bbox);
  const pixel = async (image: typeof crop, x: number, y: number) => {
    const { data, info } = await sharp(Buffer.from(image.data, 'base64')).raw().toBuffer({ resolveWithObject: true });
    const offset = ((y - bbox[1]) * info.width + x - bbox[0]) * info.channels;
    return Array.from(data.subarray(offset, offset + 3));
  };
  expect(await pixel(mask.image, 63, 55)).toEqual([255, 255, 255]);
  expect(await pixel(mask.image, 63, 51)).toEqual([0, 0, 0]);
  const annotation = { ...crop, data: mask.annotationUrl!.split(',')[1]! };
  expect(await pixel(annotation, 63, 51)).toEqual([255, 255, 255]);
  expect(await pixel(annotation, 63, 55)).toEqual([255, 0, 0]);
  expect(await pixel(crop, 63, 55)).toEqual([230, 20, 10]);
  expect(mask.redOnlyAt(bbox)).toBe(false);
  expect(mask.redOnlyAt([62, 54, 67, 57])).toBe(true);
});

it('preserves blue handwriting beside red in the same crop', async () => {
  const bytes = await sharp(Buffer.from([0, 55, 204, 206, 0, 0]),
    { raw: { width: 2, height: 1, channels: 3 } }).png().toBuffer();
  const crop = [10, 20, 12, 21] as const;
  const result = await maskRedPaperInk({ data: bytes.toString('base64'), mediaType: 'image/png' }, crop);
  expect(result.redOnlyAt(crop)).toBe(false);
  expect(result.redOnlyAt([11, 20, 12, 21])).toBe(true);
  expect(await sharp(Buffer.from(result.image.data, 'base64')).raw().toBuffer())
    .toEqual(Buffer.from([0, 55, 204, 255, 255, 255]));
});

it('rejects warm paper, shadow, folds, pencil, blue strokes and disconnected red speckles', async () => {
  const width = 128, height = 96;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const light = (0.5 + x / 256) * (y === 30 ? 0.4 : 1);
    const color = y === 40 ? [32, 44, 128] : y === 50 ? [93, 93, 93] : [255, 184, 127];
    data.set(color.map(c => Math.round(c * light)), (y * width + x) * 3);
  }
  for (let x = 2; x < width; x += 5) data.set([206, 21, 31], (70 * width + x) * 3);
  const bytes = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const bbox = [0, 0, width, height] as const;
  const mask = await maskRedPaperInk({ data: bytes.toString('base64'), mediaType: 'image/png' }, bbox);
  expect(mask.annotationUrl).toBeUndefined();
  const item = { index: 1, observedLoss: { points: 2, bbox } };
  expect(await confirmPaperLosses(bytes, [item])).toEqual([{ index: 1 }]);
});

it('keeps faint and dim red strokes across block boundaries but never borrows evidence outside a box', async () => {
  const width = 128, height = 64;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const mark = Math.abs(x % 64 - 32) <= 6 && y === x % 64;
    const pen = x < 64 ? [249, 223, 228] : [59, 22, 16];
    data.set(mark ? pen : x < 64 ? [250, 248, 250] : [86, 76, 67], (y * width + x) * 3);
  }
  const bytes = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const boxes = [[24, 24, 41, 41], [88, 24, 105, 41], [37, 37, 60, 51], [-1, 20, 40, 40]] as const;
  const items = boxes.map((bbox, index) => ({ index, observedLoss: { points: 2, bbox } }));
  const result = await confirmPaperLosses(bytes, items);
  expect(result).toEqual([items[0], items[1], { index: 2 }, { index: 3 }]);
  const mask = await maskRedPaperInk({ data: bytes.toString('base64'), mediaType: 'image/png' }, [0, 0, width, height]);
  expect(boxes.slice(0, 2).map(mask.redOnlyAt)).toEqual([true, true]);
});

it('admits sparse sharp writing and rejects defocus and horizontal camera motion', async () => {
  const size = { width: 900, height: 700 };
  const data = Buffer.alloc(size.width * size.height * 3, 255);
  for (let y = 301; y < 327; y++) for (let x = 411; x < 430; x++) {
    const i = (y * size.width + x) * 3;
    if (x < 414 || x >= 427 || (y >= 312 && y < 315)) data.fill(25, i, i + 3);
  }
  const page = sharp(data, { raw: { ...size, channels: 3 } });
  const blurry = async (image: typeof page) => paperImageIsBlurry(await image.png().toBuffer(), size);
  expect(await blurry(page.clone())).toBe(false);
  expect(await blurry(page.clone().blur(2))).toBe(true);
  const kernel = Array.from({ length: 45 }, (_, i) => Number(i >= 15 && i < 30));
  expect(await blurry(page.clone().convolve({ width: 15, height: 3, kernel }))).toBe(true);
});
