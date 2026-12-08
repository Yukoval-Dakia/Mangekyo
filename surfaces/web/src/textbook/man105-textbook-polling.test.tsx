// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import StudioTextbooks, { TEXTBOOK_POLL_TIMEOUT_MS } from './StudioTextbooks.tsx';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('MAN-105 #7 StudioTextbooks polling timeout & unreachable service recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stops 2s polling after timeout with no progress, renders gentle recoverable hint, and resumes on manual retry', async () => {
    let shelfFetches = 0;
    let recovered = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/textbooks?shelf=1')) {
          shelfFetches += 1;
          return jsonResponse({
            pages: recovered
              ? [{ id: 'tb-new', title: '楞次定律', rev: 1, form: 'full' }]
              : [{ id: 'tb-1', title: '电磁感应', rev: 1, form: 'full' }],
            enabled: true,
            hasLearningBasis: true,
            preparing: recovered ? null : { title: '楞次定律', reason: 'goal' },
          });
        }
        if (url.includes('/api/jobs')) return jsonResponse({ jobs: [] });
        return jsonResponse({});
      }),
    );

    const view = await mountComponent(<StudioTextbooks editor={false} />);
    await flushMicrotasks(6);

    expect(view.container.textContent).toContain('正在整理「楞次定律」');

    // Advance past timeout threshold with zero progress on shelf.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEXTBOOK_POLL_TIMEOUT_MS + 500);
    });
    await flushMicrotasks(6);

    expect(view.container.textContent).toContain('已停止自动刷新');
    expect(view.container.textContent).not.toContain('正在整理「楞次定律」');
    const fetchesAtStop = shelfFetches;

    // Verify 2s polling is completely stopped (no idle fetches after timeout).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await flushMicrotasks(4);
    expect(shelfFetches).toBe(fetchesAtStop);

    // One-click manual retry recovers and displays the finished chapter.
    recovered = true;
    const retryBtn = Array.from(view.container.querySelectorAll('button')).find(btn => btn.textContent?.includes('手动重试'));
    expect(retryBtn).toBeDefined();
    await clickElement(retryBtn!);
    await flushMicrotasks(6);

    expect(shelfFetches).toBeGreaterThan(fetchesAtStop);
    expect(view.container.textContent).toContain('楞次定律');
    expect(view.container.textContent).not.toContain('已停止自动刷新');

    await view.unmount();
  });

  it('stops polling immediately when Temporal/backend returns 503 or connection failure and shows recoverable hint', async () => {
    let shelfFetches = 0;
    let failBackend = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/textbooks?shelf=1')) {
          shelfFetches += 1;
          if (failBackend) {
            return jsonResponse({ error: 'Temporal service unavailable' }, 503);
          }
          return jsonResponse({
            pages: [{ id: 'tb-1', title: '动量守恒', rev: 1, form: 'full' }],
            enabled: true,
            hasLearningBasis: true,
            preparing: { title: '角动量', reason: 'material' },
          });
        }
        if (url.includes('/api/jobs')) {
          return failBackend ? jsonResponse({ error: 'Temporal unreachable' }, 503) : jsonResponse({ jobs: [] });
        }
        return jsonResponse({});
      }),
    );

    const view = await mountComponent(<StudioTextbooks editor={false} />);
    await flushMicrotasks(6);
    expect(shelfFetches).toBe(1);
    expect(view.container.textContent).toContain('正在整理「角动量」');

    // Next 2s poll hits HTTP 503.
    failBackend = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    await flushMicrotasks(6);

    expect(view.container.textContent).toContain('服务未就绪');
    expect(view.container.textContent).toContain('已停止自动刷新');
    const fetchesAfterFailure = shelfFetches;

    // Must not keep spinning 2s polls after 503.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    await flushMicrotasks(4);
    expect(shelfFetches).toBe(fetchesAfterFailure);

    await view.unmount();
  });

  it('stops background durable job check gracefully when /api/jobs rejects with network error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/textbooks?shelf=1')) {
          return jsonResponse({
            pages: [{ id: 'tb-1', title: '热力学定律', rev: 1, form: 'full' }],
            enabled: true,
            hasLearningBasis: true,
            preparing: null,
          });
        }
        if (url.includes('/api/jobs')) {
          throw new TypeError('Failed to fetch');
        }
        return jsonResponse({});
      }),
    );

    const view = await mountComponent(<StudioTextbooks editor={false} />);
    await flushMicrotasks(6);

    expect(view.container.textContent).toContain('热力学定律');
    expect(view.container.textContent).toContain('已停止自动刷新');
    expect(Array.from(view.container.querySelectorAll('button')).some(btn => btn.textContent?.includes('手动重试'))).toBe(true);

    await view.unmount();
  });

  it('aborts a stalled background durable job stream after timeout and shows gentle recoverable hint', async () => {
    let streamAborted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/textbooks?shelf=1')) {
          return jsonResponse({
            pages: [{ id: 'tb-1', title: '波粒二象性', rev: 1, form: 'full' }],
            enabled: true,
            hasLearningBasis: true,
            preparing: null,
          });
        }
        if (url.includes('/api/jobs/job-hung/events')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              streamAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
          });
        }
        if (url.includes('/api/jobs')) {
          return jsonResponse({
            jobs: [{ id: 'job-hung', kind: 'textbook_generate', status: 'running', input: { topic: '光电效应' } }],
          });
        }
        return jsonResponse({});
      }),
    );

    const view = await mountComponent(<StudioTextbooks editor={false} />);
    await flushMicrotasks(6);
    expect(view.container.textContent).toContain('后台正在撰写章节「光电效应」');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEXTBOOK_POLL_TIMEOUT_MS + 500);
    });
    await flushMicrotasks(6);

    expect(streamAborted).toBe(true);
    expect(view.container.textContent).toContain('已停止自动刷新');
    expect(view.container.textContent).not.toContain('后台正在撰写章节');

    await view.unmount();
  });
});
