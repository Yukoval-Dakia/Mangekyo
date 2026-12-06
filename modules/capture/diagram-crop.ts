import { captureInt, captureRecord, sha256 } from './parse.ts';

export type PaperPoint = readonly [number, number];
export type PaperBox = readonly [number, number, number, number];
export type DiagramCropRef = {
  readonly sha256: string;
  readonly rasterSha256?: string;
  readonly page: number;
  readonly bbox: PaperBox;
};

export function paperPoint(value: unknown): PaperPoint | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [x, y]: unknown[] = value;
  return typeof x === 'number' && typeof y === 'number' && Number.isInteger(x) && Number.isInteger(y) &&
    x >= 0 && y >= 0 && x <= 1000 && y <= 1000 ? [x, y] : undefined;
}

export function paperBox(value: unknown): PaperBox | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const from = paperPoint(value.slice(0, 2));
  const to = paperPoint(value.slice(2));
  return from && to && from[0] < to[0] && from[1] < to[1] ? [from[0], from[1], to[0], to[1]] : undefined;
}

export function parseDiagramCropRef(value: unknown): DiagramCropRef {
  const row = captureRecord(value, '图式裁切引用无效。');
  const bbox = paperBox(row.bbox);
  if (!bbox) throw new Error('图式裁切引用无效。');
  const hash = sha256(row.sha256, '图式裁切引用无效。');
  const page = captureInt(row.page, 1, 1000, '', '图式裁切引用无效。');
  const rasterSha256 = row.rasterSha256 === undefined ? undefined : sha256(row.rasterSha256, '图式裁切图像指纹无效。');
  return { sha256: hash, page, bbox, ...(rasterSha256 === undefined ? {} : { rasterSha256 }) };
}

export function diagramBoxInEncodedPage([left, top, right, bottom]: PaperBox, orientation: number | null): PaperBox {
  switch (orientation) {
    case 2: return [1000 - right, top, 1000 - left, bottom];
    case 3: return [1000 - right, 1000 - bottom, 1000 - left, 1000 - top];
    case 4: return [left, 1000 - bottom, right, 1000 - top];
    case 5: return [top, left, bottom, right];
    case 6: return [top, 1000 - right, bottom, 1000 - left];
    case 7: return [1000 - bottom, 1000 - right, 1000 - top, 1000 - left];
    case 8: return [1000 - bottom, left, 1000 - top, right];
    default: return [left, top, right, bottom];
  }
}
