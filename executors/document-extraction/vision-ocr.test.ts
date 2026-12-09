import { expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  extractPhotoWithVisionOrFallback, readPreparedVisionImage, readVisionLlmConfigFromEnv,
  type PhotoVisionExtractionInput, type VisionLlmConfig,
} from './vision-ocr.ts';

const png = () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).png().toBuffer();
const reply = (content: string, finishReason = 'stop') =>
  Response.json({ choices: [{ message: { content }, finish_reason: finishReason }] });
const okJson = JSON.stringify({ version: 'v1', questions: [{ number: '1' }], warnings: [] });
const base = async (visionConfig: VisionLlmConfig = { baseUrl: 'https://v.test', model: 'm' }): Promise<PhotoVisionExtractionInput> => ({
  bytes: await png(),
  storedPath: 'x.png',
  textLimit: 500,
  visionConfig,
  fallbackExtractLocal: async () => ({ status: 'ok', method: 'vision', text: '本地', error: null, warnings: [], pages: 1, truncated: false, characterCount: 2 }),
});
const tokens = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body)).max_tokens as number;

it('clamps env timeout, rejects weak vision models, and falls back on small budget', async () => {
  expect(readVisionLlmConfigFromEnv({ MANGEKYO_VISION_OCR_BASE_URL: 'https://v.test', MANGEKYO_VISION_OCR_MODEL: 'm', MANGEKYO_VISION_OCR_TIMEOUT_MS: '999999' })?.timeoutMs).toBe(600_000);
  expect(readVisionLlmConfigFromEnv({ MANGEKYO_VISION_OCR_BASE_URL: 'https://v.test', MANGEKYO_VISION_OCR_MODEL: 'm', MANGEKYO_VISION_OCR_TIMEOUT_MS: 'bad' })?.timeoutMs).toBeUndefined();

  const weakFetch = vi.fn();
  const weak = await extractPhotoWithVisionOrFallback({ ...(await base({ baseUrl: 'https://v.test', model: 'gpt-4o-mini' })), fetch: weakFetch });
  expect(weak.kind).toBe('vision_fallback');
  expect(weakFetch).not.toHaveBeenCalled();

  const lowBudget = vi.fn().mockResolvedValueOnce(reply('')).mockResolvedValueOnce(reply(okJson));
  const small = await extractPhotoWithVisionOrFallback({ ...(await base({ baseUrl: 'https://v.test', model: 'm', timeoutMs: 15_000 })), fetch: lowBudget });
  expect(small.kind).toBe('vision_fallback');
  expect(lowBudget).toHaveBeenCalledTimes(1);
});

it('retries once on empty content and doubles max_tokens + salvages truncated questions on length', async () => {
  const emptyRetry = vi.fn().mockResolvedValueOnce(reply('')).mockResolvedValueOnce(reply(okJson));
  const res1 = await extractPhotoWithVisionOrFallback({ ...(await base()), fetch: emptyRetry });
  expect(res1.kind).toBe('vision_llm');
  expect(emptyRetry).toHaveBeenCalledTimes(2);

  const partial = '{"version":"vision-paper-ocr-v1","questions":[{"number":"1","stem":"S1"},{"number":"2","stem":"cut';
  const truncRetry = vi.fn().mockResolvedValueOnce(reply(partial, 'length')).mockResolvedValueOnce(reply(partial, 'length'));
  const res2 = await extractPhotoWithVisionOrFallback({ ...(await base()), fetch: truncRetry });
  expect(res2.kind).toBe('vision_llm');
  if (res2.kind === 'vision_llm') {
    expect((res2.parsed as { questions: unknown[]; warnings: string[] }).questions).toHaveLength(1);
    expect((res2.parsed as { warnings: string[] }).warnings[0]).toContain('已保留前 1 道');
  }
  expect(tokens(truncRetry.mock.calls[0]!)).toBe(16_384);
  expect(tokens(truncRetry.mock.calls[1]!)).toBe(32_768);
});

it('dispatches Anthropic vision OCR requests with multimodal base64 image blocks', async () => {
  const send = vi.fn(async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe('https://a.test/v1/messages');
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: Array<{ type: string; source?: { type: string } }> }> };
    expect(body.messages[0]?.content.some(b => b.type === 'image' && b.source?.type === 'base64')).toBe(true);
    return Response.json({ id: 'msg_1', type: 'message', model: 'claude-sonnet-5', stop_reason: 'end_turn', content: [{ type: 'text', text: okJson }], usage: { input_tokens: 100, output_tokens: 40 } });
  });
  const res = await extractPhotoWithVisionOrFallback({ ...(await base({ baseUrl: 'https://a.test', protocol: 'anthropic', model: 'claude-sonnet-5' })), fetch: send as typeof fetch });
  expect(res.kind).toBe('vision_llm');
  if (res.kind === 'vision_llm') expect(res.usage).toEqual({ promptTokens: 100, completionTokens: 40, totalTokens: 140 });
});

it('caps rejected provider bodies instead of buffering the whole error payload', async () => {
  let pulled = 0;
  const chunk = new Uint8Array(4 * 1024).fill(120);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= 64 * 1024) { controller.close(); return; }
      pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const send = vi.fn(async () => new Response(body, { status: 500, headers: { 'content-type': 'text/plain' } }));
  await expect(readPreparedVisionImage({ mediaType: 'image/png', data: '' }, {
    visionConfig: { baseUrl: 'https://v.test', model: 'm' },
    systemPrompt: 's', userPrompt: 'u', parseStructuredOutput: value => value as unknown,
    fetch: send as typeof fetch,
  })).rejects.toThrow();
  expect(pulled).toBeLessThan(64 * 1024);
});

it('falls back with the unified transport auth error mapping', async () => {
  const denied = vi.fn(async () => Response.json({ error: { message: 'invalid api key' } }, { status: 401 }));
  const res = await extractPhotoWithVisionOrFallback({ ...(await base()), fetch: denied as typeof fetch });
  expect(res.kind).toBe('vision_fallback');
  if (res.kind === 'vision_fallback') expect(res.fallbackReason).toContain('鉴权');
  expect(denied).toHaveBeenCalledTimes(1);
});

it('keeps the MAN-25 no-resend contract for unclear vision transport failures', async () => {
  const broken = vi.fn(async () => { throw new TypeError('socket destroyed'); });
  const res = await extractPhotoWithVisionOrFallback({ ...(await base()), fetch: broken as typeof fetch });
  expect(res.kind).toBe('vision_fallback');
  expect(broken).toHaveBeenCalledTimes(1);
});
