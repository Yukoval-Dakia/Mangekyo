// MK1 四角标记见 capture/views/anchored-pdf。只在设备上读取页码，不通过回收接口试探用途授权。
const marker = /^MK1\.([0-9A-HJKMNP-TV-Z]{26})\.[0-9A-HJKMNP-TV-Z]{26}\.[1-9]\d*\.([1-9]\d*)\.[\da-fA-F]{64}\.[0-3]$/;

export async function scanPaperPhoto<T>(photo: Blob, scan: (
  context: CanvasRenderingContext2D, decode: typeof import('jsqr')['default'],
) => T | Promise<T>) {
  if (!photo.type.startsWith('image/')) return 'unknown';
  const image = await createImageBitmap(photo).catch(() => null);
  if (!image) return 'unknown';
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2000 / Math.max(image.width, image.height));
    const width = canvas.width = Math.round(image.width * scale);
    const height = canvas.height = Math.round(image.height * scale);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return 'unknown';
    context.drawImage(image, 0, 0, width, height);
    const { default: jsQR } = await import('jsqr');
    return await scan(context, jsQR);
  } finally {
    image.close();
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
