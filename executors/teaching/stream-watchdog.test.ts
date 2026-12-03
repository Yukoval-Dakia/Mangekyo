import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestCompletion, TeachingError } from './provider.ts';
import { createStreamWatchdog, runWithWatchdog } from './stream-watchdog.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('stream-watchdog', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('triggers TTFT timeout on silence, survives long active streams, and catches mid-stream stalls', async () => {
    const ttftDog = createStreamWatchdog({ ttftMs: 40, idleMs: 60 });
    await expect(runWithWatchdog(new Promise(() => {}), ttftDog, (r, m) => new Error(`${r}:${m}`), '模型'))
      .rejects.toThrow(/ttft:.*首字响应超时/);

    // Active stream lasting ~120ms (> ttftMs=40 and > idleMs=55) must succeed when touched every 25ms.
    const liveDog = createStreamWatchdog({ ttftMs: 40, idleMs: 55 });
    const liveResult = await runWithWatchdog((async () => {
      for (let i = 0; i < 5; i++) {
        await sleep(22);
        liveDog.touch();
      }
      return 'ok';
    })(), liveDog, (r, m) => new Error(`${r}:${m}`));
    expect(liveResult).toBe('ok');
    expect(liveDog.phase()).toBe('idle');

    // First chunk arrives in time, then stream stalls past idleMs -> idle timeout.
    const stallDog = createStreamWatchdog({ ttftMs: 80, idleMs: 40 });
    await expect(runWithWatchdog((async () => {
      await sleep(15);
      stallDog.touch();
      return await new Promise(() => {});
    })(), stallDog, (r, m) => new Error(`${r}:${m}`), '冷启动推演'))
      .rejects.toThrow(/idle:.*长时间无响应/);

    // External abort signal surfaces as 'aborted'.
    const ext = new AbortController();
    const abortDog = createStreamWatchdog({ ttftMs: 500, idleMs: 500, signal: ext.signal });
    setTimeout(() => ext.abort(), 15);
    await expect(runWithWatchdog(new Promise(() => {}), abortDog, (r, m) => new Error(`${r}:${m}`), '模型'))
      .rejects.toThrow(/aborted:.*已取消/);
  });

  it('keeps active SSE streams alive past ttftMs+idleMs in requestCompletion and aborts stalled streams', async () => {
    const encoder = new TextEncoder();
    const chunk = (delta: string, finish?: string) => encoder.encode(
      `data: ${JSON.stringify({ id: 'c1', model: 'm1', choices: [{ index: 0, delta: { content: delta }, finish_reason: finish ?? null }] })}\n\n`,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => new Response(new ReadableStream({
      async start(controller) {
        for (const piece of ['a', 'b', 'c', 'd']) {
          await sleep(22);
          controller.enqueue(chunk(piece));
        }
        await sleep(22);
        controller.enqueue(chunk('', 'stop'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));

    const ok = await requestCompletion('http://127.0.0.1:3425/v1/chat/completions', '{}', undefined, 'req-live', {
      ttftMs: 50,
      idleMs: 55,
    });
    expect('content' in ok && ok.content).toBe('abcd');

    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => new Response(new ReadableStream({
      async start(controller) {
        await sleep(15);
        controller.enqueue(chunk('partial'));
        // Never sends another chunk -> should trigger idle watchdog.
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));

    await expect(requestCompletion('http://127.0.0.1:3425/v1/chat/completions', '{}', undefined, 'req-stall', {
      ttftMs: 100,
      idleMs: 45,
    })).rejects.toMatchObject({ code: 'provider_timeout', message: expect.stringContaining('长时间无响应') });
    await expect(Promise.reject(new TeachingError('provider_timeout', 'ok'))).rejects.toBeInstanceOf(TeachingError);
  });
});
