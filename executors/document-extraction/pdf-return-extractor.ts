import {
  PdfReturnError, type Anchor, type Layout, type MarkedRaster, type PaperRaster, type PdfReturnProtocol, type Sheet,
} from './pdf-return-extractor-contract.ts';
import { classifyPaperInk } from './paper-pixels.ts';
import { alignPdfReturn, findPdfMarkers } from './pdf-return-extractor-markers.ts';
import { pdfRasterPng, rasterPdf, rasterPhoto } from './pdf-return-extractor-raster.ts';

type Template = { readonly bytes: Uint8Array; readonly attemptId: string; readonly pageLayoutManifest: Layout };
type RasterRequest = { readonly template: Template; readonly anchor: Anchor; readonly original: Buffer; readonly signal?: AbortSignal };
type SlotRequest = RasterRequest & { readonly protocol: PdfReturnProtocol; readonly warped: boolean };
const invalidPdfReturn = () => new PdfReturnError('回传页与发行的 PDF 卷面不匹配。');

function matchedSheet(template: Template, anchor: Anchor) {
  const { issuanceId, paperRev, layoutHash, pages } = template.pageLayoutManifest;
  const index = pages.findIndex(sheet => sheet.page === anchor.page), sheet = pages[index];
  if (issuanceId !== anchor.issuanceId || template.attemptId !== anchor.attemptId || paperRev !== anchor.paperRev
      || layoutHash !== anchor.layoutHash || !sheet) throw invalidPdfReturn();
  return { index, sheet };
}
function markRaster(raster: PaperRaster): MarkedRaster {
  return { ...raster, redMask: classifyPaperInk(raster, 4, false) };
}

function slices(protocol: PdfReturnProtocol, sheet: Sheet, clean: PaperRaster, returned: MarkedRaster, photo: boolean) {
  return sheet.slots.map(slot => {
    const bbox = protocol.pixels(slot, sheet, clean);
    return { slot, bbox, ...protocol.subtract({ clean, returned, bbox, slotKind: slot.slotKind, photo }) };
  });
}
async function readCleanPage(template: Template, index: number, signal?: AbortSignal) {
  for await (const clean of rasterPdf(template.bytes, signal, index)) return clean;
  throw invalidPdfReturn();
}
function cropRaster(raster: PaperRaster, [left, top, right, bottom]: readonly [number, number, number, number]): PaperRaster {
  const width = right - left, height = bottom - top, data = new Uint8Array(width * height * 4);
  for (let y = top; y < bottom; y++) {
    const start = (y * raster.width + left) * 4;
    data.set(raster.data.subarray(start, start + width * 4), (y - top) * width * 4);
  }
  return { width, height, data };
}
function composeOverlay(clean: PaperRaster, black: Uint8Array, red: Uint8Array, base?: Uint8Array): Uint8Array {
  const out = new Uint8Array(clean.data.length);
  for (let i = 0; i < out.length; i += 4) {
    const src = (red[i + 1] ?? 255) < 255 || (red[i + 2] ?? 255) < 255 ? red : base ?? ((black[i] ?? 255) < 255 ? black : undefined);
    if (src) out.set([src[i] ?? 255, src[i + 1] ?? 255, src[i + 2] ?? 255, 255], i);
    else {
      const f = Math.round(160 + Math.min(clean.data[i] ?? 255, clean.data[i + 1] ?? 255, clean.data[i + 2] ?? 255) * 95 / 255);
      out.set([f, f, f, 255], i);
    }
  }
  return out;
}
async function matchedPhoto(bytes: Buffer, clean: PaperRaster) {
  const raster = await rasterPhoto(bytes);
  if (raster.width !== clean.width || raster.height !== clean.height) throw invalidPdfReturn();
  return markRaster(raster);
}

export type ExtractedPdfPage = {
  readonly anchor: Anchor; readonly original: Buffer; readonly slots: ReturnType<typeof slices>;
  readonly width: number; readonly height: number; readonly warped: boolean;
};

