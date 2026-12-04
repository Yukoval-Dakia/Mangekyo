import type { IncomingMessage, ServerResponse } from 'node:http';
import { formatSseComment, formatSseFrame, SSE_RESPONSE_HEADERS } from './sse-parser.ts';

export type SseWriterOptions = {
  readonly keepaliveMs?: number;
  readonly retryMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly keepaliveComment?: string;
  readonly onKeepalive?: () => void;
  readonly onClose?: () => void;
};

export interface SseWriter {
  write(chunk: string): Promise<boolean>;
  writeFrame(input: { readonly event?: string; readonly id?: string | number; readonly data: unknown }): Promise<boolean>;
  end(finalChunk?: string): void;
  destroy(): void;
  isClosed(): boolean;
  readonly closed: Promise<void>;
}

export function createSseWriter(req: IncomingMessage | undefined, res: ServerResponse, options: SseWriterOptions = {}): SseWriter {
  const keepaliveMs = options.keepaliveMs ?? 15_000;
  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>(resolve => { resolveClosed = resolve; });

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
    if (closed || res.writableEnded || res.destroyed) return;
    if (!res.writableNeedDrain) res.write(formatSseComment(options.keepaliveComment ?? 'keepalive'));
    options.onKeepalive?.();
  }, keepaliveMs);
  keepalive.unref?.();

  async function write(chunk: string): Promise<boolean> {
    if (closed || res.writableEnded || res.destroyed) return false;
    if (res.write(chunk)) return true;
    await new Promise<void>(resolve => {
      const ready = () => {
        res.off('drain', ready);
        res.off('close', ready);
        resolve();
      };
      res.once('drain', ready).once('close', ready);
    });
    return !closed && !res.writableEnded && !res.destroyed;
  }

  return {
    write,
    writeFrame: input => write(formatSseFrame(input)),
    end(finalChunk?: string) {
      const canWrite = !closed && !res.writableEnded && !res.destroyed;
      cleanup();
      if (canWrite) {
        if (finalChunk !== undefined) res.end(finalChunk);
        else res.end();
      }
    },
    destroy() { cleanup(); if (!res.destroyed) res.destroy(); },
    isClosed: () => closed || res.writableEnded || res.destroyed,
    closed: closedPromise,
  };
}

export type SequencedSseEvent = { readonly seq: number; readonly event: string; readonly data: unknown };

export async function streamSequencedEvents<TEvent extends SequencedSseEvent>(options: {
  readonly req?: IncomingMessage;
  readonly res: ServerResponse;
  readonly afterSeq?: number;
  readonly initialFrame?: { readonly event: string; readonly data: unknown; readonly id?: string | number };
  readonly readHistory: (afterSeq: number) => Promise<readonly TEvent[]>;
  readonly subscribeLive: (onEvent: (ev: TEvent) => void, onReconnect?: () => void) => () => void;
  readonly readTerminalFallback?: () => Promise<TEvent | null>;
  readonly isTerminalEvent: (ev: TEvent) => boolean;
  readonly writerOptions?: SseWriterOptions;
}): Promise<void> {
  let unsubscribe: (() => void) | undefined;
  let lastSent = Math.max(0, Math.trunc(options.afterSeq ?? 0));
  let replaying = true;
  let writeChain = Promise.resolve();
  const buffered: TEvent[] = [];

  const writer = createSseWriter(options.req, options.res, {
    ...options.writerOptions,
    onClose: () => {
      unsubscribe?.();
      unsubscribe = undefined;
      options.writerOptions?.onClose?.();
    },
  });

  const writeOne = async (item: TEvent) => {
    if (writer.isClosed()) return;
    if (item.seq > 0) {
      if (item.seq <= lastSent) return;
      lastSent = item.seq;
    }
    const frame = formatSseFrame({ event: item.event, data: item.data, ...(item.seq > 0 ? { id: item.seq } : {}) });
    if (options.isTerminalEvent(item)) writer.end(frame);
    else await writer.write(frame);
  };

  const enqueueEvent = (ev: TEvent) => {
    writeChain = writeChain.then(async () => {
      if (writer.isClosed()) return;
      if (ev.seq > 0 && ev.seq <= lastSent) return;
      if (ev.seq > lastSent + 1) {
        const missing = await options.readHistory(lastSent);
        for (const item of missing) {
          if (item.seq < ev.seq) await writeOne(item);
        }
      }
      await writeOne(ev);
    }).catch(() => undefined);
  };

  if (options.initialFrame) await writer.writeFrame(options.initialFrame);
  if (writer.isClosed()) return;

  unsubscribe = options.subscribeLive(
    ev => { if (!writer.isClosed()) { if (replaying) buffered.push(ev); else enqueueEvent(ev); } },
    () => {
      void options.readHistory(lastSent)
        .then(missed => { for (const ev of missed) enqueueEvent(ev); })
        .catch(() => undefined);
    },
  );

  try {
    for (const ev of await options.readHistory(lastSent)) enqueueEvent(ev);
    replaying = false;
    for (const ev of buffered.splice(0)) enqueueEvent(ev);
    await writeChain;
    if (!writer.isClosed() && options.readTerminalFallback) {
      const terminal = await options.readTerminalFallback();
      if (terminal && !writer.isClosed()) {
        writeChain = writeChain.then(async () => {
          if (writer.isClosed()) return;
          if (terminal.seq > 0 && terminal.seq > lastSent + 1) {
            const missing = await options.readHistory(lastSent);
            for (const item of missing) {
              if (item.seq < terminal.seq) await writeOne(item);
            }
          }
          if (writer.isClosed()) return;
          if (terminal.seq > 0) lastSent = Math.max(lastSent, terminal.seq);
          writer.end(formatSseFrame({ event: terminal.event, data: terminal.data, ...(terminal.seq > 0 ? { id: terminal.seq } : {}) }));
        }).catch(() => undefined);
        await writeChain;
      }
    }
    await writer.closed;
  } finally {
    unsubscribe?.();
    unsubscribe = undefined;
  }
}
