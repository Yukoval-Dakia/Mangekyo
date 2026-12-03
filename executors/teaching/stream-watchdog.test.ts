import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProviderOutcome, requestCompletion } from './provider.ts';
import { createStreamWatchdog, runWithWatchdog } from './stream-watchdog.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const enc = new TextEncoder();
const sseChunk = (delta: string, finish?: string) => enc.encode(
  `data: ${JSON.stringify({ id: 'c1', model: 'm1', choices: [{ index: 0, delta: { content: delta }, finish_reason: finish ?? null }] })}\n\n`,
);
const sseOk = (text: string) => new Response(
  new ReadableStream({ start(c) { c.enqueue(sseChunk(text, 'stop')); c.enqueue(enc.encode('data: [DONE]\n\n')); c.close(); } }),
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);

describe('stream-watchdog & retries', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('triggers TTFT timeout, survives long active streams, and catches mid-stream stalls', async () => {
    const ttftDog = createStreamWatchdog({ ttftMs: 40, idleMs: 60 });
    await expect(runWithWatchdog(new Promise(() => {}), ttftDog, (r, m) => new Error(`${r}:${m}`), '模型'))
      .rejects.toThrow(/ttft:.*首字响应超时/);

    const liveDog = createStreamWatchdog({ ttftMs: 40, idleMs: 55 });
    const liveResult = await runWithWatchdog((async () => {
      for (let i = 0; i < 5; i++) { await sleep(22); liveDog.touch(); }
      return 'ok';
    })(), liveDog, (r, m) => new Error(`${r}:${m}`));
    expect(liveResult).toBe('ok');
    expect(liveDog.phase()).toBe('idle');

    const stallDog = createStreamWatchdog({ ttftMs: 80, idleMs: 40 });
    await expect(runWithWatchdog((async () => {
      await sleep(15);
      stallDog.touch();
      return await new Promise(() => {});
    })(), stallDog, (r, m) => new Error(`${r}:${m}`), '冷启动推演'))
      .rejects.toThrow(/idle:.*长时间无响应/);

    const ext = new AbortController();
    const abortDog = createStreamWatchdog({ ttftMs: 500, idleMs: 500, signal: ext.signal });
    setTimeout(() => ext.abort(), 15);
    await expect(runWithWatchdog(new Promise(() => {}), abortDog, (r, m) => new Error(`${r}:${m}`), '模型'))
      .rejects.toThrow(/aborted:.*已取消/);
  });

  it('keeps active SSE streams alive past ttft+idle and aborts stalled streams', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => new Response(new ReadableStream({
      async start(c) {
        for (const piece of ['a', 'b', 'c', 'd']) { await sleep(22); c.enqueue(sseChunk(piece)); }
        await sleep(22); c.enqueue(sseChunk('', 'stop')); c.enqueue(enc.encode('data: [DONE]\n\n')); c.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const ok = await requestCompletion('http://127.0.0.1:3425/v1/chat/completions', '{}', undefined, 'req-live', { ttftMs: 50, idleMs: 55, maxRetries: 0 });
    expect('content' in ok && ok.content).toBe('abcd');

    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => new Response(new ReadableStream({
      async start(c) { await sleep(15); c.enqueue(sseChunk('partial')); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    await expect(requestCompletion('http://127.0.0.1:3425/v1/chat/completions', '{}', undefined, 'req-stall', {
      ttftMs: 100, idleMs: 45, maxRetries: 0,
    })).rejects.toMatchObject({ code: 'provider_timeout', message: expect.stringContaining('长时间无响应') });
  });

  it('retries up to 5 times on transient errors/interruptions and fails fast on auth/billing', async () => {
    const retries: number[] = [];
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      if (calls === 2) return new Response('bad gateway', { status: 502 });
      if (calls === 3) return Response.json({ error: { message: 'rate limit exceeded' } }, { status: 429 });
      if (calls === 4) return new Response(new ReadableStream({ start(c) { c.enqueue(sseChunk('cut')); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      if (calls === 5) return new Response(new ReadableStream({ async start(c) { await sleep(10); c.enqueue(sseChunk('hang')); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      return sseOk('recovered');
    });
    const res = await requestCompletion('http://127.0.0.1:3425/v1/chat/completions', '{}', undefined, 'req-retry-ok', {
      ttftMs: 80, idleMs: 35, retryBaseDelayMs: 1,
      onRetry({ attempt }) { retries.push(attempt); },
    });
    expect('content' in res && res.content).toBe('recovered');
    expect(retries).toEqual([1, 2, 3, 4, 5]);
    expect(calls).toBe(6);

    // Exhausts 5 retries (6 total calls) on persistent 503.
    const spy503 = vi.spyOn(globalThis, 'fetch').mockClear().mockImplementation(async () => new Response('unavailable', { status: 503 }));
    await expect(requestCompletion('http://127.0.0.1:3425/v1/chat/completions', '{}', undefined, 'req-503', { retryBaseDelayMs: 1 }))
      .rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(spy503).toHaveBeenCalledTimes(6);

    // Auth / permission / balance fail immediately with 0 retries.
    for (const [status, body, expected] of [
      [401, '{"error":"invalid_api_key"}', /鉴权|权限/],
      [402, '{"error":"payment_required"}', /余额|额度/],
      [403, '{"error":"forbidden"}', /鉴权|权限/],
      [429, '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}', /余额|额度/],
    ] as const) {
      const spy = vi.spyOn(globalThis, 'fetch').mockClear().mockImplementation(async () => new Response(body, { status }));
      const out = await requestCompletion('http://127.0.0.1:3425/v1/chat/completions', '{}', undefined, `req-${status}`, { retryBaseDelayMs: 1 });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(() => checkProviderOutcome(out)).toThrow(expected);
    }
  });
});