/** Accept digital files, flattened PDFs, and camera images through the same optical binding. */
export async function extractReturnedPdf(input: {
  readonly bytes: Buffer; readonly openTemplate: (anchor: Anchor) => Promise<Template>;
  readonly protocol: PdfReturnProtocol; readonly signal?: AbortSignal;
  readonly consume: (page: ExtractedPdfPage) => Promise<void> | void;
}) {
  const { bytes, openTemplate, protocol, signal, consume } = input;
  const isPdf = bytes.subarray(0, 5).toString('ascii') === '%PDF-';
  const pages = isPdf ? rasterPdf(bytes, signal) : [await rasterPhoto(bytes)];
  const seen = new Set<number>();
  let template: Template | undefined;
  for await (const returned of pages) {
    signal?.throwIfAborted();
    const { anchor, corners } = await findPdfMarkers(returned, protocol.decode);
    template ??= await openTemplate(anchor);
    const { index, sheet } = matchedSheet(template, anchor);
    if (seen.has(anchor.page)) throw invalidPdfReturn();
    seen.add(anchor.page);
    const clean = await readCleanPage(template, index, signal);
    const marks = protocol.marks(template.pageLayoutManifest, template.attemptId, sheet);
    const { raster, warped } = await alignPdfReturn({ clean, returned, sheet, marks, decode: protocol.decode, corners });
    await consume({
      anchor, width: raster.width, height: raster.height, original: await pdfRasterPng(raster), warped: warped || !isPdf,
      slots: slices(protocol, sheet, clean, markRaster(raster), warped || !isPdf),
    });
  }
  if (!seen.size) throw invalidPdfReturn();
}

export async function readPdfReturnSlot(input: SlotRequest & {
  readonly slotIndex: number; readonly layer: 'clean' | 'ink' | 'red' | 'overlay';
  readonly correction?: Buffer; readonly correctionWarped?: boolean;
}) {
  const { sheet, index } = matchedSheet(input.template, input.anchor), slot = sheet.slots[input.slotIndex];
  if (!slot) return undefined;
  const clean = await readCleanPage(input.template, index, input.signal), bbox = input.protocol.pixels(slot, sheet, clean);
  if (input.layer === 'clean') return pdfRasterPng(cropRaster(clean, bbox));
  const sub = (src: MarkedRaster, photo: boolean) =>
    input.protocol.subtract({ clean, returned: src, bbox, slotKind: slot.slotKind, photo });
  const corrPhoto = input.correctionWarped ?? input.warped;
  if (input.layer === 'red' && input.correction) {
    const redCrop = sub(await matchedPhoto(input.correction, clean), corrPhoto);
    return pdfRasterPng({ width: redCrop.width, height: redCrop.height, data: redCrop.red });
  }
  const crop = sub(await matchedPhoto(input.original, clean), input.warped);
  if (input.layer === 'ink' || input.layer === 'red')
    return pdfRasterPng({ width: crop.width, height: crop.height, data: input.layer === 'ink' ? crop.black : crop.red });
  const redCrop = input.correction ? sub(await matchedPhoto(input.correction, clean), corrPhoto) : crop;
  const data = composeOverlay(cropRaster(clean, bbox), crop.black, redCrop.red, crop.composite);
  return pdfRasterPng({ width: crop.width, height: crop.height, data });
}
export async function readPdfReturnSlots(input: SlotRequest, slotIndex?: number) {
  const { sheet, index } = matchedSheet(input.template, input.anchor);
  const selected = slotIndex === undefined ? sheet.slots : sheet.slots.slice(slotIndex, slotIndex + 1);
  if (!selected.length) return [];
  const { clean, returned } = await alignedRasters(input, index);
  return slices(input.protocol, { ...sheet, slots: selected }, clean, returned, input.warped);
}
async function alignedRasters({ template, original, signal }: RasterRequest, index: number) {
  const clean = await readCleanPage(template, index, signal);
  return { clean, returned: await matchedPhoto(original, clean) };
}
export async function readPdfReturnRasters(input: RasterRequest) {
  const { index, sheet } = matchedSheet(input.template, input.anchor);
  return { sheet, ...await alignedRasters(input, index) };
}
