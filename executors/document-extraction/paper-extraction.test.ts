import sharp from 'sharp';
import { expect, it } from 'vitest';
import { extractPaperPage, paperImageIsBlurry, resolvePaperCrop } from './paper-extraction.ts';
import { confirmPaperLosses, maskRedPaperInk } from './paper-ink.ts';
import { digest } from './original.ts';

type BBox = readonly [number, number, number, number];
const original = (bytes: Buffer, mediaType = 'image/png') => ({ bytes, sha256: digest(bytes), mediaType });
const rawSharp = (data: Buffer, width: number, height: number, channels: 1 | 3 = 3) =>
  sharp(data, { raw: { width, height, channels } });
const pngOf = (data: Buffer, width: number, height: number, channels: 1 | 3 = 3) =>
  rawSharp(data, width, height, channels).png().toBuffer();
const pngInput = (bytes: Buffer) => ({ data: bytes.toString('base64'), mediaType: 'image/png' as const });
const lossItem = (bbox: BBox, index = 1) => ({ index, observedLoss: { points: 2, bbox } });
const isBlurry = async (image: ReturnType<typeof sharp>, size: { width: number; height: number }) =>
  paperImageIsBlurry(await image.png().toBuffer(), size);

async function stripedPage() {
  const [width, height] = [400, 240];
  const data = Buffer.alloc(width * height * 3, 255);
  for (let row = 0; row < height; row += 10) data.fill(0, row * width * 3, (row + 3) * width * 3);
  data.set([230, 20, 10, 230, 20, 10, 230, 20, 10], (55 * width + 63) * 3);
  return original(await pngOf(data, width, height));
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
  const bbox: BBox = [60, 48, 80, 60];
  const crop = await resolvePaperCrop(page, { sha256: page.sha256, bbox });
  if (!crop) throw new Error('crop did not resolve');
  const mask = await maskRedPaperInk(crop, bbox);
  const pixel = async (image: typeof crop, x: number, y: number) => {
    const { data, info } = await sharp(Buffer.from(image.data, 'base64')).raw().toBuffer({ resolveWithObject: true });
    const offset = ((y - bbox[1]) * info.width + x - bbox[0]) * info.channels;
    return Array.from(data.subarray(offset, offset + 3));
  };
  const annotation = { ...crop, data: mask.annotationUrl!.split(',')[1]! };
  expect(await Promise.all([
    pixel(mask.image, 63, 55), pixel(mask.image, 63, 51),
    pixel(annotation, 63, 51), pixel(annotation, 63, 55), pixel(crop, 63, 55),
  ])).toEqual([[255, 255, 255], [0, 0, 0], [255, 255, 255], [255, 0, 0], [230, 20, 10]]);
  expect([mask.redOnlyAt(bbox), mask.redOnlyAt([62, 54, 67, 57])]).toEqual([false, true]);
});

it('preserves blue handwriting beside red in the same crop', async () => {
  const bytes = await pngOf(Buffer.from([0, 55, 204, 206, 0, 0]), 2, 1);
  const crop: BBox = [10, 20, 12, 21];
  const result = await maskRedPaperInk(pngInput(bytes), crop);
  expect([result.redOnlyAt(crop), result.redOnlyAt([11, 20, 12, 21])]).toEqual([false, true]);
  expect(await sharp(Buffer.from(result.image.data, 'base64')).raw().toBuffer())
    .toEqual(Buffer.from([0, 55, 204, 255, 255, 255]));
});

it('rejects warm paper, shadow, folds, pencil, blue strokes and disconnected red speckles', async () => {
  const [width, height] = [128, 96];
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const light = (0.5 + x / 256) * (y === 30 ? 0.4 : 1);
    const color = y === 40 ? [32, 44, 128] : y === 50 ? [93, 93, 93] : [255, 184, 127];
    data.set(color.map(c => Math.round(c * light)), (y * width + x) * 3);
  }
  for (let x = 2; x < width; x += 5) data.set([206, 21, 31], (70 * width + x) * 3);
  const bytes = await pngOf(data, width, height);
  const bbox: BBox = [0, 0, width, height];
  expect([
    (await maskRedPaperInk(pngInput(bytes), bbox)).annotationUrl, await confirmPaperLosses(bytes, [lossItem(bbox)]),
  ]).toEqual([undefined, [{ index: 1 }]]);
});

it('keeps faint and dim red strokes across block boundaries but never borrows evidence outside a box', async () => {
  const [width, height] = [128, 64];
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const mark = Math.abs(x % 64 - 32) <= 6 && y === x % 64;
    const pen = x < 64 ? [249, 223, 228] : [59, 22, 16];
    data.set(mark ? pen : x < 64 ? [250, 248, 250] : [86, 76, 67], (y * width + x) * 3);
  }
  const bytes = await pngOf(data, width, height);
  const boxes: readonly BBox[] = [
    [24, 24, 41, 41], [88, 24, 105, 41], [37, 37, 60, 51], [-1, 20, 40, 40], [30, 30, 34, 34],
  ];
  const items = boxes.map((bbox, index) => lossItem(bbox, index));
  const mask = await maskRedPaperInk(pngInput(bytes), [0, 0, width, height]);
  expect([await confirmPaperLosses(bytes, items), boxes.slice(0, 2).map(mask.redOnlyAt)])
    .toEqual([[items[0], items[1], { index: 2 }, { index: 3 }, items[4]], [true, true]]);
});

