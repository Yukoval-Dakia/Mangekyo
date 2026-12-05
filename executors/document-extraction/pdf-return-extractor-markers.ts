import { createRequire } from 'node:module';
import type jsQrModule from 'jsqr';
import sharp from 'sharp';
import { PdfReturnError, type LocateMark, type PaperRaster, type PdfReturnProtocol } from './pdf-return-extractor-contract.ts';

type Position = readonly [x: number, y: number];
type ScanBox = readonly [left: number, top: number, width: number, height: number];
const jsQR: typeof jsQrModule.default = createRequire(import.meta.url)('jsqr');
const missingMarkers = () => new PdfReturnError('找不到完整的纸卷定位标记，请让四个角同时入镜。');
const fallbackSide = 500;

function readRegion(raster: PaperRaster, box: ScanBox) {
  const [left, top, width, height] = box;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    const offset = ((top + row) * raster.width + left) * 4;
    pixels.set(raster.data.subarray(offset, offset + width * 4), row * width * 4);
  }
  return pixels;
}

function scan(pixels: Uint8ClampedArray, width: number, height: number, box: ScanBox, angle = 0, scale = 1) {
  const result = jsQR(pixels, width, height, { inversionAttempts: 'dontInvert' });
  if (!result?.data.startsWith('MK1.')) return null;
  const a = result.location.topLeftCorner, b = result.location.bottomRightCorner;
  const c = result.location.topRightCorner, d = result.location.bottomLeftCorner;
  // The intersection of the two diagonals remains the center under perspective.
  const det = (b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x);
  if (Math.abs(det) < 1) return null;
  const t = ((c.x - a.x) * (d.y - c.y) - (c.y - a.y) * (d.x - c.x)) / det;
  const [left, top, originalWidth, originalHeight] = box;
  const radians = angle * Math.PI / 180;
  const sin = Math.sin(radians), cos = Math.cos(radians);
  const toRaster = (x: number, y: number): Position => {
    if (!angle) return [left + x * originalWidth / width, top + y * originalHeight / height];
    const u = (x - width / 2) / scale, v = (y - height / 2) / scale;
    return [left + originalWidth / 2 + cos * u + sin * v, top + originalHeight / 2 - sin * u + cos * v];
  };
  const center = toRaster(a.x + t * (b.x - a.x), a.y + t * (b.y - a.y));
  const quad = [a, c, b, d].map(({ x, y }) => toRaster(x, y));
  return { text: result.data, center, quad };
}

async function scanMissingCorner(raster: PaperRaster, box: ScanBox) {
  const [, , width, height] = box;
  const pixels = readRegion(raster, box);
  const original = scan(pixels, width, height, box);
  if (original) return original;
  const retries: [scale: number, angle: number][] = [[1.62, 0], [2, 0]];
  if (raster.width > raster.height) retries.push([2, -3], [2, 3]);
  for (const [scale, angle] of retries) {
    const image = sharp(pixels, { raw: { width, height, channels: 4 } })
      .resize(Math.round(width * scale), Math.round(height * scale), { fit: 'fill' });
    if (angle) image.rotate(angle, { background: '#fff' });
    const resized = await image.raw().toBuffer({ resolveWithObject: true });
    const result = scan(new Uint8ClampedArray(resized.data.buffer, resized.data.byteOffset, resized.data.byteLength),
      resized.info.width, resized.info.height, box, angle, scale);
    if (result) return result;
  }
  return null;
}

export async function findPdfMarkers(raster: PaperRaster, decode: PdfReturnProtocol['decode']) {
  const { width, height } = raster;
  const corners = [];
  for (const [right, bottom] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
    const region = (w: number, h: number): ScanBox => [right ? width - w : 0, bottom ? height - h : 0, w, h];
    const scanRegion = (fraction: number) => {
      const w = Math.ceil(width * fraction), h = Math.ceil(height * fraction);
      const box = region(w, h);
      return scan(readRegion(raster, box), w, h, box);
    };
    const result = scanRegion(0.24) ?? scanRegion(0.55) ??
      await scanMissingCorner(raster, region(Math.min(fallbackSide, width), Math.min(fallbackSide, height)));
    if (result) corners.push({ ...result, ...decode(result.text) });
  }
  corners.sort((a, b) => a.corner - b.corner);
  const first = corners[0]?.anchor;
  if (!first || new Set(corners.map(corner => corner.corner)).size < 3 || corners.some(({ anchor }) =>
    anchor.issuanceId !== first.issuanceId || anchor.attemptId !== first.attemptId ||
    anchor.layoutHash !== first.layoutHash || anchor.page !== first.page || anchor.paperRev !== first.paperRev)) throw missingMarkers();
  return { anchor: first, corners };
}

