import { paperBox, paperPoint, type PaperBox, type PaperPoint } from './diagram-crop.ts';

const sheetWidth = 595;
const sheetHeight = 842;
const inset = 30;
const marks = [[inset, sheetHeight - inset], [sheetWidth - inset, sheetHeight - inset],
  [sheetWidth - inset, inset], [inset, inset]] as const;

/** A4 with four marked corners, clockwise starting at the top left. Dot count identifies the corner. */
export function blindDropAlignmentTemplatePdf() {
  const drawing = ['0 G 0 g 0.8 w', ...marks.flatMap(([x, y], index) => [
    `${x - 6} ${y - 6} 12 12 re S`,
    ...Array.from({ length: index + 1 }, (_, dot) =>
      `${x - 3 + dot % 2 * 4} ${y - 3 + Math.floor(dot / 2) * 4} 2 2 re f`),
  ])].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${sheetWidth} ${sheetHeight}] /Contents 4 0 R >>`,
    `<< /Length ${drawing.length + 1} >>\nstream\n${drawing}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  return pdf + `xref\n0 5\n0000000000 65535 f \n${offsets.map(offset =>
    `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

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