it.each([
  { width: 160, height: 160, shape: 'stripe' }, { width: 640, height: 480, shape: 'spot' },
  { width: 16, height: 16, shape: 'solid red' },
])('never infers ink from glare or missing paper evidence ($shape)', async ({ width, height, shape }) => {
  const paper = shape === 'solid red' ? [255, 0, 0] : [255, 235, 225];
  const data = Buffer.alloc(width * height * 3, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (shape === 'stripe' && x >= 72 && x < 88) continue;
    if (shape === 'spot' && (x - 320) ** 2 + (y - 240) ** 2 <= 30 ** 2) continue;
    data.set(paper, (y * width + x) * 3);
  }
  const bbox: BBox = [0, 0, width, height], page = rawSharp(data, width, height);
  for (const mediaType of ['image/png', 'image/jpeg'] as const) {
    const bytes = await (mediaType === 'image/png' ? page.clone().png() : page.clone().jpeg({ quality: 85 })).toBuffer();
    const source = original(bytes, mediaType);
    const crop = await resolvePaperCrop(source, { sha256: source.sha256, bbox });
    if (!crop) throw new Error('crop did not resolve');
    expect([await confirmPaperLosses(bytes, [lossItem(bbox)]), (await maskRedPaperInk(crop, bbox)).annotationUrl])
      .toEqual([[{ index: 1 }], undefined]);
  }
});

it.each([40, 96])('masks and confirms the center of a %ipx wide red stroke', async thickness => {
  const [width, height] = [160, 160], data = Buffer.alloc(width * height * 3, 255);
  for (let y = 0; y < height; y++) {
    const start = (y * width + (width - thickness) / 2) * 3;
    data.fill(Buffer.from([220, 40, 40]), start, start + thickness * 3);
  }
  const bytes = await pngOf(data, width, height), bbox: BBox = [64, 40, 96, 120], item = lossItem(bbox);
  const mask = await maskRedPaperInk(pngInput(bytes), [0, 0, width, height]);
  const raw = await sharp(Buffer.from(mask.image.data, 'base64')).raw().toBuffer();
  expect([await confirmPaperLosses(bytes, [item]), mask.redOnlyAt(bbox), raw.every(v => v === 255)])
    .toEqual([[item], true, true]);
});

it.each([40, 80])('rejects chroma bleed around disconnected 2×2 dots in JPEG q%i', async quality => {
  const [width, height] = [640, 480], data = Buffer.alloc(width * height * 3, 255);
  for (let y = 0; y < height; y += 16) for (let x = 0; x < width; x += 16)
    for (const row of [y, y + 1]) data.set([242, 25, 22, 242, 25, 22], (row * width + x) * 3);
  const bytes = await rawSharp(data, width, height).jpeg({ quality, chromaSubsampling: '4:2:0' }).toBuffer();
  expect(await confirmPaperLosses(bytes, [lossItem([300, 224, 340, 256])])).toEqual([{ index: 1 }]);
});

it.each(['horizontal', 'vertical'])('rejects a page of %s rules with or without horizontal motion', async axis => {
  const size = { width: 900, height: 700 }, data = Buffer.alloc(size.width * size.height, 255);
  for (let y = 0; y < size.height; y++) for (let x = 0; x < size.width; x++)
    if ((axis === 'horizontal' ? y : x) % 20 < 2) data[y * size.width + x] = 0;
  const page = rawSharp(data, size.width, size.height, 1);
  const kernel = Array.from({ length: 63 }, (_, i) => Number(i >= 21 && i < 42));
  for (const image of [page, page.clone().convolve({ width: 21, height: 3, kernel })])
    expect(await isBlurry(image, size)).toBe(true);
});

it('uses the ends of long finite bars to distinguish sharp writing from directional blur', async () => {
  const size = { width: 300, height: 200 }, data = Buffer.alloc(size.width * size.height, 255);
  for (const y of [30, 70]) for (let row = y; row < y + 20; row++)
    data.fill(0, row * size.width + 20, row * size.width + 240);
  const page = rawSharp(data, size.width, size.height, 1);
  expect(await isBlurry(page, size)).toBe(false);
  for (const width of [3, 21]) {
    const kernel = Array.from({ length: 63 }, (_, i) => Number(width === 3 ? i % 3 === 1 : i >= 21 && i < 42));
    expect(await isBlurry(page.clone().convolve({ width, height: 63 / width, kernel }), size)).toBe(true);
  }
});

it('admits sparse sharp writing and rejects defocus and horizontal camera motion', async () => {
  const size = { width: 900, height: 700 }, data = Buffer.alloc(size.width * size.height * 3, 255);
  for (let y = 301; y < 327; y++) for (let x = 411; x < 430; x++) {
    const i = (y * size.width + x) * 3;
    if (x < 414 || x >= 427 || (y >= 312 && y < 315)) data.fill(25, i, i + 3);
  }
  const page = rawSharp(data, size.width, size.height);
  const kernel = Array.from({ length: 45 }, (_, i) => Number(i >= 15 && i < 30));
  expect([
    await isBlurry(page.clone(), size), await isBlurry(page.clone().blur(2), size),
    await isBlurry(page.clone().convolve({ width: 15, height: 3, kernel }), size),
  ]).toEqual([false, true, true]);
});
