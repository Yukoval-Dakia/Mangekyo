import { expect, it } from 'vitest';
import { readPdfReturnRasters } from '@mangekyo/executor-document-extraction/pdf-return-extractor';
import { renderAnchoredExamPdf } from '@mangekyo/executor-document-extraction/pdf-return-extractor-export';
import { pdfRasterPng, pdfRasterScale } from '@mangekyo/executor-document-extraction/pdf-return-extractor-raster';
import {
  pdfDiagnosticRasters, pdfMarkOwner,
} from '@mangekyo/executor-document-extraction/pdf-return-extractor-process';
import { pdfReturnProtocol as protocol } from '@mangekyo/module-capture/views/pdf-return-protocol';

it('subtracts the printed template and restricts connected red evidence to one PDF slot', () => {
  const width = 48, height = 24, clean = { width, height, data: new Uint8Array(width * height * 4).fill(255) };
  const redMask = new Uint8Array(width * height), returned = { width, height, data: clean.data.slice(), redMask };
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
  expect([
    page.redPixels, pdfMarkOwner(page, [9, 8, 16, 12]),
    pdfMarkOwner(page, [16, 8, 32, 12]), pdfMarkOwner(page, [24, 8, 34, 12]),
  ]).toEqual([14, 1, undefined, undefined]);
});

it('keeps a broad correction out of the student layer and rejects glare even under a stale mask', async () => {
  const width = 160, height = 160, bbox = [0, 0, width, height] as const;
  const sheet = { page: 1, width: width / pdfRasterScale, height: height / pdfRasterScale, text: [], slots: [] };
  const revision = { issuanceId: 'paper', paperRev: 1, layoutHash: 'layout' };
  const anchor = { ...revision, attemptId: 'attempt', page: 1 };
  const template = await renderAnchoredExamPdf({ ...revision, pages: [sheet] }, anchor.attemptId, () => []);
  const data = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let x = 60; x < 100; x++) data.set([220, 40, 40, 255], (y * width + x) * 4);
  const original = await pdfRasterPng({ width, height, data });
  const { clean, returned } = await readPdfReturnRasters({ original, anchor, template });
  const input = { clean, returned, bbox, slotKind: 'answer', photo: false } as const;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    data.set(x < 72 || x >= 88 ? [255, 235, 225, 255] : [255, 255, 255, 255], (y * width + x) * 4);
  }
  const glare = { width, height, data, redMask: new Uint8Array(width * height).fill(1) };
  expect([protocol.subtract(input), protocol.subtract({ ...input, returned: glare, photo: true }).redPixels])
    .toMatchObject([{ redPixels: 40 * height, blackPixels: 0 }, 0]);
});
