import { afterEach, expect, it, vi } from 'vitest';
import { authorTextbookWithModel } from '@mangekyo/teaching/skills/textbook-author-skill';
import { DEFAULT_HEARTBEAT_STALL_TIMEOUT_MS, lanePolicy } from '@mangekyo/temporal';
import { runWithActivityHeartbeat } from '../../../../executors/temporal/src/activity-heartbeat.ts';
import { authoringTransport } from '../endpoint-kit.ts';

const intervalMs = lanePolicy('user-async').heartbeatIntervalMs;
const stallTimeoutMs = DEFAULT_HEARTBEAT_STALL_TIMEOUT_MS;
const provider = { baseUrl: 'https://model.example/v1', apiKey: 'fixture', model: 'test' };
const generate = (signal?: AbortSignal) => authorTextbookWithModel({ topic: '楞次定律' }, {
  provider, transport: authoringTransport, ...(signal && { signal }),
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('MAN-290 keeps a textbook stream alive beyond the stall window on reasoning and text bytes alone', async () => {
  vi.useFakeTimers();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }), {
    headers: { 'content-type': 'text/event-stream' },
  });
  const send = vi.fn(async () => response);
  vi.stubGlobal('fetch', send);
  const beats = vi.fn();
  const result = runWithActivityHeartbeat(generate, { intervalMs, stallTimeoutMs, sendHeartbeat: beats });
  const chunk = (delta: Record<string, string>, finish_reason?: string) => {
    const data = JSON.stringify({ choices: [{ delta, finish_reason }] });
    stream.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
  };
  for (let i = 0; i < 12; i++) {
    await vi.advanceTimersByTimeAsync(45_000);
    chunk(i < 6 ? { reasoning_content: '分析磁通量变化' } : { content: ' ' });
  }
  expect(beats).toHaveBeenCalledTimes(540_000 / intervalMs);
  chunk({ content: JSON.stringify({
    title: '楞次定律', summary: '感应电流的方向',
    sections: [
      { kind: 'overview', heading: '变化', body: '先判断穿过线圈的磁通量如何变化。' },
      { kind: 'example', heading: '举例', body: '磁铁靠近线圈时，感应电流产生的磁场阻碍这种变化。' },
    ],
  }) }, 'stop');
  stream.close();
  await expect(result).resolves.toMatchObject({ draft: { title: '楞次定律' } });
  expect(send).toHaveBeenCalledTimes(1);
});

it('MAN-290 times out a silent paid stream without a second POST', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async () => new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } }));
  vi.stubGlobal('fetch', send);
  const result = runWithActivityHeartbeat(generate, { intervalMs, stallTimeoutMs, sendHeartbeat: vi.fn() });
  const failed = expect(result).rejects.toThrow(/超时/);
  await vi.advanceTimersByTimeAsync(stallTimeoutMs);
  await failed;
  expect(send).toHaveBeenCalledTimes(1);
});
