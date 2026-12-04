// Pure ES2024 SSE codec (zero node:*, pg, or zod imports; safe for browser bundles).

export const SSE_RESPONSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
} as const;

export type SseFrame = { readonly event: string; readonly id?: string; readonly retry?: number; readonly data: string };
export type SseParseErrorCode = 'missing_body' | 'stream_too_large' | 'frame_too_large' | 'line_too_large' | 'incomplete_event' | 'aborted';

export class SseParseError extends Error {
  readonly code: SseParseErrorCode;
  constructor(code: SseParseErrorCode, message: string) {
    super(message);
    this.name = 'SseParseError';
    this.code = code;
  }
}

export type SseParserOptions = { readonly maxFrameBytes?: number; readonly maxLineBytes?: number; readonly ignoreEmptyData?: boolean };
export type ReadSseOptions = SseParserOptions & {
  readonly maxStreamBytes?: number;
  readonly onActivity?: () => void;
  readonly signal?: AbortSignal;
  readonly strictEof?: boolean;
};
export type SseFrameCallback = (frame: SseFrame) => boolean | void | Promise<boolean | void>;

const encoder = new TextEncoder();
const utf8Bytes = (text: string): number => encoder.encode(text).byteLength;

export const formatSseComment = (comment = 'keepalive'): string => `: ${comment.replace(/[\r\n]+/g, ' ')}\n\n`;

export function formatSseFrame(input: { readonly event?: string; readonly id?: string | number; readonly data: unknown; readonly retryMs?: number }): string {
  let out = '';
  if (input.retryMs !== undefined && Number.isFinite(input.retryMs) && input.retryMs >= 0) out += `retry: ${Math.trunc(input.retryMs)}\n`;
  if (input.id !== undefined && input.id !== '') {
    const idText = String(input.id).replace(/[\r\n]+/g, '');
    if (idText) out += `id: ${idText}\n`;
  }
  if (input.event) out += `event: ${input.event.replace(/[\r\n]+/g, '')}\n`;
  const serialized = typeof input.data === 'string' ? input.data : JSON.stringify(input.data);
  for (const line of serialized.split(/\r\n|\r|\n/)) out += `data: ${line}\n`;
  return `${out}\n`;
}

function createFieldAccumulator(options: SseParserOptions) {
  const maxFrameBytes = options.maxFrameBytes ?? Number.POSITIVE_INFINITY;
  const ignoreEmptyData = options.ignoreEmptyData ?? false;
  let eventName = 'message';
  let eventId: string | undefined;
  let retry: number | undefined;
  let dataLines: string[] = [];
  let frameBytes = 0;

  const reset = () => {
    eventName = 'message';
    eventId = undefined;
    retry = undefined;
    dataLines = [];
    frameBytes = 0;
  };
  const takeFrame = (): SseFrame | null => {
    if (dataLines.length === 0) { reset(); return null; }
    const data = dataLines.join('\n');
    const frame: SseFrame = { event: eventName, data, ...(eventId !== undefined ? { id: eventId } : {}), ...(retry !== undefined ? { retry } : {}) };
    reset();
    return ignoreEmptyData && !data.trim() ? null : frame;
  };
  const acceptLine = (currentLine: string): SseFrame | null => {
    if (currentLine === '') return takeFrame();
    if (currentLine.startsWith(':')) return null;
    const colon = currentLine.indexOf(':');
    const field = colon === -1 ? currentLine : currentLine.slice(0, colon);
    let value = colon === -1 ? '' : currentLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      frameBytes += utf8Bytes(value);
      if (frameBytes > maxFrameBytes) throw new SseParseError('frame_too_large', 'SSE event exceeds byte limit');
      dataLines.push(value);
    } else if (field === 'event') eventName = value || 'message';
    else if (field === 'id' && !value.includes('\0')) eventId = value;
    else if (field === 'retry' && /^\d+$/.test(value)) retry = Number(value);
    return null;
  };
  return { acceptLine, takeFrame, hasData: () => dataLines.length > 0 };
}

