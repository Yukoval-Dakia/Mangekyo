import { expect, it } from 'vitest';
import type { PixelBox } from '@mangekyo/executor-document-extraction/paper-extraction';
import {
  pdfDiagnosticRasters, pdfMarkOwner, pdfStepHasInk,
} from '@mangekyo/executor-document-extraction/pdf-return-extractor-process';
import { pdfReturnProtocol } from '@mangekyo/module-capture/views/pdf-return-protocol';

function paper(width = 120, height = 140, boxes: PixelBox[] = [[10, 10, 110, 70], [10, 70, 110, 130]]) {
  const clean = { width, height, data: new Uint8Array(width * height * 4).fill(255) };
  const returned = { width, height, data: clean.data.slice(), redMask: new Uint8Array(width * height) };
  function stroke(x: number, y: number, length: number, red = true, slope = 1) {
    for (let i = 0; i < length; i++) {
      const index = (y + i * slope) * width + x + i;
      returned.data.set([red ? 220 : 0, 0, 0, 255], index * 4);
      returned.redMask[index] = Number(red);
    }
  }
  const slots = boxes.map((bbox, index) => ({
    page: 1, slotKind: 'answer' as const, itemId: String(index), slotId: String(index), index, number: String(index),
    bbox,
  }));
  function page() {
    return pdfDiagnosticRasters({
      sheet: { page: 1, slots, width, height, text: [] }, protocol: pdfReturnProtocol, clean, returned, photo: false,
    });
  }
  return { stroke, page };
}

it('assigns multiline strokes by support, rejects specks, rules and competing slots', () => {
  const { stroke, page } = paper();
  for (let i = 0; i < 12; i++) stroke(11 + 3 * i, 11, 1);
  stroke(12, 19, 95, true, 0);
  stroke(40, 30, 16, false);
  stroke(70, 46, 15, false);
  stroke(12, 22, 1, false);
  stroke(5, 2, 20, true, 0);
  stroke(40, 57, 12);
  stroke(46, 49, 11);
  const raster = page(), slot = raster.slots[0]!;
  expect(pdfMarkOwner(raster, [10, 10, 60, 16])).toBeUndefined();
  expect(pdfMarkOwner(raster, [10, 16, 110, 22])).toBeUndefined();
  expect(pdfMarkOwner(raster, [0, 0, 100, 8])).toBeUndefined();
  expect(pdfMarkOwner(raster, [36, 45, 70, 76])).toBe(1);
  expect(pdfStepHasInk(slot, [10, 21, 20, 26])).toBe(false);
  expect(pdfStepHasInk(slot, [35, 29, 90, 66])).toBe(true);
  stroke(61, 58, 6);
  expect(pdfMarkOwner(page(), [60, 55, 74, 69])).toBe(1);
  stroke(61, 72, 10);
  expect(pdfMarkOwner(page(), [60, 55, 74, 84])).toBeUndefined();
  stroke(80, 60, 20);
  expect(pdfMarkOwner(page(), [80, 60, 100, 80])).toBeUndefined();
  expect(pdfMarkOwner(page(), [80, 60, 100, 70])).toBeUndefined();
  stroke(38, 71, 13);
  expect(pdfMarkOwner(page(), [36, 45, 70, 90])).toBeUndefined();
});

it('does not attribute a cropped piece of a fully red page to one slot', () => {
  const { stroke, page } = paper();
  for (let y = 0; y < 140; y++) stroke(0, y, 120, true, 0);
  expect(pdfMarkOwner(page(), [20, 20, 40, 40])).toBeUndefined();
});

it('keeps a complete short stroke on the actual image edge', () => {
  const { stroke, page } = paper(120, 140, [[0, 0, 120, 140]]);
  stroke(0, 0, 6);
  expect(pdfMarkOwner(page(), [0, 0, 10, 10])).toBe(1);
});

it('treats an oversized component as ink without confirming an owner', () => {
  const box = [0, 0, 300, 300] as const;
  const { stroke, page } = paper(300, 300, [box]);
  for (let y = 0; y < 300; y++) stroke(0, y, 300, true, 0);
  expect(pdfMarkOwner(page(), box)).toBeUndefined();
  for (let y = 0; y < 300; y++) stroke(0, y, 300, false, 0);
  expect(pdfStepHasInk(page().slots[0]!, box)).toBe(true);
});
