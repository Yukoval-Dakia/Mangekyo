import { afterEach, expect, it, vi } from 'vitest';
import { readPaperPage, scanPaperPhoto } from './issued-paper-marker';

function png(width: number, height: number) {
  const bytes = new DataView(new ArrayBuffer(33));
  bytes.setUint32(0, 0x89504e47);
  bytes.setUint32(4, 0x0d0a1a0a);
  bytes.setUint32(8, 13);
  bytes.setUint32(12, 0x49484452);
  bytes.setUint32(16, width);
  bytes.setUint32(20, height);
  bytes.setUint16(24, 0x0806);
  return new Blob([bytes], { type: 'image/png' });
}

afterEach(() => { vi.unstubAllGlobals(); });

it('MAN-454 拒绝不可信或超限的原始尺寸，预算内才解码，退出时释放位图和画布', async () => {
  const close = vi.fn(), decode = vi.fn(async () => ({ width: 4032, height: 3024, close }));
  vi.stubGlobal('createImageBitmap', decode);
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }) };
  vi.stubGlobal('document', { createElement: () => canvas });
  const large = Object.defineProperty(png(600, 800), 'size', { value: 25 * 1024 * 1024 + 1 });
  const jpeg = (w: number) => new Blob([Uint8Array.of(
    255, 216, 255, 225, 0, 4, 0, 0, 255, 194, 0, 11, 8, 11, 208, w >> 8, w, 1, 1, 17, 0,
  )], { type: 'image/jpeg' });
  for (const bad of [png(0, 100), png(8193, 10), png(4096, 4097), large, jpeg(8193),
    new Blob([new Uint8Array(8)], { type: 'image/png' }), new Blob([png(20, 20)], { type: 'image/svg+xml' })]) {
    expect(await readPaperPage(bad, 'id', 1)).toBe('unknown');
  }
  expect(decode).not.toHaveBeenCalled();
  expect(await scanPaperPhoto(png(8192, 2048), () => canvas.width)).toBe(2000);
  await expect(scanPaperPhoto(jpeg(4032), () => { throw Error('qr'); })).rejects.toThrow('qr');
  const abort = new AbortController();
  decode.mockImplementationOnce(async () => { abort.abort(); return { width: 22, height: 42, close }; });
  await expect(scanPaperPhoto(png(22, 42), vi.fn(), abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(close).toHaveBeenCalledTimes(3);
  expect(canvas.width).toBe(0);
});
