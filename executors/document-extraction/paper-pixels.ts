import type { PixelBox } from './paper-extraction.ts';

type Raster = { readonly width: number; readonly height: number; readonly data: Uint8Array };
export const redInk = 1;
export const darkInk = 2;
const tileSize = 32;
const margin = 8;
const darkLevel = 0.78;
const neutral = [255, 255, 255] as const;
type White = readonly [number, number, number];

// Near-white glare can be below sensor clipping. Keep it out of the paper
// histogram and check its spatial coverage separately for white sheets.
function paperWhite({ data, width, height }: Raster, stride: number, tile?: PixelBox): White | undefined {
  const [left, top, right, bottom] = tile ?? [0, 0, width, height];
  const histogram = new Uint32Array(3 * 256);
  let whiteR = 0, whiteG = 0, whiteB = 0;
  const side = Math.floor(width / 4), end = Math.floor(height / 4);
  let count = 0, highlights = 0, redCastCount = 0, whiteSides = 0, whiteEnds = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * stride;
      const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!;
      const low = Math.min(r, g, b);
      const high = Math.max(r, g, b);
      if (high >= 240 && high - low <= 16) {
        highlights++;
        whiteR += r;
        whiteG += g;
        whiteB += b;
        if (!tile) {
          if (x < side || x >= width - side) whiteSides++;
          if (y < end || y >= height - end) whiteEnds++;
        }
        continue;
      }
      // A mild red cast may be warm paper. Measure it directly, but exclude
      // the sensor floor and saturated inks even if they fill the tile.
      const redCast = r - Math.max(g, b) > 0.1 * r && g - b < 0.5 * (r - g);
      if (redCast) redCastCount++;
      if (low < 40 || low < 0.45 * high || (redCast && low < 0.75 * high)) continue;
      for (let c = 0; c < 3; c++) histogram[c * 256 + data[i + c]!]!++;
      count++;
    }
  }
  const area = (right - left) * (bottom - top);
  if (tile && highlights > area / 2) return;
  function whiteSheet(): White {
    return [whiteR / highlights, whiteG / highlights, whiteB / highlights];
  }
  // A red field can leave usable JPEG fringes around a white label. Defer
  // red-dominated tiles to the page unless they supply their own paper majority.
  const minSamples = redCastCount > area / 4 ? area / (tile ? 2 : 3) : area / 16;
  if (count < minSamples) {
    if (tile) return;
    if (highlights >= area / 2 && redCastCount < area / 16) return whiteSheet();
    // A broad stroke can cover the center. The opposing outer quarters
    // must be mostly white and contain more white than the center.
    if ((whiteSides > 0.75 * 2 * side * height && whiteSides > highlights / 2) ||
        (whiteEnds > 0.75 * 2 * end * width && whiteEnds > highlights / 2)) return whiteSheet();
    return;
  }
  function median(start: number) {
    let remaining = Math.floor(count / 2);
    for (let v = 255; v >= 40; v--) {
      remaining -= histogram[start + v]!;
      if (remaining < 0) return v;
    }
    throw new Error('Empty paper histogram');
  }
  const r = median(0), g = median(256), b = median(512);
  // When white dominates, ignore dark print and nearly achromatic JPEG fringes.
  const peak = Math.max(r, g, b);
  if (highlights > area / 3 && peak < darkLevel * 255 && redCastCount < area / 16) return whiteSheet();
  if (highlights > count && peak - Math.min(r, g, b) < 0.065 * peak) return whiteSheet();
  return [r, g, b];
}

