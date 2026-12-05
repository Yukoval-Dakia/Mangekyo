import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function mockSsePair() {
  const req = new EventEmitter() as IncomingMessage;
  const emitter = new EventEmitter();
  const chunks: string[] = [];
  let ended = false;
  const res = Object.assign(emitter, {
    get writableEnded() { return ended; },
    destroyed: false,
    writableNeedDrain: false,
    writeHead() { return res; },
    flushHeaders() {},
    setTimeout() {},
    write(chunk: string) { chunks.push(chunk); return true; },
    end(chunk?: string) {
      if (chunk) chunks.push(chunk);
      ended = true;
      emitter.emit('close');
      return res;
    },
    destroy() {
      this.destroyed = true;
      emitter.emit('close');
    },
  }) as unknown as ServerResponse;
  return { req, res, chunks, isEnded: () => ended };
}
