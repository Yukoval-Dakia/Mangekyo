import type { PixelBox } from './paper-extraction.ts';

type Raster = { readonly width: number; readonly height: number; readonly data: Uint8Array };
export const redInk = 1;
export const darkInk = 2;
const tileSize = 32;
const margin = 8;

// The upper quartile tolerates dark print and occasional glare. Overlap the
// samples so a thin stroke on a block boundary has paper on both sides.
function paperWhite({ data, width, height }: Raster, stride: number, left: number, top: number) {
  const histogram = new Uint16Array(3 * 256);
  let count = 0;
  for (let y = Math.max(0, top - margin); y < Math.min(height, top + tileSize + margin); y++) {
    for (let x = Math.max(0, left - margin); x < Math.min(width, left + tileSize + margin); x++) {
      const i = (y * width + x) * stride;
      for (let c = 0; c < 3; c++) histogram[c * 256 + data[i + c]!]!++;
      count++;
    }
  }
  function quartile(start: number) {
    let remaining = Math.floor(count / 4);
    for (let v = 255; v > 24; v--) {
      remaining -= histogram[start + v]!;
      if (remaining < 0) return v;
    }
    return 24; // bound gain near the sensor noise floor
  }
  return [quartile(0), quartile(256), quartile(512)] as const;
}

export function classifyPaperInk(page: Raster, stride: 3 | 4, includeDark = true) {
  const { width, height, data } = page;
  const ink = new Uint8Array(width * height);
  for (let top = 0; top < height; top += tileSize) for (let left = 0; left < width; left += tileSize) {
    const [wr, wg, wb] = paperWhite(page, stride, left, top);
    for (let y = top; y < Math.min(height, top + tileSize); y++) for (let x = left; x < Math.min(width, left + tileSize); x++) {
      const p = y * width + x, i = p * stride;
      const r = data[i]! / wr, g = data[i + 1]! / wg, b = data[i + 2]! / wb;
      // Red must dominate both balanced channels and absorb green against the paper.
      const chroma = r - Math.max(g, b);
      if (g < 0.95 && chroma > Math.max(0.065 * r, 8 / Math.min(wr, wg, wb)) && g - b < 0.8 * (r - g)) {
        ink[p] = redInk;
      } else if (includeDark && Math.min(r, g, b) < 0.78) ink[p] = darkInk;
    }
  }
  // A one-dimensional crop lacks spatial context for despeckling.
  if (width > 1 && height > 1) {
    for (let p = 0; p < ink.length; p++) {
      if (ink[p] !== redInk) continue;
      const x = p % width;
      let adjacent = false;
      for (let q = p - width; q <= p + width; q += width) {
        if ((x && ink[q - 1] === redInk) || (q !== p && ink[q] === redInk) ||
            (x + 1 < width && ink[q + 1] === redInk)) adjacent = true;
      }
      if (!adjacent) ink[p] = 0;
    }
  }
  return ink;
}

// Confirmation needs a connected stroke inside the evidence box. Stop the
// flood as soon as its span is sufficient, bounding work even on a solid fill.
export function hasRedStroke(page: Raster, box: PixelBox, redAt: (position: number) => boolean) {
  const { width, height } = page;
  const [left, top, right, bottom] = box;
  if (box.length !== 4 || !box.every(Number.isSafeInteger) || left < 0 || top < 0 ||
      right > width || bottom > height || right <= left || bottom <= top) return false;
  // Scale with the proposed mark, retaining a short tick while excluding 2×2 and 3×3 dots.
  const span = Math.max(4, Math.min(10, Math.ceil(Math.max(right - left, bottom - top) / 20)));
  // One bit per box pixel bounds memory on pages covered in disconnected speckles.
  const seen = new Uint8Array(Math.ceil((right - left) * (bottom - top) / 8));
  function visit(x: number, y: number) {
    if (!redAt(y * width + x)) return false;
    const index = (y - top) * (right - left) + x - left;
    const bit = 1 << (index & 7);
    if (seen[index >> 3]! & bit) return false;
    seen[index >> 3]! |= bit;
    return true;
  }
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    if (!visit(x, y)) continue;
    let minX = x, maxX = x, minY = y, maxY = y;
    const queue = [y * width + x];
    for (const p of queue) {
      const u = p % width, v = Math.floor(p / width);
      minX = Math.min(minX, u);
      maxX = Math.max(maxX, u);
      minY = Math.min(minY, v);
      maxY = Math.max(maxY, v);
      if (Math.max(maxX - minX, maxY - minY) + 1 >= span) return true;
      for (let j = Math.max(v - 1, top); j <= Math.min(v + 1, bottom - 1); j++) {
        for (let i = Math.max(u - 1, left); i <= Math.min(u + 1, right - 1); i++) {
          if (visit(i, j)) queue.push(j * width + i);
        }
      }
    }
  }
  return false;
}
