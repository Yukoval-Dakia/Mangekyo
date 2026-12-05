export type PaperPoint = readonly [number, number];
export type PaperBox = readonly [number, number, number, number];
export type DiagramCropRef = {
  readonly sha256: string;
  readonly rasterSha256?: string;
  readonly page: number;
  /** Per-mille coordinates of the retained encoded page, before any resizing. */
  readonly bbox: PaperBox;
};

export function paperPoint(value: unknown): PaperPoint | undefined {
  if (!Array.isArray(value) || value.length !== 2) return;
  const [x, y]: unknown[] = value;
  if (typeof x === 'number' && typeof y === 'number' && Number.isInteger(x) && Number.isInteger(y) &&
    x >= 0 && y >= 0 && x <= 1000 && y <= 1000) return [x, y];
  return undefined;
}

export function paperBox(value: unknown): PaperBox | undefined {
  if (!Array.isArray(value) || value.length !== 4) return;
  const from = paperPoint(value.slice(0, 2));
  const to = paperPoint(value.slice(2));
  if (from && to && from[0] < to[0] && from[1] < to[1]) return [from[0], from[1], to[0], to[1]];
  return undefined;
}

export function parseDiagramCropRef(value: unknown): DiagramCropRef {
  if (!value || typeof value !== 'object' || !('sha256' in value) || !('page' in value) || !('bbox' in value))
    throw new Error('图式裁切引用无效。');
  const { sha256, page } = value;
  const bbox = paperBox(value.bbox);
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
      typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 1000 || !bbox)
    throw new Error('图式裁切引用无效。');
  const raster = 'rasterSha256' in value ? value.rasterSha256 : undefined;
  if (raster !== undefined && (typeof raster !== 'string' || !/^[a-f0-9]{64}$/.test(raster)))
    throw new Error('图式裁切图像指纹无效。');
  return { sha256, page, bbox, ...(raster === undefined ? {} : { rasterSha256: raster }) };
}

/** EXIF orientation maps the OCR preview back onto the retained encoded pixels. */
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