function fitTransform(from: readonly Position[], to: readonly Position[], mode: 'perspective' | 'bilinear') {
  const constraints = from.flatMap(([x, y], i) => {
    const target = to[i];
    if (!target) throw missingMarkers();
    const [u, v] = target;
    if (mode === 'bilinear') return [[x, y, 1, 0, 0, 0, x * y, 0, u], [0, 0, 0, x, y, 1, 0, x * y, v]];
    return [[x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -v * x, -v * y, v]];
  });
  const rows = Array.from({ length: 8 }, (_, i) => Float64Array.from({ length: 9 }, (_, j) =>
    constraints.reduce((sum, row) => sum + (row[i] ?? 0) * (row[j] ?? 0), 0)));
  for (let i = 0; i < 8; i++) {
    const pivot = rows.slice(i).sort((a, b) => Math.abs(b[i] ?? 0) - Math.abs(a[i] ?? 0))[0];
    const line = rows[i];
    const factor = pivot?.[i] ?? 0;
    if (!pivot || !line || Math.abs(factor) < 1e-8) throw missingMarkers();
    rows[rows.indexOf(pivot)] = line;
    rows[i] = pivot;
    rows[i] = pivot.map(value => value / factor);
    const unit = rows[i];
    if (!unit) throw missingMarkers();
    for (const [j, row] of rows.entries()) {
      if (j !== i) rows[j] = row.map((value, k) => value - (row[i] ?? 0) * (unit[k] ?? 0));
    }
  }
  const at = (i: number) => rows[i]?.[8] ?? 0;
  const a = at(0), b = at(1), c = at(2), d = at(3), e = at(4), f = at(5), g = at(6), h = at(7);
  if (mode === 'bilinear') return (x: number, y: number): Position => [a * x + b * y + c + g * x * y, d * x + e * y + f + h * x * y];
  return (x: number, y: number): Position => {
    const denominator = g * x + h * y + 1;
    return [(a * x + b * y + c) / denominator, (d * x + e * y + f) / denominator];
  };
}

export async function alignPdfReturn(input: {
  readonly clean: PaperRaster;
  readonly returned: PaperRaster;
  readonly sheet: { readonly width: number; readonly height: number };
  readonly marks: readonly LocateMark[];
  readonly decode: PdfReturnProtocol['decode'];
  readonly corners: Awaited<ReturnType<typeof findPdfMarkers>>['corners'];
}) {
  const { clean, returned, sheet, marks, decode, corners } = input;
  const { width, height } = clean;
  if (width === returned.width && height === returned.height && corners.every(({ corner, center }) => {
    const mark = marks[corner];
    return mark && Math.hypot((mark.x + mark.size / 2) * width / sheet.width - center[0],
      (mark.y + mark.size / 2) * height / sheet.height - center[1]) < 2;
  })) return { raster: returned, warped: false };
  // The archived PDF defines the physical QR geometry, including older marker sizes.
  const reference = await findPdfMarkers(clean, decode);
  const points = new Map(reference.corners.map(corner => [corner.corner, corner]));
  const from: Position[] = [], to: Position[] = [];
  for (const found of new Map(corners.map(corner => [corner.corner, corner])).values()) {
    const expected = points.get(found.corner);
    if (!expected) continue;
    if (expected.text.toUpperCase() !== found.text.toUpperCase()) throw missingMarkers();
    for (const [i, observed] of found.quad.entries()) {
      const edge = expected.quad[i];
      if (!edge) continue;
      from.push([edge[0] / width, edge[1] / height]);
      to.push([observed[0] / returned.width, observed[1] / returned.height]);
    }
  }
  if (from.length < 12) throw missingMarkers();
  let project = fitTransform(from, to, 'perspective');
  // Some camera apps stretch opposite edges independently. Compare all 16 observed
  // QR vertices so residual distortion does not turn printed grid lines into pen strokes.
  if (from.length === 16) {
    const stretched = fitTransform(from, to, 'bilinear');
    const error = (map: typeof project) => from.reduce((total, [x, y], i) => {
      const [u, v] = map(x, y);
      const observed = to[i]!;
      return total + ((u - observed[0]) * returned.width) ** 2 + ((v - observed[1]) * returned.height) ** 2;
    }, 0);
    if (error(stretched) < error(project)) project = stretched;
  }
  const data = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const [u, v] = project(x / width, y / height);
    const i = Math.round(u * returned.width), j = Math.round(v * returned.height);
    if (i < 0 || j < 0 || i >= returned.width || j >= returned.height) continue;
    const source = (j * returned.width + i) * 4;
    const dest = (y * width + x) * 4;
    data[dest] = returned.data[source] ?? 255;
    data[dest + 1] = returned.data[source + 1] ?? 255;
    data[dest + 2] = returned.data[source + 2] ?? 255;
  }
  return { raster: { width, height, data }, warped: true };
}
