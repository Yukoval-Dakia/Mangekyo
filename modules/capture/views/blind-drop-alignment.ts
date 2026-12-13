import { paperBox, paperPoint, type PaperBox, type PaperPoint } from './diagram-crop.ts';

/** Map a rectangle inside the four marker centers onto the photographed sheet. */
export function alignBlindDropRegion(corners: unknown, region: unknown): PaperBox | undefined {
  if (!Array.isArray(corners) || corners.length !== 4) return;
  const [a, b, c, d] = corners.map(paperPoint);
  const box = paperBox(region);
  if (!a || !b || !c || !d || !box) return;
  const cross = (p: PaperPoint, q: PaperPoint, r: PaperPoint) =>
    (q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]);
  const winding = [cross(a, b, c), cross(b, c, d), cross(c, d, a), cross(d, a, b)];
  if (!winding.every(value => value > 10_000) && !winding.every(value => value < -10_000)) return;
  const dx1 = b[0] - c[0], dx2 = d[0] - c[0], dy1 = b[1] - c[1], dy2 = d[1] - c[1];
  const sx = a[0] - b[0] + c[0] - d[0], sy = a[1] - b[1] + c[1] - d[1];
  const determinant = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / determinant;
  const h = (dx1 * sy - sx * dy1) / determinant;
  const project = (x: number, y: number): PaperPoint => {
    const u = x / 1000, v = y / 1000, scale = g * u + h * v + 1;
    return [
      ((b[0] - a[0] + g * b[0]) * u + (d[0] - a[0] + h * d[0]) * v + a[0]) / scale,
      ((b[1] - a[1] + g * b[1]) * u + (d[1] - a[1] + h * d[1]) * v + a[1]) / scale,
    ];
  };
  const [left, top, right, bottom] = box;
  const points = [project(left, top), project(right, top), project(right, bottom), project(left, bottom)];
  return paperBox([
    Math.floor(Math.min(...points.map(point => point[0]))), Math.floor(Math.min(...points.map(point => point[1]))),
    Math.ceil(Math.max(...points.map(point => point[0]))), Math.ceil(Math.max(...points.map(point => point[1]))),
  ]);
}
