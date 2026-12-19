import type { PdfSlot } from './anchored-pdf.ts';
import type { PaperBox } from './paper-process.ts';

export type PaperRaster = { readonly width: number; readonly height: number; readonly data: Uint8Array };

export function pdfSlotPixels(slot: PdfSlot, page: { readonly width: number; readonly height: number }, raster: PaperRaster): PaperBox {
  const [l, t, r, b] = slot.bbox;
  return [Math.round(l * raster.width / page.width), Math.round(t * raster.height / page.height),
    Math.round(r * raster.width / page.width), Math.round(b * raster.height / page.height)];
}

const channel = (data: Uint8Array, index: number) => data[index] ?? 255;

function redChroma(r: number, g: number, b: number) {
  return Math.max(0, r - Math.max(g, b)) / Math.max(1, r);
}

// Measure warm paper independently of the mask. Only an unmasked white
// background can support a faint trace when the paper itself is clipped.
function paperChroma(
  { data, width, redMask }: PaperRaster & { readonly redMask: Uint8Array },
  [left, top, right, bottom]: PaperBox,
) {
  const histogram = new Uint32Array(256);
  const area = (right - left) * (bottom - top);
  let count = 0, highlights = 0, unmaskedWhite = 0;
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const i = (y * width + x) * 4;
    const r = channel(data, i), g = channel(data, i + 1), b = channel(data, i + 2);
    const low = Math.min(r, g, b), high = Math.max(r, g, b);
    if (high >= 240 && high - low <= 16) {
      highlights++;
      if (redMask[i / 4] === 0) unmaskedWhite++;
      continue;
    }
    if (low < 40 || low < 0.45 * high) continue;
    histogram[Math.round(redChroma(r, g, b) * 255)]!++;
    count++;
  }
  // With only glare and saturated marks, require both visible white and
  // a saturated correction. Missing paper evidence alone cannot confirm ink.
  if (!count) return highlights >= area / 4 ? 0.5 : 1;
  if (unmaskedWhite > 0.75 * area && count < area / 16) return 0;
  let remaining = Math.floor(count / 2);
  for (let i = 0; i < histogram.length; i++) {
    remaining -= histogram[i]!;
    if (remaining < 0) return i / 255;
  }
  return 1;
}

export function subtractPaperSlot(input: {
  readonly clean: PaperRaster;
  readonly returned: PaperRaster & { readonly redMask: Uint8Array };
  readonly bbox: PaperBox;
  readonly slotKind: PdfSlot['slotKind']; readonly photo: boolean;
}) {
  const { clean, returned, bbox: [left, top, right, bottom], slotKind, photo } = input;
  const width = right - left, height = bottom - top;
  const black = new Uint8Array(width * height * 4).fill(255);
  const red = new Uint8Array(black.length).fill(255);
  const composite = slotKind === 'diagram_overlay' ? new Uint8Array(black.length).fill(255) : undefined;
  let blackPixels = 0, redPixels = 0;
  let paper: number | undefined;
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const source = (y * clean.width + x) * 4;
    const output = ((y - top) * width + x - left) * 4;
    const r = channel(returned.data, source), g = channel(returned.data, source + 1), b = channel(returned.data, source + 2);
    const cleanR = channel(clean.data, source), cleanG = channel(clean.data, source + 1), cleanB = channel(clean.data, source + 2);
    const before = Math.min(cleanR, cleanG, cleanB);
    const changed = Math.max(Math.abs(cleanR - r), Math.abs(cleanG - g), Math.abs(cleanB - b)) > 24;
    // Measure the extra red over both template channels. Discount the yellow
    // shift of warm paper, which also absorbs green but absorbs even more blue.
    const redGreen = (r - g) - (cleanR - cleanG);
    const redBlue = (r - b) - (cleanR - cleanB);
    const yellow = Math.max(0, redBlue - redGreen);
    const chroma = redChroma(r, g, b);
    const correction = returned.redMask[source / 4] === 1 && redBlue > 8 && redGreen - yellow > 12 &&
      Math.min(r, g, b) < 240 && chroma > (paper ??= paperChroma(returned, input.bbox)) + 0.05;
    let localBase = before;
    if (photo && changed && !correction && Math.max(r, g, b) < 125) {
      // Camera antialiasing moves the clean edge by a few pixels after reprojection.
      for (let j = Math.max(0, y - 2); j <= Math.min(clean.height - 1, y + 2); j++)
        for (let i = Math.max(0, x - 2); i <= Math.min(clean.width - 1, x + 2); i++)
          localBase = Math.min(localBase, channel(clean.data, (j * clean.width + i) * 4));
    }
    const answer = !correction && changed && Math.max(r, g, b) < (photo ? 125 : 225) && localBase - Math.min(r, g, b) > (photo ? 42 : 24);
    if (correction) {
      red.set([r, g, b, 255], output);
      redPixels++;
    }
    if (answer) {
      const level = Math.min(r, g, b);
      black.set([level, level, level, 255], output);
      blackPixels++;
    }
    if (composite) {
      const faded = Math.round(160 + before * 95 / 255);
      composite.set(answer ? [22, 68, 177, 255] : [faded, faded, faded, 255], output);
    }
  }
  return { width, height, black, red, composite, blackPixels, redPixels };
}
