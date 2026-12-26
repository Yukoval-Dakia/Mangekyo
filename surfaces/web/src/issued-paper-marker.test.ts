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

const large = Object.defineProperty(png(600, 800), 'size', { value: 25 * 1024 * 1024 + 1 });
const jpeg = (w: number) => new Blob([Uint8Array.of(
  255, 216, 255, 225, 0, 4, 0, 0, 255, 194, 0, 11, 8, 11, 208, w >> 8, w, 1, 1, 17, 0,
)], { type: 'image/jpeg' });

it.each([
  ['PNG 零宽', png(0, 100)],
  ['PNG 宽度超限', png(8193, 10)],
  ['PNG 高度超限', png(10, 8193)],
  ['PNG 4096×4097 总像素超限', png(4096, 4097)],
  ['文件字节超限', large],
  ['JPEG 单边超限', jpeg(8193)],
  ['截断 PNG', new Blob([new Uint8Array(8)], { type: 'image/png' })],
  ['错误媒体类型', new Blob([png(20, 20)], { type: 'image/svg+xml' })],
] as const)('MAN-454 拒绝不可信或超限的原始尺寸，%s 不进入位图解码', async (reason, photo) => {
  const decode = vi.fn().mockRejectedValue(new Error('不应尝试解码'));
  vi.stubGlobal('createImageBitmap', decode);
  const page = await readPaperPage(photo, 'id', 1);
  expect(decode, reason).not.toHaveBeenCalled();
  expect(page).toBe('unknown');
});

it('MAN-454 预算内缩放，退出时释放位图和画布', async () => {
  const close = vi.fn();
  const decode = vi.fn(async () => ({ width: 4032, height: 3024, close }));
  vi.stubGlobal('createImageBitmap', decode);
  const drawImage = vi.fn();
  const canvas = { width: 0, height: 0, getContext: () => ({ canvas, drawImage }) };
  vi.stubGlobal('document', { createElement: () => canvas });
  expect(await scanPaperPhoto(png(8192, 2048), ctx => ctx.canvas.width)).toBe(2000);
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 2000, 1500);
  await expect(scanPaperPhoto(jpeg(4032), () => { throw Error('qr'); })).rejects.toThrow('qr');
  const abort = new AbortController();
  decode.mockImplementationOnce(async () => {
    abort.abort();
    return { width: 22, height: 42, close };
  });
  await expect(scanPaperPhoto(png(22, 42), vi.fn(), abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(close).toHaveBeenCalledTimes(3);
  expect(canvas).toMatchObject({ width: 0, height: 0 });
});
