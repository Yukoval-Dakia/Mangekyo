import type { IncomingMessage, ServerResponse } from 'node:http';
import { formatSseComment, formatSseFrame, SSE_RESPONSE_HEADERS } from './sse-parser.ts';

export type SseWriterOptions = Readonly<{
  keepaliveMs?: number; retryMs?: number; headers?: Readonly<Record<string, string>>;
  keepaliveComment?: string; onKeepalive?: () => void; onClose?: () => void;
}>;
export interface SseWriter {
  write(chunk: string): Promise<boolean>;
  writeFrame(input: Readonly<{ event?: string; id?: string | number; data: unknown }>): Promise<boolean>;
  end(finalChunk?: string): void;
  destroy(): void;
  isClosed(): boolean;
  readonly closed: Promise<void>;
}
export type SequencedSseEvent = Readonly<{ seq: number; event: string; data: unknown }>;

export function createSseWriter(req: IncomingMessage | undefined, res: ServerResponse, options: SseWriterOptions = {}): SseWriter {
  let closed = false, resolveClosed!: () => void;
  const closedPromise = new Promise<void>(resolve => { resolveClosed = resolve; });
  const isClosed = () => closed || res.writableEnded || res.destroyed;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepalive);
    req?.off('close', cleanup);
    res.off('close', cleanup);
    options.onClose?.();
    resolveClosed();
  };
  req?.setTimeout?.(0);
  res.setTimeout?.(0);
  res.writeHead(200, { ...SSE_RESPONSE_HEADERS, ...(options.headers ?? {}) });
  res.flushHeaders?.();
  if (options.retryMs !== undefined && Number.isFinite(options.retryMs) && options.retryMs >= 0) {
    res.write(`retry: ${Math.trunc(options.retryMs)}\n\n`);
  }
  req?.once('close', cleanup);
  res.once('close', cleanup);
  const keepalive = setInterval(() => {
    if (isClosed()) return;
    if (!res.writableNeedDrain) res.write(formatSseComment(options.keepaliveComment ?? 'keepalive'));
    options.onKeepalive?.();
  }, options.keepaliveMs ?? 15_000);
  keepalive.unref?.();
  async function write(chunk: string): Promise<boolean> {
    if (isClosed()) return false;
    if (res.write(chunk)) return true;
    await new Promise<void>(resolve => {
      const ready = () => {
        res.off('drain', ready).off('close', ready);
        resolve();
      };
      res.once('drain', ready).once('close', ready);
    });
    return !isClosed();
  }
  return {
    write, writeFrame: input => write(formatSseFrame(input)), isClosed, closed: closedPromise,
    end(finalChunk?: string) {
      const canWrite = !isClosed();
      cleanup();
      if (canWrite) finalChunk !== undefined ? res.end(finalChunk) : res.end();
    },
    destroy() {
      cleanup();
      if (!res.destroyed) res.destroy();
    },
  };
}
export async function streamSequencedEvents<TEvent extends SequencedSseEvent>(options: Readonly<{
  req?: IncomingMessage; res: ServerResponse; afterSeq?: number;
  initialFrame?: Readonly<{ event: string; data: unknown; id?: string | number }>;
  readHistory: (afterSeq: number) => Promise<readonly TEvent[]>;
  subscribeLive: (onEvent: (ev: TEvent) => void, onReconnect?: () => void) => () => void;
  readTerminalFallback?: () => Promise<TEvent | null>;
  isTerminalEvent: (ev: TEvent) => boolean; writerOptions?: SseWriterOptions;
}>): Promise<void> {
  let unsubscribe: (() => void) | undefined, lastSent = Math.max(0, Math.trunc(options.afterSeq ?? 0));
  let replaying = true, writeChain = Promise.resolve();
  const buffered: TEvent[] = [];
  const detach = () => {
    unsubscribe?.();
    unsubscribe = undefined;
  };
  const writer = createSseWriter(options.req, options.res, {
    ...options.writerOptions, onClose: () => { detach(); options.writerOptions?.onClose?.(); },
  });
  const frameOf = (ev: TEvent) => formatSseFrame({ event: ev.event, data: ev.data, ...(ev.seq > 0 ? { id: ev.seq } : {}) });
  const writeOne = async (item: TEvent, forceEnd = false) => {
    if (writer.isClosed() || (item.seq > 0 && !forceEnd && item.seq <= lastSent)) return;
    if (item.seq > 0) lastSent = Math.max(lastSent, item.seq);
    if (forceEnd || options.isTerminalEvent(item)) writer.end(frameOf(item));
    else await writer.write(frameOf(item));
  };
  const enqueueEvent = (ev: TEvent, forceEnd = false) => {
    writeChain = writeChain.then(async () => {
      if (writer.isClosed() || (!forceEnd && ev.seq > 0 && ev.seq <= lastSent)) return;
      if (ev.seq > lastSent + 1) {
        for (const item of await options.readHistory(lastSent)) if (item.seq < ev.seq) await writeOne(item);
      }
      await writeOne(ev, forceEnd);
    }).catch(() => undefined);
  };
  if (options.initialFrame) await writer.writeFrame(options.initialFrame);
  if (writer.isClosed()) return;
  unsubscribe = options.subscribeLive(
    ev => { if (!writer.isClosed()) (replaying ? buffered.push(ev) : enqueueEvent(ev)); },
    () => { void options.readHistory(lastSent).then(missed => missed.forEach(ev => enqueueEvent(ev))).catch(() => undefined); },
  );
  try {
    (await options.readHistory(lastSent)).forEach(ev => enqueueEvent(ev));
    replaying = false;
    buffered.splice(0).forEach(ev => enqueueEvent(ev));
    await writeChain;
    if (!writer.isClosed() && options.readTerminalFallback) {
      const terminal = await options.readTerminalFallback();
      if (terminal && !writer.isClosed()) {
        enqueueEvent(terminal, true);
        await writeChain;
      }
    }
    await writer.closed;
  } finally { detach(); }
}
