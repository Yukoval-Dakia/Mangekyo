import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { apiPost, submissionId } from './api.ts';
import { guardedPath, latestKey, watermarkHeader } from './deletion-watermark.ts';
import { reevaluateGradeAppeal, saveSelfEvaluation, submitGradeAppeal } from './workbook-v2/api.ts';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

function jsonResponse(body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k: string) { return map.has(k) ? map.get(k)! : null; },
    key(i: number) { return [...map.keys()][i] ?? null; },
    removeItem(k: string) { map.delete(k); },
    setItem(k: string, v: string) { map.set(k, String(v)); },
  };
}

describe('deletion watermark guarded paths', () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: makeMemoryStorage(), configurable: true, writable: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'localStorage', { value: originalStorage, configurable: true, writable: true });
  });

  it('covers every offline route whose handler asserts the submitted deletion watermark', () => {
    for (const path of ['/kb/gardening/undo', '/research/playbooks/govern', '/research/standing-directives']) {
      expect(guardedPath(path)).toBe(true);
    }
    expect(guardedPath(`/papers/${ULID}/attempts/${ULID}/step-repairs`)).toBe(true);
    expect(guardedPath(`/papers/${ULID}/attempts/${ULID}/takeaways`)).toBe(false);
    expect(guardedPath(`/papers/${ULID}/attempts/${ULID}`)).toBe(false);
  });

  it('carries the post-erasure watermark in the body of every newly guarded route', async () => {
    localStorage.setItem(latestKey, '7');
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/lifecycle') return jsonResponse({ watermark: '7', tombstones: [] }, { [watermarkHeader]: '7' });
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return jsonResponse({ ok: true }, { [watermarkHeader]: '7' });
    }) as typeof fetch;

    await apiPost('/kb/gardening/undo', { requestId: submissionId(), actionId: 'act-1', undo_token: 'tok-1' });
    await apiPost('/research/playbooks/govern', { requestId: submissionId(), id: ULID, expectedRev: 3, action: 'pin' });
    await apiPost('/research/standing-directives', { requestId: submissionId(), action: 'pause', id: ULID, expectedRev: 1 });
    await apiPost(`/papers/${ULID}/attempts/${ULID}/step-repairs`, {
      requestId: submissionId(), attemptRev: 2, itemId: 'q1', repairedStepIndex: 0, revisedStepText: '补上受力分析',
    });

    expect(bodies.map(body => body.deletionWatermark)).toEqual(['7', '7', '7', '7']);
  });

  it('binds the post-erasure watermark for workbook review writes', async () => {
    localStorage.setItem(latestKey, '7');
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/lifecycle') return jsonResponse({ watermark: '7', tombstones: [] }, { [watermarkHeader]: '7' });
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return jsonResponse({ ok: true }, { [watermarkHeader]: '7' });
    }) as typeof fetch;

    await saveSelfEvaluation(ULID, ULID, 'q1', 'partial', '');
    await submitGradeAppeal(ULID, ULID, 'q1', '判分偏严');
    await reevaluateGradeAppeal(ULID, ULID, 'q1');

    expect(bodies.map(body => body.deletionWatermark)).toEqual(['7', '7', '7']);
  });
});
