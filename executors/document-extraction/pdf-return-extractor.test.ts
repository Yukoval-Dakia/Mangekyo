import { PDFDocument, PDFName, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { factId } from '../../kernel/src/declarations/ids.ts';
import { revision } from '../../modules/content/parse.ts';
import { decodePdfMarker, pageLayoutManifest, pdfPageMarks, type PdfPrintPiece } from '../../modules/capture/anchored-pdf.ts';
import { bindPdfStrokeTrace, readStrokeTrace } from '../../modules/capture/anchored-pdf-strokes.ts';
import { pdfSlotPixels, subtractPaperSlot } from '../../modules/capture/template-subtraction.ts';
import { projectPdfQuestion } from '../../modules/capture/paper-pdf-content.ts';
import { questionAsset } from '../../modules/content/asset.ts';
import { renderAnchoredExamPdf } from './pdf-return-extractor-export.ts';
import { pdfRasterPng, rasterPdf } from './pdf-return-extractor-raster.ts';
import { extractReturnedPdf, type ExtractedPdfPage } from './pdf-return-extractor.ts';

const issuanceId = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
const attemptId = factId('01ARZ3NDEKTSV4RRFFQ69G5FAW');
const protocol = { marks: pdfPageMarks, decode: decodePdfMarker, pixels: pdfSlotPixels, subtract: subtractPaperSlot };
const diagram = {
  lines: [[0.1, 0.52, 0.9, 0.52], [0.52, 0.1, 0.52, 0.9]] as const,
  labels: [{ x: 0.1, y: 0.52, text: 'P1' }, { x: 0.8, y: 0.52, text: 'P2' }],
};
const photo = { title: '阅读与物理试卷', issuanceId, paperRev: 4 };

async function bankDiagramSlots(authored: boolean) {
  const noRead = async (): Promise<never> => { throw new Error('The vector template does not require source reads.'); };
  const asset = questionAsset({
    kind: 'question', title: '补线', promptBlockId: 'stem', basis: [],
    blocks: [{ id: 'stem', parentId: null, body: { kind: 'text', text: '补线。' } },
      ...(authored ? [{ id: 'drawing', parentId: 'stem', body: { kind: 'interaction',
        view: { kind: 'diagram_overlay', slotId: 'diagram', ...diagram, solution: 'PRIVATE' } } }] : [])],
    response_schema: [{ slotId: 'diagram', schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] }],
    assessment_contract: [{ criterionId: 'topology', inputs: [{ slotId: 'diagram', path: '' }],
      maximum: 4, missingEvidence: 'insufficient-evidence', evaluator: { id: 'topology-equivalence', version: '1' },
      parameters: { expected: { kind: 'diagram', segments: [{ from: [0.25, 0.19], to: [0.75, 0.19], style: 'solid' }] } } }],
  });
  return (await projectPdfQuestion({ fact: noRead, slot: noRead, range: noRead },
    { asset, ref: { id: issuanceId, rev: revision(1) } })).pdfSlots;
}

async function fixture(markers = pdfPageMarks) {
  const [authored, blank] = await Promise.all([bankDiagramSlots(true), bankDiagramSlots(false)]);
  const questions: PdfPrintPiece[] = Array.from({ length: 6 }, (_, i) => ({
    blockId: `stem${i + 1}`, itemId: `q${i + 1}`, text: `题干 ${i + 1} · 请写下推导。`,
    ...(i === 1 ? { pdfSlots: [{ slotId: 'part1', label: '(1)' }, { slotId: 'part2', label: '(2)' }] } : {}),
    ...(i === 3 ? { pdfSlots: authored } : i === 4 ? { pdfSlots: blank } : {}),
  }));
  const manifest = await pageLayoutManifest({ ...photo, pages: [
    { number: 1, pieces: [{ blockId: 'p1', itemId: null, text: '共享阅读材料。' }, ...questions.slice(0, 3)] },
    { number: 2, pieces: questions.slice(3) },
  ] });
  return renderAnchoredExamPdf(manifest, attemptId, markers);
}

