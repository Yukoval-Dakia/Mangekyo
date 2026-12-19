import sharp from 'sharp';
import { expect, it } from 'vitest';
import { classifyPaperInk, hasRedStroke, redInk } from './paper-pixels.ts';

const white = [255, 255, 255];
const pen = [220, 40, 40];

function stripe(paper: number[], color: number[], thickness: number, offset?: number) {
  const width = 160, height = 160;
  const data = Buffer.alloc(width * height * 3, Buffer.from(paper));
  const left = offset ?? (width - thickness) / 2;
  for (let y = 0; y < height; y++) {
    const i = (y * width + left) * 3;
    data.fill(Buffer.from(color), i, i + thickness * 3);
  }
  return { width, height, data };
}

it.each([
  { paper: [255, 0, 0], glare: 10 }, { paper: [255, 0, 0], glare: 16 },
  { paper: pen, glare: 12 }, { paper: [255, 225, 215], glare: 16 }, { paper: [255, 228, 220], glare: 16 },
])('rejects a $glare px white highlight as the paper reference on $paper', async ({ paper, glare }) => {
  for (const offset of [undefined, 1]) {
    const { width, height, data } = stripe(paper, white, glare, offset);
    const jpeg = await sharp(data, { raw: { width, height, channels: 3 } }).jpeg({ quality: 40 }).toBuffer();
    for (const pixels of [data, await sharp(jpeg).raw().toBuffer()]) {
      const page = { width, height, data: pixels };
      const ink = classifyPaperInk(page, 3, false);
      expect(ink.includes(redInk)).toBe(false);
      expect(hasRedStroke(page, [0, 0, width, height], p => ink[p] === redInk)).toBe(false);
    }
  }
});

it.each([40, 96])('retains all %i px of a broad correction on white, gray and tinted paper', thickness => {
  for (const paper of [white, [210, 210, 210], [255, 225, 215], [255, 194, 128]]) {
    const page = stripe(paper, pen, thickness);
    const ink = classifyPaperInk(page, 3, false);
    expect(ink.filter(p => p === redInk)).toHaveLength(thickness * page.height);
    expect(hasRedStroke(page, [64, 40, 96, 120], p => ink[p] === redInk)).toBe(true);
  }
});

it('does not turn the edge of a small blob into a short line by cropping it', () => {
  const page = stripe(white, white, 0);
  for (let y = 10; y < 14; y++) for (let x = 10; x < 14; x++) page.data.set(pen, (y * page.width + x) * 3);
  const ink = classifyPaperInk(page, 3, false);
  const red = (p: number) => ink[p] === redInk;
  expect(hasRedStroke(page, [8, 13, 16, 16], red)).toBe(false);
  expect(hasRedStroke(page, [8, 8, 11, 16], red)).toBe(false);
});

it.each([40, 70, 75, 80])('rejects 2×2 dots at every JPEG 4:2:0 block offset at quality %i', async quality => {
  // A 16×16 region covers all luma and subsampled chroma phases. Keep dots in separate blocks.
  const width = 48 * 16, height = width;
  const positions = Array.from({ length: 16 }, (_, offset) => 48 * offset + 16 + offset);
  for (const paper of [white, [245, 240, 235]]) for (const color of [[242, 25, 22], [255, 0, 0]]) {
    const pixels = Buffer.alloc(width * height * 3, Buffer.from(paper));
    for (const y of positions) for (const x of positions) {
      for (const row of [y, y + 1]) pixels.set([...color, ...color], (row * width + x) * 3);
    }
    const bytes = await sharp(pixels, { raw: { width, height, channels: 3 } })
      .jpeg({ quality, chromaSubsampling: '4:2:0' }).toBuffer();
    const page = { width, height, data: await sharp(bytes).raw().toBuffer() };
    const ink = classifyPaperInk(page, 3, false);
    const red = (p: number) => ink[p] === redInk;
    for (const y of positions) for (const x of positions) {
      const left = x - 8, top = y - 8, right = x + 10, bottom = y + 10;
      expect(hasRedStroke(page, [left, top, right, bottom], red)).toBe(false);
      for (let i = -4; i <= 6; i++) {
        const clipped = hasRedStroke(page, [x + i, top, right, bottom], red) ||
          hasRedStroke(page, [left, y + i, right, bottom], red) ||
          hasRedStroke(page, [left, top, x + i, bottom], red) ||
          hasRedStroke(page, [left, top, right, y + i], red);
        if (clipped) throw new Error(`False mark on ${paper} with ${color} at (${x}, ${y}), cut ${i}`);
      }
    }
  }
});
