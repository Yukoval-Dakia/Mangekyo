import { expect, it } from 'vitest';
import {
  pdfDiagnosticRasters, pdfMarkOwner,
} from '@mangekyo/executor-document-extraction/pdf-return-extractor-process';
import { pdfReturnProtocol as protocol } from '@mangekyo/module-capture/views/pdf-return-protocol';

it('subtracts the printed template and restricts connected red evidence to one PDF slot', () => {
  const width = 48, height = 24;
  const clean = { width, height, data: new Uint8Array(width * height * 4).fill(255) };
  const redMask = new Uint8Array(width * height);
  const returned = { width, height, data: clean.data.slice(), redMask };
  const slot = { slotKind: 'answer', page: 1, itemId: 'a', slotId: 's', index: 1, number: '1' } as const;
  const sheet = { page: 1, width, height, text: [], slots: [
    { ...slot, bbox: [0, 0, 24, 24] as const },
    { ...slot, index: 2, slotId: 't', number: '2', bbox: [24, 0, 48, 24] as const },
  ] };
  for (let x = 10; x < 33; x++) {
    const p = 10 * width + x;
    returned.data.set([253, 233, 235, 255], p * 4);
    redMask[p] = 1;
    if (x >= 24) clean.data.set([253, 233, 235, 255], p * 4);
  }
  const page = pdfDiagnosticRasters({ sheet, clean, returned, photo: true, protocol });
  expect(page.redPixels).toBe(14);
  expect(pdfMarkOwner(page, [9, 8, 16, 12])).toBe(1);
  expect(pdfMarkOwner(page, [16, 8, 32, 12])).toBeUndefined();
  expect(pdfMarkOwner(page, [24, 8, 34, 12])).toBeUndefined();
});
