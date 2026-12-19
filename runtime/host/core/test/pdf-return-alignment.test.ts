import { expect, it } from 'vitest';
import {
  pdfDiagnosticRasters, pdfMarkOwner, pdfStepHasInk,
} from '@mangekyo/executor-document-extraction/pdf-return-extractor-process';
import { pdfReturnProtocol } from '@mangekyo/module-capture/views/pdf-return-protocol';

it('assigns multiline strokes by support, rejects specks, rules and competing slots', () => {
  const width = 120, height = 140;
  const clean = { width, height, data: new Uint8Array(width * height * 4).fill(255) };
  const returned = { width, height, data: clean.data.slice(), redMask: new Uint8Array(width * height) };
  function stroke(x: number, y: number, length: number, red = true, slope = 1) {
    for (let i = 0; i < length; i++) {
      const index = (y + i * slope) * width + x + i;
      returned.data.set([red ? 220 : 0, 0, 0, 255], index * 4);
      returned.redMask[index] = Number(red);
    }
  }
  const slots = [10, 70].map((top, index) => ({
    page: 1, slotKind: 'answer' as const, itemId: String(index), slotId: String(index), index, number: String(index),
    bbox: [10, top, 110, top + 60] as const,
  }));
  function page() {
    return pdfDiagnosticRasters({
      sheet: { page: 1, slots, width, height, text: [] }, protocol: pdfReturnProtocol, clean, returned, photo: false,
    });
  }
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
