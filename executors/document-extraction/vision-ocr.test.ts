import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  extractPhotoWithVisionOrFallback, readPreparedVisionImage,
  type PhotoVisionExtractionInput, type VisionLlmConfig,
} from './vision-ocr.ts';

const png = () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).png().toBuffer();
const reply = (content: string, finishReason = 'stop') =>
  Response.json({ choices: [{ message: { content }, finish_reason: finishReason }] });
const okJson = JSON.stringify({ version: 'v1', questions: [{ number: '1' }], warnings: [] });
const visionConfig: VisionLlmConfig = { baseUrl: 'https://v.test', model: 'm' };
const base = async (cfg: VisionLlmConfig = visionConfig): Promise<PhotoVisionExtractionInput> => ({
  bytes: await png(), storedPath: 'x.png', textLimit: 500, visionConfig: cfg,
  fallbackExtractLocal: async () => ({
    status: 'ok', method: 'vision', text: '本地', error: null, warnings: [], pages: 1, truncated: false, characterCount: 2,
  }),
});
const tokens = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body)).max_tokens as number;

it('retries once on empty content and doubles max_tokens + salvages truncated questions on length', async () => {
  const emptyRetry = vi.fn().mockResolvedValueOnce(reply('')).mockResolvedValueOnce(reply(okJson));
  const res1 = await extractPhotoWithVisionOrFallback({ ...(await base()), fetch: emptyRetry });
  expect([res1.kind, emptyRetry.mock.calls.length]).toEqual(['vision_llm', 2]);

  const partial = '{"version":"vision-paper-ocr-v1","questions":[{"number":"1","stem":"S1"},{"number":"2","stem":"cut';
  const truncRetry = vi.fn().mockResolvedValueOnce(reply(partial, 'length')).mockResolvedValueOnce(reply(partial, 'length'));
  const res2 = await extractPhotoWithVisionOrFallback({ ...(await base()), fetch: truncRetry });
  expect([res2, truncRetry.mock.calls.map(tokens)]).toMatchObject([
    { kind: 'vision_llm', parsed: { questions: [expect.anything()], warnings: [expect.stringContaining('已保留前 1 道')] } },
    [16_384, 32_768],
  ]);
});

it('caps rejected provider bodies instead of buffering the whole error payload', async () => {
  let pulled = 0;
  const chunk = new Uint8Array(4 * 1024).fill(120);
  const body = new ReadableStream<Uint8Array>({ pull(controller) {
    if (pulled >= 64 * 1024) return controller.close();
    pulled += chunk.byteLength;
    controller.enqueue(chunk);
  } });
  const send = vi.fn(async () => new Response(body, { status: 500, headers: { 'content-type': 'text/plain' } }));
  await expect(readPreparedVisionImage({ mediaType: 'image/png', data: '' }, {
    visionConfig, systemPrompt: 's', userPrompt: 'u', parseStructuredOutput: value => value as unknown,
    fetch: send as typeof fetch,
  })).rejects.toThrow();
  expect(pulled).toBeLessThan(64 * 1024);
});

it('keeps the MAN-25 no-resend contract for unclear vision transport failures', async () => {
  const broken = vi.fn(async () => { throw new TypeError('socket destroyed'); });
  const res = await extractPhotoWithVisionOrFallback({ ...(await base()), fetch: broken as typeof fetch });
  expect([res.kind, broken.mock.calls.length]).toEqual(['vision_fallback', 1]);
});
