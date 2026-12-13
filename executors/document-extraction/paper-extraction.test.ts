import sharp from 'sharp';
import { expect, it } from 'vitest';
import { extractPaperPage, pagePixelBox, resolvePaperCrop } from './paper-extraction.ts';
import { maskRedPaperInk } from './paper-ink.ts';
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

it('limits lossless refinement to the first three wrong items in page order', async () => {
  const page = await stripedPage();
  const result = await extractPaperPage(page, {
    async segment() {
      return Array.from({ length: 125 }, (_, i) => 125 - i).map(index => ({
        index, result: index < 122 ? 'correct' : 'incorrect',
        bbox: [60, 52, 80, 60] as const,
      }));
    },
    async refine(image, item) {
      const { data, info } = await sharp(Buffer.from(image.data, 'base64')).raw().toBuffer({ resolveWithObject: true });
      const pixel = (3 * info.width + 3) * info.channels;
      return { index: item.index, width: info.width, height: info.height, rgb: Array.from(data.subarray(pixel, pixel + 3)) };
    },
  });
  expect(result?.items).toHaveLength(125);
  expect(result?.questions).toEqual([122, 123, 124].map(index => ({ index, width: 20, height: 8, rgb: [230, 20, 10] })));
});

it('rejects a flat indistinct frame before either visual stage', async () => {
  const bytes = await sharp({ create: { width: 400, height: 240, channels: 3, background: '#eee' } }).png().toBuffer();
  const result = await extractPaperPage(original(bytes), {
    async segment() { throw new Error('indistinct frame reached the model'); },
    async refine() { throw new Error('indistinct frame reached refinement'); },
  });
  expect(result).toMatchObject({ state: 'blurred', items: [], questions: [] });
});

it('uses the original digest and resolves crop pixels in the page space', async () => {
  const page = await stripedPage();
  const bbox = pagePixelBox([150, 200, 200, 300], [0, 0, 400, 240]);
  const crop = await resolvePaperCrop(page, { sha256: page.sha256, bbox });
  if (!crop) throw new Error('crop did not resolve');
  expect(await sharp(Buffer.from(crop.data, 'base64')).metadata()).toMatchObject({ width: 20, height: 24, format: 'png' });
  expect(await resolvePaperCrop(page, { sha256: '0'.repeat(64), bbox })).toBeUndefined();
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
