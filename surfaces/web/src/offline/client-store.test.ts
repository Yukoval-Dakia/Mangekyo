// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { latestKey, subscribeDeletionWatermark } from '../deletion-watermark';
import { queueChanged, subscribeQueueChanged } from './client-store';

describe('MAN-187 client-store subscriptions', () => {
  afterEach(() => vi.restoreAllMocks());

  it('delivers the queue change detail once and stops after unsubscribe', () => {
    const seen: unknown[] = [];
    const unsubscribe = subscribeQueueChanged(detail => seen.push(detail));

    window.dispatchEvent(new CustomEvent(queueChanged, { detail: { kind: 'replayed' } }));
    expect(seen).toEqual([{ kind: 'replayed' }]);

    unsubscribe();
    window.dispatchEvent(new CustomEvent(queueChanged, { detail: { kind: 'replayed' } }));
    expect(seen).toHaveLength(1);
  });

  it('only reacts to deletion watermark storage changes', () => {
    const change = vi.fn();
    const unsubscribe = subscribeDeletionWatermark(change);

    window.dispatchEvent(new Event(latestKey));
    expect(change).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new StorageEvent('storage', { key: 'mangekyo:memory-changed' }));
    expect(change).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new StorageEvent('storage', { key: latestKey }));
    expect(change).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(change).toHaveBeenCalledTimes(3);

    unsubscribe();
    window.dispatchEvent(new Event(latestKey));
    expect(change).toHaveBeenCalledTimes(3);
  });
});
