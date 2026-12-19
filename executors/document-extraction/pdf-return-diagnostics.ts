import type { PixelBox } from './paper-extraction.ts';
import { hasRedStroke } from './paper-pixels.ts';
import type { PaperRaster } from './pdf-return-extractor-contract.ts';
import type { pdfDiagnosticRasters, PdfDiagnosticSlot } from './pdf-return-extractor-process.ts';

export {
  enclosePdfBoxes, pdfDiagnosticRasters, pdfPaperProcess, type PdfDiagnosticSlot,
} from './pdf-return-extractor-process.ts';

function inside([l, t, r, b]: PixelBox, x: number, y: number) {
  return l <= x && x < r && t <= y && y < b;
}

const MAX_STROKE_PIXELS = 65_536;

// Include a border so a box clipped at the slot edge cannot claim the tip of a neighbouring stroke.
function* strokes({ width, height, data }: PaperRaster, box: PixelBox) {
  const [l, t, r, b] = box;
  if (!box.every(Number.isSafeInteger) || l < 0 || t < 0 || r > width || b > height || r <= l || b <= t) return;
  const x0 = Math.max(0, l - 12), y0 = Math.max(0, t - 12);
  const x1 = Math.min(width, r + 12), y1 = Math.min(height, b + 12);
  const minSpan = Math.max(5, Math.min(10, Math.ceil(Math.max(r - l, b - t) / 20)));
  const stride = x1 - x0;
  const seen = new Uint8Array(stride * (y1 - y0));
  const queue = new Uint32Array(Math.min(seen.length, MAX_STROKE_PIXELS));
  let count = 0;
  let incomplete = false;
  function visit(x: number, y: number) {
    const p = y * width + x, i = (y - y0) * stride + x - x0;
    if (seen[i] || !(data[4 * p + 1]! < 255)) return;
    if (count === MAX_STROKE_PIXELS ||
        (x === x0 && x0 > 0) || (x === x1 - 1 && x1 < width) ||
        (y === y0 && y0 > 0) || (y === y1 - 1 && y1 < height)) {
      incomplete = true;
      return;
    }
    seen[i] = 1;
    queue[count++] = p;
  }
  for (let y = t; y < b; y++) for (let x = l; x < r; x++) {
    count = 0;
    visit(x, y);
    let left = x, right = x, top = y, bottom = y, sx = 0, sy = 0;
    for (let n = 0; n < count && !incomplete; n++) {
      const u = queue[n]! % width, v = Math.floor(queue[n]! / width);
      sx += u + 0.5;
      sy += v + 0.5;
      if (inside(box, u, v)) {
        left = Math.min(left, u);
        right = Math.max(right, u);
        top = Math.min(top, v);
        bottom = Math.max(bottom, v);
      }
      for (let j = Math.max(y0, v - 1); j <= Math.min(y1 - 1, v + 1); j++) {
        for (let i = Math.max(x0, u - 1); i <= Math.min(x1 - 1, u + 1); i++) visit(i, j);
      }
    }
    if (incomplete) {
      yield undefined;
      return;
    }
    if (!count) continue;
    const w = right - left + 1, h = bottom - top + 1;
    if (Math.max(w, h) < minSpan || Math.max(w, h) > 24 * Math.min(w, h)) continue;
    yield { pixels: queue.subarray(0, count), cx: sx / count, cy: sy / count, left, top, right, bottom };
  }
}

export function pdfMarkOwner(page: ReturnType<typeof pdfDiagnosticRasters>, box: PixelBox): number | undefined {
  const { width, data } = page.annotation;
  let owner: number | undefined;
  const regions = page.slots.flatMap(slot => [slot.bbox, ...slot.numberRegions].map(region => ({ region, slot })));
  for (const stroke of strokes(page.annotation, box)) {
    if (!stroke) return;
    const { pixels, cx, cy, left, top, right, bottom } = stroke;
    const candidates = regions.filter(({ region }) => inside(region, cx, cy));
    if (candidates.length !== 1) return;
    const { region, slot } = candidates[0]!;
    if (owner !== undefined && owner !== slot.position) return;
    owner = slot.position;
    let support = 0;
    for (const p of pixels) if (inside(region, p % width, Math.floor(p / width))) support++;
    if (support < pixels.length * 0.85) return;
    const crop: PixelBox = [
      Math.max(left, region[0]), Math.max(top, region[1]),
      Math.min(right + 1, region[2]), Math.min(bottom + 1, region[3]),
    ];
    // A box may cross a gutter. A mark cut exactly at the competing
    // region's edge has no visible gap to disambiguate its owner.
    if (crop[0] >= crop[2] || crop[1] >= crop[3] || Math.max(crop[2] - crop[0], crop[3] - crop[1]) < 5) return;
    if (regions.some(({ slot: other, region: [l, t, r, b] }) =>
      other !== slot && box[0] < r && l < box[2] && box[1] < b && t < box[3] &&
      crop[0] <= r && l <= crop[2] && crop[1] <= b && t <= crop[3])) return;
    if (!hasRedStroke(page.annotation, crop, p => data[p * 4 + 1]! < 255)) return;
  }
  return owner;
}

export function pdfStepHasInk(slot: PdfDiagnosticSlot, [l, t, r, b]: PixelBox) {
  const [x, y, right, bottom] = slot.bbox;
  const local = { data: slot.black, width: slot.width, height: bottom - y };
  const box: PixelBox = [l - x, t - y, r - x, b - y];
  if (r > right) return false;
  // A yielded undefined still proves ink was found. Only an exhausted scan means no ink.
  return !strokes(local, box).next().done;
}
