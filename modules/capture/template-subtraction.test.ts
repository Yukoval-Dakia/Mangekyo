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
  for (const paper of [white, [255, 235, 228], [255, 230, 220], [255, 220, 200], [255, 235, 235]]) {
    const clean = filled(white);
    const returned = { ...filled(paper), redMask };
    expect(subtractPaperSlot({ ...input, clean, returned }).redPixels).toBe(0);
    for (let x = 0; x < width; x++) returned.data.set([220, 40, 40, 255], (8 * width + x) * 4);
    expect(subtractPaperSlot({ ...input, clean, returned })).toMatchObject({ redPixels: width, blackPixels: 0 });
  }
  const clean = filled([100, 180, 200]);
  const returned = { ...filled(white), redMask };
  expect(subtractPaperSlot({ ...input, clean, returned }).redPixels).toBe(0);
});
