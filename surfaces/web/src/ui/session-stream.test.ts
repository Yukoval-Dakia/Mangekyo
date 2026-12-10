// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionStream, type SessionStream } from './session-stream';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CLOSED = 2;
  readyState = 1;
  onerror: ((event: Event) => void) | null = null;
  readonly listeners = new Map<string, Set<EventListener>>();
  closed = false;

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    const bucket = this.listeners.get(type) ?? new Set<EventListener>();
    bucket.add(listener);
    this.listeners.set(type, bucket);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(type: string, data: unknown): void {
    const event = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  fail(readyState = 0): void {
    this.readyState = readyState;
    this.onerror?.(new Event('error'));
  }
}

const opened = () => FakeEventSource.instances;
const lifecycles: SessionStream[] = [];

function harness(reconnectDelayMs: number) {
  const log: string[] = [];
  const lifecycle = createSessionStream({
    open: () => {
      log.push('open');
      return new FakeEventSource('/api/sessions/s1/events?includeMounts=1') as unknown as EventSource;
    },
    reconnectDelayMs,
    attach(_stream, listen) {
      log.push('attach');
      listen('progress', event => log.push(`progress:${event.data}`));
      return () => log.push('detach');
    },
  });
  lifecycles.push(lifecycle);
  return { lifecycle, log };
}

const expectReconnect = (reconnectDelayMs: number) => {
  const { lifecycle } = harness(reconnectDelayMs);
  lifecycle.start();
  expect(opened()).toHaveLength(1);
  const first = opened()[0]!;

  first.fail();
  expect(first.closed).toBe(true);
  vi.advanceTimersByTime(reconnectDelayMs - 1);
  expect(opened()).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(opened()).toHaveLength(2);
  lifecycle.dispose();
};

let visible = true;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('EventSource', FakeEventSource);
  FakeEventSource.instances = [];
  lifecycles.length = 0;
  visible = true;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (visible ? 'visible' : 'hidden') });
});

afterEach(() => {
  for (const lifecycle of lifecycles) lifecycle.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(document, 'visibilityState');
});

describe('session stream lifecycle', () => {
  it.each([1000, 2000])('reconnects after the configured %ims delay', delay => {
    expectReconnect(delay);
  });

  it('pauses while hidden and reopens on visibility/page show, closing on page hide', () => {
    const { lifecycle } = harness(1000);
    lifecycle.start();
    const first = opened()[0]!;

    visible = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(first.closed).toBe(true);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(opened()).toHaveLength(1);

    visible = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(opened()).toHaveLength(2);
    const second = opened()[1]!;

    window.dispatchEvent(new Event('pagehide'));
    expect(second.closed).toBe(true);
    window.dispatchEvent(new Event('pageshow'));
    expect(opened()).toHaveLength(3);
    lifecycle.dispose();
  });

  it('terminate cancels a pending reconnect and ignores later page lifecycle events', () => {
    const { lifecycle } = harness(1000);
    lifecycle.start();
    opened()[0]!.fail();

    lifecycle.terminate();
    expect(lifecycle.isClosed()).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(opened()).toHaveLength(1);
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(opened()).toHaveLength(1);
    lifecycle.dispose();
  });

  it('reports server-closed transport errors, letting onTransportError terminate before reconnect', () => {
    let lifecycle: SessionStream;
    const openedStreams: FakeEventSource[] = [];
    const serverClosed: boolean[] = [];
    lifecycle = createSessionStream({
      open: () => {
        const stream = new FakeEventSource('/api/sessions/s1/events');
        openedStreams.push(stream);
        return stream as unknown as EventSource;
      },
      reconnectDelayMs: 1000,
      attach: () => {},
      onTransportError: (_stream, closedByServer) => {
        serverClosed.push(closedByServer);
        lifecycle.terminate();
      },
    });
    lifecycles.push(lifecycle);
    lifecycle.start();
    openedStreams[0]!.fail(FakeEventSource.CLOSED);
    expect(serverClosed).toEqual([true]);
    vi.advanceTimersByTime(10_000);
    expect(openedStreams).toHaveLength(1);
    expect(lifecycle.isClosed()).toBe(true);
    lifecycle.dispose();
  });

  it('retires turns per lifecycle and ignores frames from replaced connections', () => {
    const { lifecycle, log } = harness(1000);
    expect(lifecycle.isRetired('turn-1')).toBe(false);
    lifecycle.retire('turn-1');
    expect(lifecycle.isRetired('turn-1')).toBe(true);
    expect(lifecycle.isRetired('turn-2')).toBe(false);

    lifecycle.start();
    const first = opened()[0]!;
    first.fail();
    vi.advanceTimersByTime(1000);
    const second = opened()[1]!;
    expect(log.filter(entry => entry === 'detach')).toHaveLength(1);

    log.length = 0;
    first.emit('progress', { stale: true });
    expect(log).toHaveLength(0);
    second.emit('progress', { fresh: true });
    expect(log).toEqual([`progress:${JSON.stringify({ fresh: true })}`]);

    const fresh = harness(1000);
    expect(fresh.lifecycle.isRetired('turn-1')).toBe(false);
    lifecycle.dispose();
  });

  it('dispose closes the connection, runs attach cleanup and removes global listeners', () => {
    const { lifecycle, log } = harness(1000);
    lifecycle.start();
    const stream = opened()[0]!;
    log.length = 0;

    lifecycle.dispose();
    expect(stream.closed).toBe(true);
    expect(log).toEqual(['detach']);
    stream.emit('progress', { late: true });
    expect(log).toEqual(['detach']);

    window.dispatchEvent(new Event('pageshow'));
    visible = false;
    document.dispatchEvent(new Event('visibilitychange'));
    visible = true;
    document.dispatchEvent(new Event('visibilitychange'));
    lifecycle.start();
    expect(opened()).toHaveLength(1);
  });
});
