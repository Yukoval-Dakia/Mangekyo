import type { IncomingMessage, ServerResponse } from 'node:http';
import { formatSseComment, formatSseFrame, SSE_RESPONSE_HEADERS } from './sse-parser.ts';

export type SseWriterOptions = {
  readonly keepaliveMs?: number; readonly retryMs?: number; readonly headers?: Readonly<Record<string, string>>;
  readonly keepaliveComment?: string; readonly onKeepalive?: () => void; readonly onClose?: () => void;
};
export interface SseWriter {
  write(chunk: string): Promise<boolean>;
  writeFrame(input: { readonly event?: string; readonly id?: string | number; readonly data: unknown }): Promise<boolean>;
  end(finalChunk?: string): void;
  destroy(): void;
  isClosed(): boolean;
  readonly closed: Promise<void>;
}
export type SequencedSseEvent = { readonly seq: number; readonly event: string; readonly data: unknown };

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
        res.off('drain', ready);
        res.off('close', ready);
        resolve();
      };
      res.once('drain', ready).once('close', ready);
    });
    return !isClosed();
  }
  return {
    write,
    writeFrame: input => write(formatSseFrame(input)),
    end(finalChunk?: string) {
      const canWrite = !isClosed();
      cleanup();
      if (canWrite) finalChunk !== undefined ? res.end(finalChunk) : res.end();
    },
    destroy() {
      cleanup();
      if (!res.destroyed) res.destroy();
    },
    isClosed,
    closed: closedPromise,
  };
}

export async function streamSequencedEvents<TEvent extends SequencedSseEvent>(options: {
  readonly req?: IncomingMessage; readonly res: ServerResponse; readonly afterSeq?: number;
  readonly initialFrame?: { readonly event: string; readonly data: unknown; readonly id?: string | number };
  readonly readHistory: (afterSeq: number) => Promise<readonly TEvent[]>;
  readonly subscribeLive: (onEvent: (ev: TEvent) => void, onReconnect?: () => void) => () => void;
  readonly readTerminalFallback?: () => Promise<TEvent | null>;
  readonly isTerminalEvent: (ev: TEvent) => boolean;
  readonly writerOptions?: SseWriterOptions;
}): Promise<void> {
  let unsubscribe: (() => void) | undefined, lastSent = Math.max(0, Math.trunc(options.afterSeq ?? 0));
  let replaying = true, writeChain = Promise.resolve();
  const buffered: TEvent[] = [];
  const detach = () => {
    unsubscribe?.();
    unsubscribe = undefined;
  };
  const writer = createSseWriter(options.req, options.res, {
    ...options.writerOptions,
    onClose: () => {
      detach();
      options.writerOptions?.onClose?.();
    },
  });
  const frameOf = (ev: TEvent) => formatSseFrame({ event: ev.event, data: ev.data, ...(ev.seq > 0 ? { id: ev.seq } : {}) });
  const writeOne = async (item: TEvent, forceEnd = false) => {
    if (writer.isClosed()) return;
    if (item.seq > 0) {
      if (!forceEnd && item.seq <= lastSent) return;
      lastSent = Math.max(lastSent, item.seq);
    }
    if (forceEnd || options.isTerminalEvent(item)) writer.end(frameOf(item));
    else await writer.write(frameOf(item));
  };
  const fillGap = async (targetSeq: number) => {
    if (targetSeq <= lastSent + 1) return;
    for (const item of await options.readHistory(lastSent)) if (item.seq < targetSeq) await writeOne(item);
  };
  const enqueueEvent = (ev: TEvent, forceEnd = false) => {
    writeChain = writeChain.then(async () => {
      if (writer.isClosed() || (!forceEnd && ev.seq > 0 && ev.seq <= lastSent)) return;
      await fillGap(ev.seq);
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
