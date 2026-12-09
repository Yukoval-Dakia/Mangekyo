// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { latestKey } from '../deletion-watermark';
import { useLiveResource, type UseLiveResourceOptions } from './useLiveResource';

type Sample = { step: number; delay: number };

function Probe({ options }: { options: UseLiveResourceOptions<Sample> }) {
  const resource = useLiveResource<Sample>(options);
  return <span data-testid="step">{resource.data ? String(resource.data.step) : 'none'}</span>;
}

const settle = () => flushMicrotasks(6);

describe('MAN-187 useLiveResource polling', () => {
  beforeEach(() => vi.useFakeTimers());

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'hidden');
  });

  it('honours a data-driven poll interval', async () => {
    const fetcher = vi.fn(async () => ({
      step: fetcher.mock.calls.length,
      delay: fetcher.mock.calls.length === 1 ? 1_000 : 5_000,
    }));
    const view = await mountComponent(<Probe options={{ fetcher, pollIntervalMs: data => data?.delay ?? 1_000 }} />);
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(3);
    await view.unmount();
  });

  it('skips ticks while pollWhen is false and resumes without a re-render', async () => {
    let allowed = false;
    const fetcher = vi.fn(async () => ({ step: fetcher.mock.calls.length, delay: 1_000 }));
    const view = await mountComponent(<Probe options={{ fetcher, pollIntervalMs: 1_000, pollWhen: () => allowed }} />);
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(fetcher).toHaveBeenCalledTimes(1);

    allowed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(2);
    await view.unmount();
  });

  it('pauses interval work while hidden and refreshes immediately when visible again', async () => {
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    const fetcher = vi.fn(async () => ({ step: fetcher.mock.calls.length, delay: 1_000 }));
    const view = await mountComponent(<Probe options={{ fetcher, pollIntervalMs: 1_000 }} />);
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(1);

    hidden = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(fetcher).toHaveBeenCalledTimes(1);

    hidden = false;
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(2);
    await view.unmount();
  });

  it('aborts the in-flight request on unmount', async () => {
    let seen: AbortSignal | undefined;
    const fetcher = vi.fn((signal: AbortSignal) => new Promise<Sample>(() => { seen = signal; }));
    const view = await mountComponent(<Probe options={{ fetcher }} />);
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(seen?.aborted).toBe(false);

    await view.unmount();
    expect(seen?.aborted).toBe(true);
  });

  it('invalidates on the deletion watermark and ignores unrelated storage keys', async () => {
    const fetcher = vi.fn(async () => ({ step: fetcher.mock.calls.length, delay: 0 }));
    const view = await mountComponent(<Probe options={{ fetcher, watchDeletionWatermark: true }} />);
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(1);

    await act(async () => { window.dispatchEvent(new Event(latestKey)); });
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(2);

    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'mangekyo:memory-changed' })); });
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(2);

    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: latestKey })); });
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(3);
    await view.unmount();
  });
});