export function classifyPaperInk(page: Raster, stride: 3 | 4, includeDark = true) {
  const { width, height, data } = page;
  const spatial = width > 1 && height > 1;
  const ink = new Uint8Array(width * height);
  let fallback: White | null | undefined;
  for (let top = 0; top < height; top += tileSize) for (let left = 0; left < width; left += tileSize) {
    const right = Math.min(width, left + tileSize), bottom = Math.min(height, top + tileSize);
    const local = paperWhite(page, stride, [
      Math.max(0, left - margin), Math.max(0, top - margin),
      Math.min(width, right + margin), Math.min(height, bottom + margin),
    ]);
    // Scan the full page at most once, including when it has no usable paper.
    if (!local && fallback === undefined) fallback = paperWhite(page, stride) ?? null;
    // A one-dimensional mask can separate raw colors but cannot establish paper evidence.
    const white = local ?? fallback ?? (includeDark && !spatial ? neutral : undefined);
    if (!white) continue;
    const [wr, wg, wb] = white;
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
      const p = y * width + x, i = p * stride;
      const r = data[i]! / wr, g = data[i + 1]! / wg, b = data[i + 2]! / wb;
      // Red must dominate both balanced channels and absorb green against the paper.
      const chroma = r - Math.max(g, b);
      // A one-pixel stroke loses much of its chroma in 4:2:0, but its
      // luminance still separates it from the surrounding paper.
      const contrast = g < 0.7 ? 0.04 : 0.065;
      if (g < 0.95 && chroma > Math.max(contrast * r, 5.5 / Math.min(wr, wg, wb)) && g - b < 0.8 * (r - g)) {
        ink[p] = redInk;
      } else if (includeDark && Math.min(r, g, b) < darkLevel) ink[p] = darkInk;
    }
  }
  if (spatial) {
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
  const { width, height, data } = page;
  const stride = data.length / (width * height);
  const [left, top, right, bottom] = box;
  if (box.length !== 4 || !box.every(Number.isSafeInteger) || left < 0 || top < 0 ||
      right > width || bottom > height || right <= left || bottom <= top) return false;
  // Scale the required ink with the evidence box. A thick tick can supply
  // two pixels per step, but a dot still cannot span four distinct positions.
  const minimumInk = Math.max(4, Math.min(10, Math.ceil(Math.max(right - left, bottom - top) / 20)));
  // One bit per box pixel bounds memory on pages covered in disconnected speckles.
  const seen = new Uint8Array(Math.ceil((right - left) * (bottom - top) / 8));
  function visit(x: number, y: number) {
    const p = y * width + x;
    if (!redAt(p)) return false;
    const index = (y - top) * (right - left) + x - left;
    const bit = 1 << (index & 7);
    if (seen[index >> 3]! & bit) return false;
    seen[index >> 3]! |= bit;
    return isCore(p, x, y);
  }
  function isCore(p: number, x: number, y: number) {
    // JPEG subsampling spreads chroma farther than the dark stroke core.
    // A faint pen is valid on its own. Nearby darker red may veto a halo,
    // even across the box boundary, but can never contribute to the span.
    const i = p * stride, r = data[i]!, g = data[i + 1]!, b = data[i + 2]!;
    if (Math.max(g, b) < 0.5 * r) return true;
    // Compare approximate luma against both the local mean and the
    // darkest red in one JPEG block radius, preserving adjacent dark ink.
    const light = r + 2 * g + b;
    let total = 0, samples = 0, darkest = light;
    for (let v = Math.max(0, y - 8); v <= Math.min(height - 1, y + 8); v++) {
      for (let u = Math.max(0, x - 8); u <= Math.min(width - 1, x + 8); u++) {
        const q = v * width + u;
        const k = q * stride;
        const level = data[k]! + 2 * data[k + 1]! + data[k + 2]!;
        total += level;
        samples++;
        if (level < darkest && redAt(q)) darkest = level;
      }
    }
    if (darkest >= 0.75 * light || light * samples < 0.75 * total) return true;
    // Chroma subsampling can wash out one point between two darker
    // neighbours. Only bridge inside the box, never past a stroke's end.
    if (light * samples >= 0.85 * total) return false;
    for (const step of [1, width - 1, width, width + 1]) {
      if (step !== width && (x === left || x === right - 1)) continue;
      if (step !== 1 && (y === top || y === bottom - 1)) continue;
      if (redAt(p - step) && redAt(p + step) &&
          data[i - step * stride + 1]! < g && data[i + step * stride + 1]! < g) return true;
    }
    return false;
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
      if (Math.max(maxX - minX, maxY - minY) + 1 >= Math.max(6, minimumInk)) return true;
      for (let j = Math.max(v - 1, top); j <= Math.min(v + 1, bottom - 1); j++) {
        for (let i = Math.max(u - 1, left); i <= Math.min(u + 1, right - 1); i++) {
          if (visit(i, j)) queue.push(j * width + i);
        }
      }
    }
    // A short trace must be at most two pixels wide even where the box clips the
    // component. A slice along a dot's edge is not an independent stroke.
    const length = Math.max(maxX - minX, maxY - minY) + 1;
    if (length < 4 || queue.length < minimumInk || queue.length > 2 * length) continue;
    const horizontal = maxX - minX >= maxY - minY;
    const across = horizontal ? width : 1;
    const thin = queue.every(p => {
      const pos = horizontal ? Math.floor(p / width) : p % width;
      const size = horizontal ? height : width;
      const before = pos > 0 && redAt(p - across);
      const after = pos + 1 < size && redAt(p + across);
      return !(before && after) && !(before && pos > 1 && redAt(p - 2 * across)) &&
        !(after && pos + 2 < size && redAt(p + 2 * across));
    });
    if (thin) return true;
  }
  return false;
}
