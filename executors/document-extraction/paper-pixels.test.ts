import sharp from 'sharp';
import { expect, it } from 'vitest';
import { classifyPaperInk, hasRedStroke, redInk } from './paper-pixels.ts';

const white = [255, 255, 255], pen = [220, 40, 40];
const redAt = (page: { width: number; height: number; data: Buffer }) => {
  const ink = classifyPaperInk(page, 3, false);
  return { ink, red: (p: number) => ink[p] === redInk };
};

function stripe(paper: number[], color: number[], thickness: number, offset?: number) {
  const width = 160, height = 160, data = Buffer.alloc(width * height * 3, Buffer.from(paper));
  const left = offset ?? (width - thickness) / 2;
  for (let y = 0; y < height; y++) {
    data.fill(Buffer.from(color), (y * width + left) * 3, (y * width + left + thickness) * 3);
  }
  return { width, height, data };
}

async function expectNoRedRawAndJpeg({ width, height, data }: ReturnType<typeof stripe>, quality: number) {
  const jpeg = await sharp(data, { raw: { width, height, channels: 3 } }).jpeg({ quality }).toBuffer();
  for (const pixels of [data, await sharp(jpeg).raw().toBuffer()]) {
    const page = { width, height, data: pixels }, { ink, red } = redAt(page);
    expect([ink.includes(redInk), hasRedStroke(page, [0, 0, width, height], red)]).toEqual([false, false]);
  }
}

it.each([
  { paper: [255, 0, 0], glare: 10 }, { paper: [255, 0, 0], glare: 16 },
  { paper: [255, 0, 0], glare: 82 }, { paper: [255, 0, 0], glare: 146 },
  { paper: pen, glare: 12 }, { paper: [255, 225, 215], glare: 16 }, { paper: [255, 228, 220], glare: 16 },
])('rejects a $glare px white highlight as the paper reference on $paper', async ({ paper, glare }) => {
  for (const offset of [undefined, 1]) await expectNoRedRawAndJpeg(stripe(paper, white, glare, offset), 40);
});

it.each([{ paper: [255, 0, 0], cx: 26, cy: 26 }, { paper: [255, 225, 215], cx: 22, cy: 10 }])(
  'rejects a near-white spot on $paper at ($cx, $cy)', async ({ paper, cx, cy }) => {
    const page = stripe(paper, white, 0);
    for (let y = 0; y < page.height; y++) for (let x = 0; x < page.width; x++)
      if ((x - cx) ** 2 + (y - cy) ** 2 <= 18 ** 2) page.data.set([250, 250, 250], (y * page.width + x) * 3);
    await expectNoRedRawAndJpeg(page, 80);
  },
);

it.each([40, 96])('retains all %i px of a broad correction on white, gray and tinted paper', thickness => {
  for (const paper of [white, [210, 210, 210], [255, 225, 215], [255, 194, 128]]) {
    const page = stripe(paper, pen, thickness), { ink, red } = redAt(page);
    expect([ink.filter(p => p === redInk).length, hasRedStroke(page, [64, 40, 96, 120], red)])
      .toEqual([thickness * page.height, true]);
  }
});

it('does not turn the edge of a small blob into a short line by cropping it', () => {
  const page = stripe(white, white, 0);
  for (let y = 10; y < 14; y++) for (let x = 10; x < 14; x++) page.data.set(pen, (y * page.width + x) * 3);
  const { red } = redAt(page);
  expect([hasRedStroke(page, [8, 13, 16, 16], red), hasRedStroke(page, [8, 8, 11, 16], red)]).toEqual([false, false]);
});

it.each([
  { width: 96, height: 64, paper: white, length: 6, thickness: 1, dy: 0 },
  { width: 120, height: 80, paper: [210, 210, 210], length: 10, thickness: 1, dy: 1 },
  { width: 96, height: 64, paper: white, length: 4, thickness: 2, dy: 0 },
  { width: 120, height: 80, paper: white, length: 5, thickness: 2, dy: 0 },
])('confirms a short $length × $thickness correction', async ({ width, height, paper, length, thickness, dy }) => {
  const pixels = Buffer.alloc(width * height * 3, Buffer.from(paper));
  for (let i = 0; i < length; i++) for (let j = 0; j < thickness; j++)
    pixels.set(pen, ((20 + dy * i + j) * width + 20 + i) * 3);
  const raw = sharp(pixels, { raw: { width, height, channels: 3 } });
  const image = thickness === 2 ? raw.png() : raw.jpeg({ quality: 60, chromaSubsampling: '4:2:0' });
  const page = { width, height, data: await sharp(await image.toBuffer()).raw().toBuffer() }, { red } = redAt(page);
  expect([hasRedStroke(page, [16, 16, 34, 34], red), hasRedStroke(page, [0, 0, width, height], red)])
    .toEqual([true, true]);
});

const phases = [1, 2, 3].flatMap(size => [40, 50, 60, 70, 75, 80].map(quality => ({ size, quality })));
it.each(phases)('rejects $size px dots at every JPEG 4:2:0 block offset at q$quality', async ({ size, quality }) => {
  // A 16×16 region covers all luma and subsampled chroma phases. Keep dots in separate blocks.
  const width = 48 * 16, height = width;
  const positions = Array.from({ length: 16 }, (_, offset) => 48 * offset + 16 + offset);
  for (const paper of [white, [245, 240, 235]]) for (const color of [[242, 25, 22], [255, 0, 0]]) {
    const pixels = Buffer.alloc(width * height * 3, Buffer.from(paper));
    for (const y of positions) for (const x of positions)
      for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) pixels.set(color, ((y + j) * width + x + i) * 3);
    const bytes = await sharp(pixels, { raw: { width, height, channels: 3 } })
      .jpeg({ quality, chromaSubsampling: '4:2:0' }).toBuffer();
    const page = { width, height, data: await sharp(bytes).raw().toBuffer() }, { red } = redAt(page);
    for (const y of positions) for (const x of positions) {
      const [left, top, right, bottom] = [x - 8, y - 8, x + 10, y + 10];
      expect(hasRedStroke(page, [left, top, right, bottom], red)).toBe(false);
      for (let i = -4; i <= size + 4; i++) {
        const boxes: [number, number, number, number][] = [
          [x + i, top, right, bottom], [left, y + i, right, bottom],
          [left, top, x + i, bottom], [left, top, right, y + i],
        ];
        if (boxes.some(box => hasRedStroke(page, box, red)))
          throw new Error(`False ${size}px mark on ${paper} with ${color} at (${x}, ${y}), cut ${i}`);
      }
    }
  }
});
