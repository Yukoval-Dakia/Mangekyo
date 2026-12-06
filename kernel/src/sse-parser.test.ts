import { describe, expect, it } from 'vitest';
import {
  createSseParser,
  formatSseComment,
  formatSseFrame,
  parseSseText,
  readSseFrames,
  SseParseError,
  type SseFrame,
} from './sse-parser.ts';

function chunkedResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

describe('sse-parser', () => {
  it('handles split CRLF chunks, comments, multi-line data, id/event/retry, and format roundtrip', async () => {
    const frames: SseFrame[] = [];
    const parser = createSseParser(f => { frames.push(f); });
    await parser.feed(': keepalive\r');
    await parser.feed('\nid: 7\r\nevent: progress\r');
    await parser.feed('\nretry: 1500\r\ndata: line1\r\ndata: line2\r\n\r');
    await parser.feed('\n');
    await parser.flush({ strictEof: true });

    expect(frames).toEqual([{ event: 'progress', id: '7', retry: 1500, data: 'line1\nline2' }]);

    const formatted = formatSseComment('ping') + formatSseFrame({ event: 'done', id: 9, retryMs: 2000, data: { ok: true } });
    expect(parseSseText(formatted)).toEqual([{ event: 'done', id: '9', retry: 2000, data: '{"ok":true}' }]);
  });

  it('enforces stream, frame, line limits and strictEof in readSseFrames', async () => {
    const seen: SseFrame[] = [];
    let activity = 0;
    await readSseFrames(
      chunkedResponse(['event: a\ndata: 1\n\n', 'event: b\ndata: 2\n\n']),
      f => { seen.push(f); return f.event === 'a'; },
      { onActivity: () => { activity += 1; } },
    );
    expect(seen).toEqual([{ event: 'a', data: '1' }]);
    expect(activity).toBeGreaterThanOrEqual(1);

    await expect(
      readSseFrames(chunkedResponse(['data: 12345\ndata: 67890\n\n']), () => {}, { maxFrameBytes: 8, maxLineBytes: 64 }),
    ).rejects.toMatchObject({ name: 'SseParseError', code: 'frame_too_large' });

    await expect(
      readSseFrames(chunkedResponse(['data: too-big-line\n\n']), () => {}, { maxLineBytes: 8 }),
    ).rejects.toMatchObject({ name: 'SseParseError', code: 'line_too_large' });

    await expect(
      readSseFrames(chunkedResponse(['data: 1234567890\n\n']), () => {}, { maxStreamBytes: 6 }),
    ).rejects.toMatchObject({ name: 'SseParseError', code: 'stream_too_large' });

    await expect(
      readSseFrames(chunkedResponse(['data: unterminated']), () => {}, { strictEof: true }),
    ).rejects.toBeInstanceOf(SseParseError);
  });
});
