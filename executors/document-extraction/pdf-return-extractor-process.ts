import type { PixelBox } from './paper-extraction.ts';
import type { PaperRaster, PdfReturnProtocol, Sheet } from './pdf-return-extractor-contract.ts';
import type { ExtractedPdfPage } from './pdf-return-extractor.ts';

export function enclosePdfBoxes(a: PixelBox, b: PixelBox): PixelBox {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

/** Immediate return evidence from local ink masks, without inferring correctness. */
export function pdfPaperProcess(page: ExtractedPdfPage, sha256: string) {
  const items = new Map<number, {
    index: number; number: string; bbox: PixelBox; result: 'blank' | 'unknown';
  }>();
  for (const { slot, bbox, blackPixels } of page.slots) {
    const prior = items.get(slot.index);
    items.set(slot.index, {
      index: slot.index, number: String(slot.index), bbox: prior ? enclosePdfBoxes(prior.bbox, bbox) : bbox,
      result: blackPixels > 8 || prior?.result === 'unknown' ? 'unknown' : 'blank',
    });
  }
  return { page: page.anchor.page, sha256, width: page.width, height: page.height, state: 'ready' as const,
    items: [...items.values()], questions: [] };
}

function contains(outer: PixelBox, inner: PixelBox) {
  return inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
}

function intersects(a: PixelBox, b: PixelBox) {
  return a[0] < b[2] && a[1] < b[3] && b[0] < a[2] && b[1] < a[3];
}

function numberRegions(sheet: Sheet, slot: Sheet['slots'][number], previous?: Sheet['slots'][number]): readonly PixelBox[] {
  const [left, top] = slot.bbox;
  const sameQuestion = previous?.itemId === slot.itemId;
  const suffix = /\(\d+\)$/.exec(slot.number)?.[0];
  const labels = sheet.text.filter(line => {
    if (line.x !== left || line.y >= top || line.y < (previous?.bbox[3] ?? 0)) return false;
    const text = line.text.normalize('NFKC');
    return (suffix !== undefined && (text === suffix || (!sameQuestion && text.startsWith(suffix)))) ||
      (!sameQuestion && text.startsWith(`${slot.index}. `));
  });
  // The number gutter is local to the printed label, even when a long prompt separates it from the answer.
  return labels.map(label => [Math.max(0, left - 30), Math.max(0, label.y - 12),
    Math.min(sheet.width, left + 39), Math.min(top, label.y + label.size + 12)]);
}

export function pdfDiagnosticRasters(input: {
  readonly sheet: Sheet;
  readonly clean: PaperRaster;
  readonly returned: PaperRaster;
  readonly photo: boolean;
  readonly protocol: PdfReturnProtocol;
}) {
  const { sheet, clean, returned, photo, protocol } = input;
  const { width, height } = clean;
  const bbox = [0, 0, width, height] as const;
  const answer = new Uint8Array(clean.data.length).fill(255);
  for (let offset = 0; offset < answer.length; offset += 4) {
    const gray = Math.round(160 + (clean.data[offset] ?? 255) * 95 / 255);
    answer[offset] = answer[offset + 1] = answer[offset + 2] = gray;
  }
  const slots = sheet.slots.map((slot, i) => {
    const bbox = protocol.pixels(slot, sheet, clean);
    const { black, blackPixels, composite, width: slotWidth } = protocol.subtract({ clean, returned, bbox, slotKind: slot.slotKind, photo });
    const pixels = composite ?? black;
    for (let y = bbox[1]; y < bbox[3]; y++) {
      const start = (y - bbox[1]) * slotWidth * 4;
      answer.set(pixels.subarray(start, start + slotWidth * 4), (y * width + bbox[0]) * 4);
    }
    return { slot, bbox, blackPixels, black, width: slotWidth, position: i + 1,
      numberRegions: numberRegions(sheet, slot, sheet.slots[i - 1]).map(bbox => protocol.pixels({ ...slot, bbox }, sheet, clean)) };
  });
  const { red, redPixels } = protocol.subtract({ clean, returned, bbox, slotKind: 'answer', photo });
  return { bbox, slots, answer: { width, height, data: answer }, annotation: { width, height, data: red }, redPixels };
}

type DiagnosticRasters = ReturnType<typeof pdfDiagnosticRasters>;
export type PdfDiagnosticSlot = DiagnosticRasters['slots'][number];

export function pdfStepHasInk(slot: PdfDiagnosticSlot, box: PixelBox) {
  if (!contains(slot.bbox, box)) return false;
  for (let y = box[1]; y < box[3]; y++) for (let x = box[0]; x < box[2]; x++) {
    if ((slot.black[((y - slot.bbox[1]) * slot.width + x - slot.bbox[0]) * 4 + 1] ?? 255) < 255) return true;
  }
  return false;
}

export function pdfMarkOwner(page: DiagnosticRasters, box: PixelBox): number | undefined {
  const crossing = page.slots.filter(slot => intersects(slot.bbox, box));
  const owners = crossing.length
    ? crossing.filter(slot => contains(slot.bbox, box))
    : page.slots.filter(slot => slot.numberRegions.some(region => intersects(region, box)));
  const [owner] = owners;
  if (owners.length !== 1 || crossing.length > 1 || !owner ||
      (!crossing.length && !owner.numberRegions.some(region => contains(region, box)))) return;
  let threshold = 9;
  const { data, width } = page.annotation;
  for (let y = box[1]; y < box[3]; y++) for (let x = box[0]; x < box[2]; x++) {
    if ((data[(y * width + x) * 4 + 1] ?? 255) < 255 && --threshold === 0) return owner.position;
  }
  return undefined;
}
