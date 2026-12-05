import { PdfReturnError, type Anchor, type Layout, type PaperRaster, type PdfReturnProtocol, type Sheet } from './pdf-return-extractor-contract.ts';
import { alignPdfReturn, findPdfMarkers } from './pdf-return-extractor-markers.ts';
import { pdfRasterPng, rasterPdf, rasterPhoto } from './pdf-return-extractor-raster.ts';

type Template = { readonly bytes: Uint8Array; readonly attemptId: string; readonly pageLayoutManifest: Layout };
const invalidPdfReturn = () => new PdfReturnError('回传页与发行的 PDF 卷面不匹配。');

function matchedSheet(template: Template, anchor: Anchor) {
  const { issuanceId, paperRev, layoutHash, pages } = template.pageLayoutManifest;
  const index = pages.findIndex(sheet => sheet.page === anchor.page);
  const sheet = pages[index];
  if (issuanceId !== anchor.issuanceId || template.attemptId !== anchor.attemptId || paperRev !== anchor.paperRev ||
      layoutHash !== anchor.layoutHash || !sheet) throw invalidPdfReturn();
  return { index, sheet };
}

function slices(protocol: PdfReturnProtocol, sheet: Sheet, clean: PaperRaster, returned: PaperRaster, photo: boolean) {
  return sheet.slots.map(slot => {
    const bbox = protocol.pixels(slot, sheet, clean);
    return { slot, bbox, ...protocol.subtract({ clean, returned, bbox, slotKind: slot.slotKind, photo }) };
  });
}

async function readCleanPage(template: Template, index: number, signal?: AbortSignal) {
  for await (const clean of rasterPdf(template.bytes, signal, index)) return clean;
  throw invalidPdfReturn();
}

export type ExtractedPdfPage = {
  readonly anchor: Anchor;
  readonly original: Buffer;
  readonly slots: ReturnType<typeof slices>;
  readonly width: number;
  readonly height: number;
  readonly warped: boolean;
};

/** Accept digital files, flattened PDFs, and camera images through the same optical binding. */
export async function extractReturnedPdf(input: {
  readonly bytes: Buffer;
  readonly openTemplate: (anchor: Anchor) => Promise<Template>;
  readonly protocol: PdfReturnProtocol;
  readonly signal?: AbortSignal;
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
      slots: slices(protocol, sheet, clean, raster, warped || !isPdf),
    });
  }
  if (!seen.size) throw invalidPdfReturn();
}

export async function readPdfReturnSlot(input: {
  readonly template: Template;
  readonly anchor: Anchor;
  readonly protocol: PdfReturnProtocol;
  readonly original: Buffer;
  readonly warped: boolean;
  readonly slotIndex: number;
  readonly layer: 'ink' | 'red' | 'overlay';
}) {
  const crops = await readPdfReturnSlots(input, input.slotIndex);
  const crop = crops[0];
  if (!crop) return undefined;
  const data = input.layer === 'ink' ? crop.black : input.layer === 'red' ? crop.red : crop.composite;
  return data && pdfRasterPng({ width: crop.width, height: crop.height, data });
}

export async function readPdfReturnSlots(input: {
  readonly template: Template;
  readonly anchor: Anchor;
  readonly protocol: PdfReturnProtocol;
  readonly original: Buffer;
  readonly warped: boolean;
}, slotIndex?: number) {
  const { sheet, index } = matchedSheet(input.template, input.anchor);
  const selected = slotIndex === undefined ? sheet.slots : sheet.slots.slice(slotIndex, slotIndex + 1);
  if (!selected.length) return [];
  const { clean, returned } = await alignedRasters(input, index);
  return slices(input.protocol, { ...sheet, slots: selected }, clean, returned, input.warped);
}

type RasterRequest = {
  readonly template: Template;
  readonly anchor: Anchor;
  readonly original: Buffer;
  readonly signal?: AbortSignal;
};

async function alignedRasters({ template, original, signal }: RasterRequest, index: number) {
  const [clean, returned] = await Promise.all([readCleanPage(template, index, signal), rasterPhoto(original)]);
  if (returned.width !== clean.width || returned.height !== clean.height) throw invalidPdfReturn();
  return { clean, returned };
}

export async function readPdfReturnRasters(input: RasterRequest) {
  const { index, sheet } = matchedSheet(input.template, input.anchor);
  return { sheet, ...await alignedRasters(input, index) };
}
