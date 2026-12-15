import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, grayscale, type PDFImage } from 'pdf-lib';
import qrcode from 'qrcode-generator';
import type { Layout, PrintMarkers, Sheet, Slot } from './pdf-return-extractor-contract.ts';
import type { PixelBox } from './paper-extraction.ts';
import { readDocumentImage } from './image.ts';
import { pdfPrintFont } from './pdf-print-font.ts';

const markerQuietZone = 4;
const imageLimits = { maxInputPixels: 16_000_000, maxCropBytes: 1100 * 1024 };

export function paperMarker(text: string) {
  const code = qrcode(0, 'M');
  code.addData(text.toUpperCase(), 'Alphanumeric');
  code.make();
  const count = code.getModuleCount();
  const runs = [];
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count;) {
      const start = col;
      while (col < count && code.isDark(row, col)) col++;
      if (col !== start) runs.push({ start, row, length: col - start });
      while (col < count && !code.isDark(row, col)) col++;
    }
  }
  return { count, runs };
}

export async function readPdfCrop(bytes: Buffer, mediaType: string, bounds: {
  readonly left: number; readonly top: number; readonly right: number; readonly bottom: number;
}) {
  const size = await readDocumentImage(bytes, mediaType, undefined, imageLimits);
  if (size.kind !== 'available') return undefined;
  // Round inwards so the crop contains only pixels within the public area.
  const left = Math.ceil(bounds.left * size.width), top = Math.ceil(bounds.top * size.height);
  const width = Math.floor(bounds.right * size.width) - left, height = Math.floor(bounds.bottom * size.height) - top;
  if (width <= 0 || height <= 0) return undefined;
  const image = await readDocumentImage(bytes, mediaType, { left, top, width, height }, imageLimits);
  return image.kind === 'available' && image.image ? Buffer.from(image.image.data, 'base64') : undefined;
}

type CropRef = { readonly question: { readonly id: string; readonly rev: number }; readonly blockId: string; readonly materialId?: string };
type Diagram = Extract<Slot, { slotKind: 'diagram_overlay' }>['diagram'];
type PrintLayout = Layout & { readonly pages: readonly (Sheet & {
  readonly rules?: readonly PixelBox[];
  readonly images?: readonly { readonly bbox: PixelBox; readonly crop: CropRef }[];
  readonly drawings?: readonly { readonly bbox: PixelBox; readonly drawing: Diagram }[];
})[] };

export async function renderAnchoredExamPdf<T extends PrintLayout>(
  pageLayoutManifest: T, attemptId: string, markers: PrintMarkers<T>, readCrop?: (ref: CropRef) => Promise<Uint8Array>,
) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await pdfPrintFont(), { subset: true });
  const glyphs = new Set(font.getCharacterSet());
  const supported = (value: string) => Array.from(value, char =>
    glyphs.has(char.codePointAt(0) ?? 0) ? char : '□').join('');
  const crops = new Map<string, PDFImage>();
  for (const sheet of pageLayoutManifest.pages) {
    const page = doc.addPage([sheet.width, sheet.height]);
    const write = (value: string, x: number, y: number, size: number, width?: number) => {
      const text = supported(value);
      const advance = font.widthOfTextAtSize(text, size);
      const fitted = width !== undefined && advance > width ? size * width / advance : size;
      page.drawText(text, { x, y: sheet.height - y - fitted, size: fitted, font, color: grayscale(0.13) });
    };
    const rectangle = ([left, top, right, bottom]: PixelBox) => page.drawRectangle({
      x: left, y: sheet.height - bottom, width: right - left, height: bottom - top,
      borderColor: grayscale(0.77), borderWidth: 0.5,
    });
    const drawDiagram = (diagram: Diagram, [left, top, right, bottom]: PixelBox) => {
      const xAt = (x: number) => left + x * (right - left);
      const yAt = (y: number) => top + y * (bottom - top);
      for (const [x, y, endX, endY] of diagram.lines) page.drawLine({
        start: { x: xAt(x), y: sheet.height - yAt(y) },
        end: { x: xAt(endX), y: sheet.height - yAt(endY) },
        color: grayscale(0.32), thickness: 0.7,
      });
      for (const label of diagram.labels) {
        const width = font.widthOfTextAtSize(supported(label.text), 8);
        const size = width > right - left ? 8 * (right - left) / width : 8;
        write(label.text, Math.min(xAt(label.x), right - width * size / 8), Math.min(yAt(label.y), bottom - size), size);
      }
    };
    for (const rule of sheet.rules ?? []) rectangle(rule);
    for (const { bbox, drawing } of sheet.drawings ?? []) drawDiagram(drawing, bbox);
    for (const { bbox: [left, top, right, bottom], crop } of sheet.images ?? []) {
      if (!readCrop) throw new Error('卷面缺少授权图像读取入口。');
      const key = JSON.stringify(crop);
      let image = crops.get(key);
      if (!image) {
        image = await doc.embedPng(await readCrop(crop));
        crops.set(key, image);
      }
      const size = image.scaleToFit(right - left, bottom - top);
      page.drawImage(image, { x: left, y: sheet.height - top - size.height, ...size });
    }
    for (const row of sheet.text) write(row.text, row.x, row.y, row.size, row.width);
    for (const slot of sheet.slots) {
      rectangle(slot.bbox);
      if (slot.slotKind === 'diagram_overlay') drawDiagram(slot.diagram, slot.bbox);
    }
    for (const { x, y, size: markerSize, text } of markers(pageLayoutManifest, attemptId, sheet)) {
      const { count, runs } = paperMarker(text);
      const size = markerSize / (count + 2 * markerQuietZone);
      for (const { start, row, length } of runs) {
        page.drawRectangle({
          x: x + (start + markerQuietZone) * size,
          y: sheet.height - y - (row + markerQuietZone + 1) * size,
          width: length * size, height: size, color: grayscale(0),
        });
      }
    }
  }
  return { bytes: await doc.save(), pageLayoutManifest, attemptId };
}
