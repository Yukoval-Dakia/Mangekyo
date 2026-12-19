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
  const boxes = [
    [24, 24, 41, 41], [88, 24, 105, 41], [37, 37, 60, 51], [-1, 20, 40, 40], [30, 30, 34, 34],
  ] as const;
  const items = boxes.map((bbox, index) => ({ index, observedLoss: { points: 2, bbox } }));
  const result = await confirmPaperLosses(bytes, items);
  expect(result).toEqual([items[0], items[1], { index: 2 }, { index: 3 }, items[4]]);
  const mask = await maskRedPaperInk({ data: bytes.toString('base64'), mediaType: 'image/png' }, [0, 0, width, height]);
  expect(boxes.slice(0, 2).map(mask.redOnlyAt)).toEqual([true, true]);
});

it.each([
  { width: 160, height: 160, shape: 'stripe' },
  { width: 640, height: 480, shape: 'spot' },
  { width: 16, height: 16, shape: 'solid red' },
])('never infers ink from glare or missing paper evidence ($shape)', async ({ width, height, shape }) => {
  const paper = shape === 'solid red' ? [255, 0, 0] : [255, 235, 225];
  const data = Buffer.alloc(width * height * 3, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (shape === 'stripe' && x >= 72 && x < 88) continue;
    if (shape === 'spot' && (x - 320) ** 2 + (y - 240) ** 2 <= 30 ** 2) continue;
    data.set(paper, (y * width + x) * 3);
  }
  const bbox = [0, 0, width, height] as const;
  const page = sharp(data, { raw: { width, height, channels: 3 } });
  for (const mediaType of ['image/png', 'image/jpeg'] as const) {
    const encoded = mediaType === 'image/png' ? page.clone().png() : page.clone().jpeg({ quality: 85 });
    const bytes = await encoded.toBuffer();
    const item = { index: 1, observedLoss: { points: 2, bbox } };
    expect(await confirmPaperLosses(bytes, [item])).toEqual([{ index: 1 }]);
    const source = { ...original(bytes), mediaType };
    const crop = await resolvePaperCrop(source, { sha256: source.sha256, bbox });
    if (!crop) throw new Error('crop did not resolve');
    const mask = await maskRedPaperInk(crop, bbox);
    expect(mask.annotationUrl).toBeUndefined();
  }
});

it.each([40, 96])('masks and confirms the center of a %ipx wide red stroke', async thickness => {
  const width = 160, height = 160;
  const data = Buffer.alloc(width * height * 3, 255);
  for (let y = 0; y < height; y++) {
    const start = (y * width + (width - thickness) / 2) * 3;
    data.fill(Buffer.from([220, 40, 40]), start, start + thickness * 3);
  }
  const bytes = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const bbox = [64, 40, 96, 120] as const;
  const item = { index: 1, observedLoss: { points: 2, bbox } };
  expect(await confirmPaperLosses(bytes, [item])).toEqual([item]);
  const image = { data: bytes.toString('base64'), mediaType: 'image/png' } as const;
  const mask = await maskRedPaperInk(image, [0, 0, width, height]);
  expect(mask.redOnlyAt(bbox)).toBe(true);
  const pixels = await sharp(Buffer.from(mask.image.data, 'base64')).raw().toBuffer();
  expect(pixels.every(value => value === 255)).toBe(true);
});

it.each([40, 80])('rejects chroma bleed around disconnected 2×2 dots in JPEG q%i', async quality => {
  const width = 640, height = 480;
  const data = Buffer.alloc(width * height * 3, 255);
  for (let y = 0; y < height; y += 16) for (let x = 0; x < width; x += 16) {
    for (const row of [y, y + 1]) data.set([242, 25, 22, 242, 25, 22], (row * width + x) * 3);
  }
  const bytes = await sharp(data, { raw: { width, height, channels: 3 } })
    .jpeg({ quality, chromaSubsampling: '4:2:0' }).toBuffer();
  const bbox = [300, 224, 340, 256] as const;
  const item = { index: 1, observedLoss: { points: 2, bbox } };
  expect(await confirmPaperLosses(bytes, [item])).toEqual([{ index: 1 }]);
});

it.each(['horizontal', 'vertical'])('rejects a page of %s rules with or without horizontal motion', async axis => {
  const width = 900, height = 700;
  const data = Buffer.alloc(width * height, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if ((axis === 'horizontal' ? y : x) % 20 < 2) data[y * width + x] = 0;
  }
  const page = sharp(data, { raw: { width, height, channels: 1 } });
  const kernel = Array.from({ length: 63 }, (_, i) => Number(i >= 21 && i < 42));
  const moving = page.clone().convolve({ width: 21, height: 3, kernel });
  for (const image of [page, moving]) {
    expect(await paperImageIsBlurry(await image.png().toBuffer(), { width, height })).toBe(true);
  }
});

it('uses the ends of long finite bars to distinguish sharp writing from directional blur', async () => {
  const size = { width: 300, height: 200 };
  const data = Buffer.alloc(size.width * size.height, 255);
  for (const y of [30, 70]) for (let row = y; row < y + 20; row++) {
    data.fill(0, row * size.width + 20, row * size.width + 240);
  }
  const page = sharp(data, { raw: { ...size, channels: 1 } });
  expect(await paperImageIsBlurry(await page.png().toBuffer(), size)).toBe(false);
  for (const width of [3, 21]) {
    const kernel = Array.from({ length: 63 }, (_, i) => Number(width === 3 ? i % 3 === 1 : i >= 21 && i < 42));
    const moving = page.clone().convolve({ width, height: 63 / width, kernel });
    expect(await paperImageIsBlurry(await moving.png().toBuffer(), size)).toBe(true);
  }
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
