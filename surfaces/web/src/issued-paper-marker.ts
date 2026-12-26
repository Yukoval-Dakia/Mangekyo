import { captureFileLimit } from './ui/CaptureInputs';

// MK1 四角标记见 capture/views/anchored-pdf。只在设备上读取页码，不通过回收接口试探用途授权。
const marker = /^MK1\.([0-9A-HJKMNP-TV-Z]{26})\.[0-9A-HJKMNP-TV-Z]{26}\.[1-9]\d*\.([1-9]\d*)\.[\da-fA-F]{64}\.[0-3]$/;

// 允许 4032×3024 手机原片。RGBA 原图最多 64 MiB，缩放画布最多 2000²，超长全景图走手选。
const withinBudget = (width: number, height: number) =>
  width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 16 * 1024 * 1024;

function jpegSizeAllowed(data: DataView) {
  if (data.getUint16(0) !== 0xffd8) return false;
  for (let offset = 2; offset + 4 <= data.byteLength;) {
    if (data.getUint8(offset++) !== 0xff) return false;
    while (offset < data.byteLength && data.getUint8(offset) === 0xff) offset++;
    if (offset + 3 > data.byteLength) return false;
    const marker = data.getUint8(offset++);
    const size = data.getUint16(offset);
    if (size < 2 || offset + size > data.byteLength) return false;
    if (marker >= 0xc0 && marker <= 0xc2) {
      return size >= 11 && size === 8 + 3 * data.getUint8(offset + 7) &&
        withinBudget(data.getUint16(offset + 5), data.getUint16(offset + 3));
    }
    // 仅跳过带长度的 APP、量化表、霍夫曼表、重启间隔与注释，不搜索压缩数据中的伪帧头。
    if (!(marker >= 0xe0 && marker <= 0xef) && ![0xdb, 0xc4, 0xdd, 0xfe].includes(marker)) return false;
    offset += size;
  }
  return false;
}

function webpSizeAllowed(data: DataView, fileSize: number) {
  if (data.byteLength < 25 || data.getUint32(0) !== 0x52494646 || data.getUint32(8) !== 0x57454250 ||
      data.getUint32(4, true) + 8 !== fileSize) return false;
  const uint24 = (offset: number) => data.getUint16(offset, true) + (data.getUint8(offset + 2) << 16);
  const extended = data.getUint32(12) === 0x56503858; // VP8X
  if (extended && (data.byteLength < 30 || data.getUint32(16, true) !== 10 || (data.getUint8(20) & 2))) return false;
  // 扩展 WebP 的 ICC/透明度元数据可能排在帧前。拒绝动画，并同时核对画布与首帧，不能只信画布声明。
  const valid = (w: number, h: number) => withinBudget(w, h) &&
    (!extended || (uint24(24) + 1 === w && uint24(27) + 1 === h));
  for (let offset = extended ? 30 : 12; offset + 8 <= data.byteLength;) {
    const chunk = data.getUint32(offset), size = data.getUint32(offset + 4, true);
    const start = offset + 8;
    offset = start + size + size % 2;
    if (offset > fileSize || (!extended && offset !== fileSize)) return false;
    if (extended && (chunk === 0x49434350 || chunk === 0x414c5048)) continue;
    if (chunk === 0x5650384c && size >= 5 && data.getUint8(start) === 0x2f) {
      const bits = data.getUint32(start + 1, true);
      return valid((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    return chunk === 0x56503820 && size >= 10 && (data.getUint32(start + 2) & 0xffffff) === 0x9d012a &&
      valid(data.getUint16(start + 6, true) & 0x3fff, data.getUint16(start + 8, true) & 0x3fff);
  }
  return false;
}

async function photoSizeAllowed(photo: Blob) {
  if (!photo.size || photo.size > captureFileLimit || !['image/png', 'image/jpeg', 'image/webp'].includes(photo.type)) return false;
  // JPEG 的 EXIF 可在帧头之前。读不到完整帧头即退回手选。
  const data = new DataView(await photo.slice(0, photo.type === 'image/png' ? 33 : 512 * 1024).arrayBuffer());
  if (data.byteLength < 12) return false;
  if (photo.type === 'image/jpeg') return jpegSizeAllowed(data);
  if (photo.type === 'image/png') {
    return data.byteLength >= 33 && data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a &&
      data.getUint32(8) === 13 && data.getUint32(12) === 0x49484452 &&
      withinBudget(data.getUint32(16), data.getUint32(20));
  }
  return webpSizeAllowed(data, photo.size);
}

export async function scanPaperPhoto<T>(photo: Blob, scan: (
  context: CanvasRenderingContext2D, decode: typeof import('jsqr')['default'],
) => T | Promise<T>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!await photoSizeAllowed(photo).catch(() => false)) return 'unknown';
  signal?.throwIfAborted();
  if (typeof createImageBitmap !== 'function') return 'unknown';
  const image = await createImageBitmap(photo).catch(() => null);
  if (!image) return 'unknown';
  let canvas: HTMLCanvasElement | undefined;
  try {
    signal?.throwIfAborted();
    if (!withinBudget(image.width, image.height)) return 'unknown';
    canvas = document.createElement('canvas');
    const scale = Math.min(1, 2000 / Math.max(image.width, image.height));
    const width = canvas.width = Math.max(1, Math.round(image.width * scale));
    const height = canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return 'unknown';
    context.drawImage(image, 0, 0, width, height);
    const { default: jsQR } = await import('jsqr');
    signal?.throwIfAborted();
    return await scan(context, jsQR);
  } finally {
    image.close();
    if (canvas) canvas.width = canvas.height = 0;
  }
}

export async function readPaperPage(photo: Blob, issuanceId: string, pageCount: number) {
  return scanPaperPhoto<number | 'mismatch' | 'unknown'>(photo, (context, jsQR) => {
    const { width, height } = context.canvas;
    const w = Math.ceil(width / 2), h = Math.ceil(height / 2);
    let found: number | undefined;
    for (const x of [0, width - w]) {
      for (const y of [0, height - h]) {
        const { data } = context.getImageData(x, y, w, h);
        const match = marker.exec(jsQR(data, w, h, { inversionAttempts: 'dontInvert' })?.data ?? '');
        if (!match) continue;
        const page = Number(match[2]);
        if (match[1] !== issuanceId || page > pageCount || (found && found !== page)) return 'mismatch';
        found = page;
      }
    }
    return found ?? 'unknown';
  });
}