export function createSseParser(onFrame: SseFrameCallback, options: SseParserOptions = {}) {
  const maxLineBytes = options.maxLineBytes ?? options.maxFrameBytes ?? Number.POSITIVE_INFINITY;
  const acc = createFieldAccumulator(options);
  let line = '';
  let lineBytes = 0;
  let pendingCr = false;
  let stopped = false;

  const emitLine = async (completed: string) => {
    const frame = acc.acceptLine(completed);
    if (frame && (await onFrame(frame)) === true) stopped = true;
  };
  const takeLine = () => {
    const c = line;
    line = '';
    lineBytes = 0;
    return c;
  };
  const appendPart = (piece: string) => {
    lineBytes += utf8Bytes(piece);
    if (lineBytes > maxLineBytes) throw new SseParseError('line_too_large', 'SSE line exceeds byte limit');
    line += piece;
  };

  async function feed(chunk: string): Promise<boolean> {
    let segStart = 0;
    for (let i = 0; i < chunk.length && !stopped; i++) {
      const ch = chunk[i]!;
      if (pendingCr) {
        pendingCr = false;
        await emitLine(takeLine());
        if (stopped) return true;
        if (ch === '\n') { segStart = i + 1; continue; }
      }
      if (ch === '\r' || ch === '\n') {
        if (i > segStart) appendPart(chunk.slice(segStart, i));
        segStart = i + 1;
        if (ch === '\r') pendingCr = true;
        else await emitLine(takeLine());
      }
    }
    if (!stopped && segStart < chunk.length) appendPart(chunk.slice(segStart));
    return stopped;
  }

  async function flush(flushOptions: { readonly strictEof?: boolean } = {}): Promise<void> {
    if (stopped) return;
    if (pendingCr) {
      pendingCr = false;
      await emitLine(takeLine());
      if (stopped) return;
    }
    if (flushOptions.strictEof) {
      if (line.trim() || acc.hasData()) throw new SseParseError('incomplete_event', 'Incomplete SSE event at end of stream');
      return;
    }
    if (line !== '') {
      await emitLine(takeLine());
      if (stopped) return;
    }
    const trailing = acc.takeFrame();
    if (trailing && (await onFrame(trailing)) === true) stopped = true;
  }

  return { feed, flush, isStopped: () => stopped };
}

export function parseSseText(raw: string, options: SseParserOptions = {}): SseFrame[] {
  const maxLineBytes = options.maxLineBytes ?? options.maxFrameBytes ?? Number.POSITIVE_INFINITY;
  const acc = createFieldAccumulator(options);
  const frames: SseFrame[] = [];
  for (const currentLine of raw.split(/\r\n|\r|\n/)) {
    if (utf8Bytes(currentLine) > maxLineBytes) throw new SseParseError('line_too_large', 'SSE line exceeds byte limit');
    const frame = acc.acceptLine(currentLine);
    if (frame) frames.push(frame);
  }
  const trailing = acc.takeFrame();
  if (trailing) frames.push(trailing);
  return frames;
}

export async function readSseFrames(response: Response, onFrame: SseFrameCallback, options: ReadSseOptions = {}): Promise<void> {
  if (!response.body) throw new SseParseError('missing_body', 'SSE response has no body');
  const maxStreamBytes = options.maxStreamBytes ?? Number.POSITIVE_INFINITY;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parser = createSseParser(onFrame, options);
  let totalBytes = 0;
  const onAbort = () => { void reader.cancel().catch(() => undefined); };
  if (options.signal) {
    if (options.signal.aborted) {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      throw new SseParseError('aborted', 'SSE stream aborted');
    }
    options.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    while (!parser.isStopped()) {
      if (options.signal?.aborted) throw new SseParseError('aborted', 'SSE stream aborted');
      const { done, value } = await reader.read();
      if (options.signal?.aborted) throw new SseParseError('aborted', 'SSE stream aborted');
      if (value && value.byteLength > 0) {
        options.onActivity?.();
        totalBytes += value.byteLength;
        if (totalBytes > maxStreamBytes) throw new SseParseError('stream_too_large', 'SSE stream exceeds byte limit');
      }
      const decoded = decoder.decode(value, { stream: !done });
      if (decoded) await parser.feed(decoded);
      if (done) break;
    }
    if (!parser.isStopped()) await parser.flush({ strictEof: options.strictEof ?? false });
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
