// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { defineWindowEvent } from './event-bus.ts';

function capture(name: string) {
  const listener = vi.fn();
  window.addEventListener(name, listener);
  return { listener, stop: () => window.removeEventListener(name, listener) };
}

describe('defineWindowEvent', () => {
  it('dispatches a native CustomEvent with the declared detail', () => {
    const event = defineWindowEvent<{ id: string }>('mangekyo:test-detail');
    const { listener, stop } = capture(event.name);
    try {
      expect(event.dispatch({ id: 'a' })).toBe(true);
    } finally {
      stop();
    }
    expect(listener).toHaveBeenCalledTimes(1);
    const received = listener.mock.calls[0]![0] as CustomEvent<{ id: string }>;
    expect(received).toBeInstanceOf(CustomEvent);
    expect(received.type).toBe('mangekyo:test-detail');
    expect(received.detail).toEqual({ id: 'a' });
  });

  it('keeps no-payload events free of detail', () => {
    const event = defineWindowEvent('mangekyo:test-no-detail');
    const { listener, stop } = capture(event.name);
    try {
      expect(event.dispatch()).toBe(true);
    } finally {
      stop();
    }
    const received = listener.mock.calls[0]![0] as CustomEvent;
    expect(received.detail).toBeNull();
  });
});