async function withInk(template: Awaited<ReturnType<typeof fixture>>) {
  const doc = await PDFDocument.load(template.bytes);
  for (const sheet of template.pageLayoutManifest.pages) {
    const page = doc.getPage(sheet.page - 1);
    const annots = [];
    for (const slot of sheet.slots) {
      const [left, top] = slot.bbox;
      const x = left + 12, y = sheet.height - top - 18;
      const color = rgb(0.84, 0.07, 0.08);
      const appearance = doc.context.flateStream('3 w 0 0 0 RG 2 3 m 30 3 l S', {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 32, 7], Resources: {},
      });
      annots.push(doc.context.register(doc.context.obj({
        Type: 'Annot', Subtype: 'Ink', Rect: [x, y, x + 32, y + 7], F: 4,
        InkList: [[x + 2, y + 3, x + 30, y + 3]], AP: { N: doc.context.register(appearance) },
      })));
      page.drawLine({ start: { x: x + 54, y: y - 8 }, end: { x: x + 86, y: y - 8 }, color, thickness: 3 });
    }
    page.node.set(PDFName.of('Annots'), doc.context.obj(annots));
  }
  return Buffer.from(await doc.save());
}

describe('MAN-25 real anchored PDF', () => {
  it('binds all six questions and both subquestions optically and separates native annotations from the red flattened layer', async () => {
    const template = await fixture();
    expect(Buffer.from(template.bytes.subarray(0, 5)).toString()).toBe('%PDF-');
    const first = template.pageLayoutManifest.pages[0];
    const material = first?.text.find(line => line.text.includes('共享阅读材料'));
    if (!material) throw new Error('Missing the shared reading passage');
    expect(material.x).toBeLessThan(first?.slots[0]?.bbox[0] ?? 0);
    const glyphInk = [];
    for await (const raster of rasterPdf(template.bytes, undefined, 0, { pages: 16, scale: 2, maxSide: 2400 })) {
      for (let i = 0; i < '共享阅读材料'.length; i++) {
        const left = (material.x + i * material.size) * 2;
        const top = material.y * 2;
        const dark = Array.from({ length: material.size * 2 }, (_, y) => raster.data.subarray(
          ((top + y) * raster.width + left) * 4, ((top + y) * raster.width + left + material.size * 2) * 4,
        ).some((value, channel) => channel % 4 === 0 && value < 128));
        glyphInk.push(dark.some(Boolean));
      }
    }
    expect(glyphInk).toEqual([true, true, true, true, true, true]);
    const pages: ExtractedPdfPage[] = [];
    await extractReturnedPdf({ bytes: await withInk(template), protocol, openTemplate: async () => template,
      consume: page => { pages.push(page); } });
    expect(pages.map(({ anchor }) => anchor)).toEqual([1, 2].map(page =>
      ({ issuanceId, attemptId, page, paperRev: 4, layoutHash: template.pageLayoutManifest.layoutHash })));
    const slots = pages.flatMap(page => page.slots);
    expect(slots.map(({ slot }) => [slot.itemId, slot.slotId])).toEqual([
      ['q1', 'answer'], ['q2', 'part1'], ['q2', 'part2'], ['q3', 'answer'],
      ['q4', 'diagram'], ['q5', 'diagram'], ['q6', 'answer'],
    ]);
    for (const crop of slots) {
      const blackAt = (Math.round(15 * 2.5) * crop.width + Math.round(25 * 2.5)) * 4;
      const redAt = (Math.round(26 * 2.5) * crop.width + Math.round(80 * 2.5)) * 4;
      expect(crop.black[blackAt]).toBeLessThan(40);
      expect(crop.black[redAt]).toBe(255);
      expect(crop.red[blackAt + 1]).toBe(255);
      expect(crop.red[redAt + 1]).toBeLessThan(55);
      expect(crop.blackPixels / (crop.width * crop.height)).toBeLessThan(0.01);
    }
    for (const [itemId, authored] of [['q4', true], ['q5', false]] as const) {
      const overlay = slots.find(({ slot }) => slot.itemId === itemId);
      if (!overlay?.composite || overlay.slot.slotKind !== 'diagram_overlay') throw new Error('missing diagram overlay');
      const at = (x: number, y: number) => (Math.round(overlay.height * y) * overlay.width + Math.round(overlay.width * x)) * 4;
      const gridAt = at(0.25, 0.5), axisAt = at(0.25, 0.52);
      expect(overlay.black[gridAt]).toBe(255);
      expect(overlay.composite[gridAt]).toBeLessThan(240);
      expect(overlay.black[axisAt]).toBe(255);
      if (authored) expect(overlay.composite[axisAt]).toBeLessThan(240);
      else expect(overlay.composite[axisAt]).toBe(255);
      expect(overlay.slot.diagram.labels).toEqual(authored ? diagram.labels : []);
      expect(overlay.slot.diagram.lines).not.toContainEqual([0.25, 0.19, 0.75, 0.19]);
      expect(JSON.stringify(overlay.slot.diagram)).not.toContain('PRIVATE');
    }
  }, 30_000);

  it.each([3, 93])('keeps ink inside the physical slot on an archived page rotated %s°', async rotation => {
    const template = await fixture((manifest, attempt, sheet) => pdfPageMarks(manifest, attempt, sheet)
      .map(({ x, y, text }) => ({ x: x < sheet.width / 2 ? 13 : sheet.width - 67,
        y: y < sheet.height / 2 ? 13 : sheet.height - 67, size: 54, text })));
    const ink = await withInk(template);
    const pages: ExtractedPdfPage[] = [];
    for await (const raster of rasterPdf(ink, undefined, 1)) {
      const jpeg = await sharp(await pdfRasterPng(raster)).rotate(rotation, { background: '#dedee1' })
        .jpeg({ quality: 85 }).toBuffer();
      await extractReturnedPdf({ bytes: jpeg, protocol, openTemplate: async () => template, consume: page => { pages.push(page); } });
    }
    expect(pages.map(page => [page.anchor.page, page.warped])).toEqual([[2, true]]);
    expect(pages.flatMap(page => page.slots.filter(crop => crop.blackPixels > 75 && crop.redPixels > 75).map(crop => crop.slot.itemId)))
      .toEqual(['q4', 'q5', 'q6']);
  }, 30_000);

  it('keeps the printed axes out of a blank slot when a camera stretches opposite edges', async () => {
    const template = await fixture();
    const pages: ExtractedPdfPage[] = [];
    for await (const clean of rasterPdf(template.bytes, undefined, 1)) {
      const { width, height } = clean;
      const pixels = new Uint32Array(width * height).fill(0xffffffff);
      const source = new Uint32Array(clean.data.buffer, clean.data.byteOffset, pixels.length);
      for (let y = 0; y < height; y++) {
        const scale = 1 - 0.08 * y / height;
        for (let x = 0; x < width; x++) {
          const originalX = Math.round((x - width / 2) / scale + width / 2);
          if (originalX >= 0 && originalX < width) pixels[y * width + x] = source[y * width + originalX]!;
        }
      }
      const bytes = await pdfRasterPng({ width, height, data: new Uint8Array(pixels.buffer) });
      await extractReturnedPdf({ bytes, protocol, openTemplate: async () => template, consume: page => { pages.push(page); } });
    }
    expect(pages.flatMap(page => page.slots.map(slot => slot.blackPixels))).toEqual([0, 0, 0]);
  }, 30_000);

  it('rejects a different attempt even when the original issue and layout match', async () => {
    const template = await fixture();
    const wrongAttempt = factId('01ARZ3NDEKTSV4RRFFQ69G5FAX');
    await expect(extractReturnedPdf({ bytes: Buffer.from(template.bytes), protocol,
      openTemplate: async () => ({ ...template, attemptId: wrongAttempt }),
      consume: () => { throw new Error('A mismatched attempt reached the collection boundary.'); },
    })).rejects.toThrow('回传页与发行的 PDF 卷面不匹配');
  }, 30_000);
});

it('preserves pen order, pressure and pause/eraser intervals, and rejects coordinates beyond the bound sheet', () => {
  const trace = { version: 1, pages: [{ page: 2, strokes: [{
    ink: 'black', points: [{ x: 3.51, y: 4.2, t: 230.2, pressure: 0.4 }, { x: 5.1, y: 4.3, t: 250 }],
  }, { ink: 'eraser', points: [{ x: 3.51, y: 4.2, t: 800 }] }],
  intervals: [{ kind: 'pause', start: 250, end: 790 }, { kind: 'erase', start: 800, end: 820 }] }] };
  const parsed = readStrokeTrace(trace);
  expect(parsed).toEqual(trace);
  expect(() => bindPdfStrokeTrace(parsed, [{ page: 2, width: 4, height: 100 }])).toThrow('超出');
});
