import { expect, it } from 'vitest';
import { subtractPaperSlot } from './views/template-subtraction.ts';

const white = [255, 255, 255];
const width = 16, height = 16;

function filled(color: number[]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set([...color, 255], i);
  return { width, height, data };
}

it.each([true, false])('checks returned color even with a full red mask (photo %s)', photo => {
  const input = { bbox: [0, 0, width, height], slotKind: 'answer', photo } as const;
  const redMask = new Uint8Array(width * height).fill(1);
  const papers = [white, [255, 235, 228], [255, 230, 220], [255, 220, 200], [255, 235, 235]];
  for (const { paper, template, glare } of [
    ...papers.map(paper => ({ paper, template: white, glare: 0 })),
    { paper: white, template: [100, 180, 200], glare: 0 },
    { paper: [255, 240, 230], template: [100, 180, 200], glare: 15 },
    { paper: [255, 220, 200], template: white, glare: 9 },
    { paper: [255, 190, 145], template: white, glare: 0 },
  ]) {
    const clean = filled(template);
    const returned = { ...filled(paper), redMask };
    for (let y = 0; y < height; y++) returned.data.fill(255, y * width * 4, (y * width + glare) * 4);
    expect(subtractPaperSlot({ ...input, clean, returned }).redPixels, String(paper)).toBe(0);
    for (let x = 0; x < width; x++) returned.data.set([220, 40, 40, 255], (8 * width + x) * 4);
    expect(subtractPaperSlot({ ...input, clean, returned })).toMatchObject({ redPixels: width, blackPixels: 0 });
  }
});
