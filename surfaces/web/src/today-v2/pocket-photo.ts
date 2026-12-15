import type { QRCode } from 'jsqr';
import { scanPaperPhoto } from '../issued-paper-marker';
import { captureFileLimit } from '../ui/CaptureInputs';
import type { PocketCheatSheetData } from './today-types';

type Reading = 'checked' | 'flagged' | 'blank' | 'unclear' | 'conflict';
export type PocketReadings = Map<string, Reading>;

// PK3 图版。以三个定位点测量每个码元的方向与大小，旋转后仍按纸面上下两格取样。
function readBoxes({ data, width, height }: ImageData, qr: QRCode, left: number, top: number): Reading {
  const { topLeftFinderPattern: a, topRightFinderPattern: b, bottomLeftFinderPattern: c } = qr.location;
  const unit = Math.hypot(b.x - a.x, b.y - a.y) / 18;
  if (qr.version !== 2 || unit < 2 || Math.hypot(c.x - a.x, c.y - a.y) < 36) return 'unclear';
  function light(x: number, y: number) {
    const u = (x - 3.5) / 18, v = (y - 3.5) / 18;
    const px = Math.floor(left + a.x + u * (b.x - a.x) + v * (c.x - a.x));
    const py = Math.floor(top + a.y + u * (b.y - a.y) + v * (c.y - a.y));
    if (px < 0 || px >= width || py < 0 || py >= height) return NaN;
    const i = (py * width + px) * 4;
    return (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
  }
  function box(y: number) {
    const surround = [light(28, y), light(42, y), light(35, y - 7), light(35, y + 7)];
    const paper = Math.min(...surround);
    if (!(paper > 115)) return 'unclear';
    // 四边都必须可辨，避免把邻近的正文或裁掉的方框当作标记。
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      let edge = 0;
      for (let t = -3; t <= 3; t++) {
        for (let r = 4; r <= 6; r += 0.3) {
          if (light(35 + dx * r + dy * t, y + dy * r + dx * t) < paper * 0.76) {
            edge++;
            break;
          }
        }
      }
      if (edge < 5) return 'unclear';
    }
    let ink = 0;
    for (let i = -6; i <= 6; i++) {
      for (let j = -6; j <= 6; j++) {
        if (light(35 + i / 2, y + j / 2) < paper * 0.78) ink++;
      }
    }
    return ink >= 28 ? 'marked' : ink <= 2 ? 'empty' : 'unclear';
  }
  const upper = box(5), lower = box(20);
  if (upper === 'unclear' || lower === 'unclear') return 'unclear';
  if (upper === 'marked') return lower === 'marked' ? 'conflict' : 'checked';
  return lower === 'marked' ? 'flagged' : 'blank';
}

export async function readPocketPhoto(file: File, sheet: PocketCheatSheetData, signal: AbortSignal) {
  if (!file.size || file.size > captureFileLimit) return 'unknown';
  const allowed = new Set(sheet.panels.flatMap(panel => panel.items.map(row => row.code)));
  return scanPaperPhoto<PocketReadings | 'unknown' | 'mismatch'>(file, async (context, decode) => {
    const { width, height } = context.canvas;
    const pixels = context.getImageData(0, 0, width, height);
    const readings: PocketReadings = new Map();
    const step = Math.ceil(Math.max(width, height) / 10);
    // 重叠分块，读出后遮住码，防止同一码在相邻区域重复计数。
    for (let y = 0; y < height; y += step) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      for (let x = 0; x < width; x += step) {
        signal.throwIfAborted();
        const w = Math.min(width - x, Math.ceil(step * 1.8)), h = Math.min(height - y, Math.ceil(step * 1.8));
        // 相邻两行可能处于同一个分块，遮掉已识别的码后再读。
        for (let pass = 0; pass < 3; pass++) {
          const qr = decode(context.getImageData(x, y, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
          if (!qr) break;
          const match = /^PK3:([A-F0-9]{26}):(PK-\d\d)$/.exec(qr.data);
          if (!match || match[1] !== sheet.version || !allowed.has(match[2]!)) return 'mismatch';
          const code = match[2]!;
          readings.set(code, readings.has(code) ? 'conflict' : readBoxes(pixels, qr, x, y));
          const { topLeftCorner: a, bottomRightCorner: b } = qr.location;
          const size = Math.hypot(a.x - b.x, a.y - b.y) * 0.8;
          context.fillStyle = 'white';
          context.fillRect(x + (a.x + b.x - size) / 2, y + (a.y + b.y - size) / 2, size, size);
        }
      }
    }
    return readings.size ? readings : 'unknown';
  });
}
