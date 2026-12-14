import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionEvents, subscribeDurableJobEvents, submissionId } from '../api';
import { latestKey, synchronizeDeletion, synchronizeDeletionAndPrune, watermarkHeader } from '../deletion-watermark';
import { freezeSubmission, readFrozenSubmission } from '../workbook-submission';
import {
  CLIENT_DB_NAME, listGuardedKeys, offlinePackCacheKey, offlinePaperCacheKey,
  readGuardedValue, TODAY_PLAN_CACHE_KEY, transactStore, writeGuardedValue,
} from './client-store';
import {
  clearFailedOutboxItems, enqueue, listFailedOutboxItems, pendingCount, queueChanged,
  readOutboxSummary, synchronizeQueue, type OutboxReplayEvent,
} from './offline-outbox';
import { formatOfflineOutboxCopy } from '../offline-status';

type StoreData = { keyPath?: string; autoInc: boolean; seq: number; uniqueIdx?: string; rows: Map<string, { key: unknown; value: unknown }> };

function createMockIdb() {
  const dbs = new Map<string, Map<string, StoreData>>();
  const opened: string[] = [];
  const ks = (k: unknown) => JSON.stringify(k);
  const makeDb = (name: string, stores: Map<string, StoreData>): IDBDatabase => ({
    name,
    objectStoreNames: { contains: (s: string) => stores.has(s) } as DOMStringList,
    createObjectStore(s: string, opts?: IDBObjectStoreParameters) {
      const sd: StoreData = { ...(typeof opts?.keyPath === 'string' ? { keyPath: opts.keyPath } : {}), autoInc: Boolean(opts?.autoIncrement), seq: 0, rows: new Map() };
      stores.set(s, sd);
      return { createIndex: (idx: string, _kp: string, io?: IDBIndexParameters) => { if (io?.unique) sd.uniqueIdx = idx; } } as unknown as IDBObjectStore;
    },
    transaction(names: string | string[]) {
      const list = Array.isArray(names) ? names : [names];
      const tx: Record<string, unknown> = { aborted: false, abort() { tx.aborted = true; queueMicrotask(() => (tx.onabort as (() => void) | undefined)?.()); } };
      let pending = 0;
      const done = () => { if (--pending === 0 && !tx.aborted) queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.()); };
      const run = <T>(fn: () => T) => { pending++; const req: Record<string, unknown> = {}; queueMicrotask(() => { if (tx.aborted) return; try { req.result = fn(); (req.onsuccess as (() => void) | undefined)?.(); done(); } catch (err) { tx.error = err; tx.aborted = true; (tx.onabort as (() => void) | undefined)?.(); } }); return req as unknown as IDBRequest<T>; };
      const openCur = (sd: StoreData, keysOnly: boolean) => {
        const entries = [...sd.rows.values()]; let i = 0; pending++; const req: Record<string, unknown> = {};
        const step = () => {
          if (tx.aborted) return;
          if (i >= entries.length) { req.result = null; (req.onsuccess as (() => void) | undefined)?.(); done(); return; }
          const e = entries[i++]!; let cont = false;
          req.result = { primaryKey: e.key, ...(keysOnly ? {} : { value: e.value }), delete: () => sd.rows.delete(ks(e.key)), continue: () => { cont = true; queueMicrotask(step); } };
          (req.onsuccess as (() => void) | undefined)?.();
          if (!cont) done();
        };
        queueMicrotask(step); return req as unknown as IDBRequest<IDBCursorWithValue | null>;
      };
      tx.objectStore = (s: string) => {
        const sd = stores.get(s)!;
        if (!list.includes(s) || !sd) throw new Error(`Missing store ${s}`);
        const putRow = (val: unknown, key?: unknown, addOnly = false) => {
          const rec = val && typeof val === 'object' ? (val as Record<string, unknown>) : null;
          if (addOnly && sd.uniqueIdx && rec) for (const r of sd.rows.values()) if ((r.value as Record<string, unknown>)?.[sd.uniqueIdx] === rec[sd.uniqueIdx]) throw new DOMException('dup', 'ConstraintError');
          const k = key !== undefined ? key : sd.keyPath && rec ? (rec[sd.keyPath] ?? (sd.autoInc ? (rec[sd.keyPath] = ++sd.seq) : undefined)) : ++sd.seq;
          if (addOnly && sd.rows.has(ks(k))) throw new DOMException('dup', 'ConstraintError');
          sd.rows.set(ks(k), { key: k, value: val }); return k;
        };
        return {
          transaction: tx, add: (v: unknown, k?: unknown) => run(() => putRow(v, k, true)), put: (v: unknown, k?: unknown) => run(() => putRow(v, k, false)),
          get: (k: unknown) => run(() => sd.rows.get(ks(k))?.value), getAll: () => run(() => [...sd.rows.values()].map(r => r.value)),
          count: () => run(() => sd.rows.size), delete: (k: unknown) => run(() => { sd.rows.delete(ks(k)); }), clear: () => run(() => { sd.rows.clear(); }),
          openCursor: () => openCur(sd, false), openKeyCursor: () => openCur(sd, true),
          index: (idx: string) => ({ get: (v: unknown) => run(() => [...sd.rows.values()].find(r => (r.value as Record<string, unknown>)?.[idx] === v)?.value) }),
        };
      };
      return tx as unknown as IDBTransaction;
    },
    close() {},
  } as unknown as IDBDatabase);
  const factory = {
    databases: async () => [...dbs.keys()].map(name => ({ name, version: 1 })),
    deleteDatabase: (name: string) => { dbs.delete(name); return {} as IDBOpenDBRequest; },
    open(name: string) {
      opened.push(name); const req: Record<string, unknown> = {}; const fresh = !dbs.has(name);
      const stores = dbs.get(name) ?? new Map<string, StoreData>(); if (fresh) dbs.set(name, stores);
      const db = makeDb(name, stores);
      queueMicrotask(() => { req.result = db; if (fresh) (req.onupgradeneeded as ((e: unknown) => void) | undefined)?.({ oldVersion: 0 }); (req.onsuccess as (() => void) | undefined)?.(); });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
  return { factory, opened };
}

function installStorage() {
  const map = new Map<string, string>();
  const s = { get length() { return map.size; }, key: (i: number) => [...map.keys()][i] ?? null, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, String(v)); }, removeItem: (k: string) => { map.delete(k); }, clear: () => map.clear() };
  return new Proxy(s, { ownKeys: () => [...map.keys()], getOwnPropertyDescriptor: (_t, p) => (typeof p === 'string' && map.has(p) ? { enumerable: true, configurable: true, value: map.get(p) } : undefined) });
}

const lifecycleResp = (wm: string, tombstones: Array<{ id: string; generation: string }> = []) =>
  new Response(JSON.stringify({ watermark: wm, tombstones }), { status: 200, headers: { 'Content-Type': 'application/json', [watermarkHeader]: wm } });
const okJson = (body: object, wm: string) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', [watermarkHeader]: wm } });

describe('MAN-4 client-store, offline-outbox, and unified SSE', () => {
  let idb: ReturnType<typeof createMockIdb>;
  const orig = { idb: globalThis.indexedDB, ls: globalThis.localStorage, fetch: globalThis.fetch, es: globalThis.EventSource };

  beforeEach(() => { idb = createMockIdb(); vi.stubGlobal('indexedDB', idb.factory); vi.stubGlobal('localStorage', installStorage()); vi.stubGlobal('navigator', { onLine: true }); });
  afterEach(() => { vi.unstubAllGlobals(); if (orig.idb) globalThis.indexedDB = orig.idb; if (orig.ls) globalThis.localStorage = orig.ls; globalThis.fetch = orig.fetch; if (orig.es) globalThis.EventSource = orig.es; });

  it('旧起步卷进入失败列表，不再外发或阻塞后续提交', async () => {
    const id = submissionId();
    await transactStore('outbox', 'readwrite', store => store.add({ kind: 'practice', id, deletionWatermark: '0' }));
    await enqueue({ kind: 'today-rule', id: submissionId(), path: '/today/goal', payload: { status: 'active' } });
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === '/api/lifecycle') return lifecycleResp('0');
      urls.push(url);
      return okJson({ id: 'goal', rev: 1 }, '0');
    });
    expect(await synchronizeQueue()).toMatchObject({ sent: 1, failed: 1, failedItems: [{ id, status: 410 }] });
    expect(urls).toEqual(['/api/today/goal']);
  });

  it('persists memorize, today-rule, frozen paper, and kv in single DB mangekyo-client-v1 and replays', async () => {
    const encId = submissionId(), ruleId = submissionId(), paperReq = submissionId();
    await enqueue({ kind: 'memorize-encounter', id: encId, payload: { key: 'apple', lang: 'en', day: '2026-12-05', signal: { outcome: 'correct', hintUsed: false, latencyMs: 620, taskMode: 'recognize', sourceOrigin: 'personal' } } });
    await enqueue({ kind: 'today-rule', id: ruleId, path: '/today/rules', payload: { expectedRev: null, data: { kind: 'rest', date: '2026-12-05' } } });
    await freezeSubmission('P1', paperReq, () => true, () => ({ requestId: paperReq, answers: { q1: 'A' }, deletionWatermark: '0' }));
    await writeGuardedValue(TODAY_PLAN_CACHE_KEY, { day: '2026-12-05' }, '0');
    expect(new Set(idb.opened)).toEqual(new Set([CLIENT_DB_NAME]));
    expect(await pendingCount()).toBe(2);
    expect((await readFrozenSubmission('P1', paperReq, () => true))?.answers.q1).toBe('A');
    expect(await readGuardedValue<{ day: string }>(TODAY_PLAN_CACHE_KEY, '0')).toEqual({ day: '2026-12-05' });

    const calls: Array<[string, unknown]> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/lifecycle') return lifecycleResp('0');
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push([url, body.deletionWatermark]);
      return url.includes('encounter') ? okJson({ key: 'apple', level: 2, dueDay: '2026-12-07' }, '0') : okJson({ id: 'rule-1', rev: 1 }, '0');
    }));
    expect(await synchronizeQueue()).toEqual({ sent: 2, removed: 0 });
    expect(await pendingCount()).toBe(0);
    expect(calls).toEqual([['/api/memorize/encounter', '0'], ['/api/today/rules', '0']]);
  });

  it('replays a link as an address and rejects a plain text receipt', async () => {
    const text = 'https://example.org/lecture#one';
    await enqueue({ kind: 'material', id: submissionId(), title: '讲义', text, purposePreset: 'save_only' });
    let kind = 'text';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/lifecycle') return lifecycleResp('0');
      expect(url).toBe('/api/intake');
      const file = (init?.body as FormData).get('file') as File;
      expect(file.type).toBe('text/uri-list');
      expect(await file.text()).toBe(text);
      return okJson({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', kind, text, purposePreset: 'save_only' }, '0');
    }));
    expect(await synchronizeQueue()).toMatchObject({ sent: 0 });
    kind = 'url';
    expect(await synchronizeQueue()).toMatchObject({ sent: 1 });
  });

  it('replays explicit learning pages and keeps a mismatched receipt pending', async () => {
    const files = [new File(['one'], '01.png'), new File(['two'], '02.png')];
    await enqueue({ kind: 'paper-capture', id: submissionId(), files, purposePreset: 'learning', extraction: 'vision_llm' });
    await enqueue({ kind: 'file', id: submissionId(), title: 'legacy', file: files[0]! });
    let purpose: 'learning' | 'save_only' = 'save_only';
    const received: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/lifecycle') return lifecycleResp('0');
      expect(url).toBe('/api/intake');
      const form = init?.body as FormData;
      const pages = form.getAll('files') as File[];
      received.push([form.get('purposePreset'), form.get('extraction'), ...pages.map(page => page.name)]);
      return okJson({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', purposePreset: pages.length ? purpose : 'save_only',
        ...(pages.length ? { requestedExtraction: 'vision_llm', pageCount: pages.length,
          originals: pages.map((page, index) => ({ page: index + 1, size: page.size })) } : {}) }, '0');
    }));
    expect(await synchronizeQueue()).toMatchObject({ sent: 0, reason: expect.any(String) });
    expect(await pendingCount()).toBe(2);
    purpose = 'learning';
    expect(await synchronizeQueue()).toMatchObject({ sent: 2, paperCaptures: 1 });
    expect(received).toEqual([['learning', 'vision_llm', '01.png', '02.png'], ['learning', 'vision_llm', '01.png', '02.png'], ['save_only', 'local']]);
    expect(await pendingCount()).toBe(0);
  });

  it('prunes stale outbox, frozen submissions, and kv on synchronizeDeletion with zero resurrection', async () => {
    localStorage.setItem(latestKey, '1');
    const encId = submissionId(), paperReq = submissionId();
    await enqueue({ kind: 'memorize-encounter', id: encId, payload: { key: 'beta', lang: 'en', day: '2026-12-05', signal: { outcome: 'incorrect', hintUsed: true, latencyMs: 900, taskMode: 'cloze', sourceOrigin: 'imported' } } });
    await freezeSubmission('P2', paperReq, () => true, () => ({ requestId: paperReq, answers: { q1: 'B' }, deletionWatermark: '1' }));
    await writeGuardedValue(TODAY_PLAN_CACHE_KEY, { day: '2026-12-05' }, '1');
    vi.stubGlobal('fetch', vi.fn(async () => lifecycleResp('2', [{ id: 't1', generation: '2' }])));
    expect(await synchronizeDeletion()).toBe('2');
    expect(await pendingCount()).toBe(0);
    expect(await readFrozenSubmission('P2', paperReq, () => true)).toBeUndefined();
    expect(await readGuardedValue(TODAY_PLAN_CACHE_KEY, '2')).toBeNull();
  });

  it('prunes only tombstone-scoped outbox rows when the watermark advances (MAN-174)', async () => {
    localStorage.setItem(latestKey, '1');
    const erasedReq = submissionId();
    const aliveReq = submissionId();
    const goalReq = submissionId();
    await enqueue({ kind: 'paper', id: erasedReq, paperId: 'PAPER_ERASED', answers: { q1: 'A' } });
    await enqueue({ kind: 'paper', id: aliveReq, paperId: 'PAPER_ALIVE', answers: { q1: 'B' } });
    await enqueue({ kind: 'today-rule', id: goalReq, path: '/today/goal', payload: { id: 'GOAL_ALIVE', status: 'active' } });

    const details: unknown[] = [];
    const winTarget = new EventTarget();
    vi.stubGlobal('window', winTarget);
    const onChanged = (event: Event) => details.push((event as CustomEvent).detail);
    winTarget.addEventListener(queueChanged, onChanged);
    try {
      vi.stubGlobal('fetch', vi.fn(async () => lifecycleResp('2', [{ id: 'PAPER_ERASED', generation: '2' }])));
      expect(await synchronizeDeletionAndPrune()).toEqual({
        watermark: '2',
        pruned: { outbox: 1, frozen: 0, kv: 0 },
      });
      expect(details).toContainEqual({ prunedOutbox: 1 });
      expect(await pendingCount()).toBe(2);
      expect((await readOutboxSummary()).paperIds).toEqual(['PAPER_ALIVE']);
    } finally {
      winTarget.removeEventListener(queueChanged, onChanged);
    }
  });

  it('drops 409 deletion_watermark_stale outbox replay cleanly without blocking', async () => {
    localStorage.setItem(latestKey, '1');
    await enqueue({ kind: 'today-rule', id: submissionId(), path: '/today/goal', payload: { text: 'old' } });
    let wm = '1';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/lifecycle') return lifecycleResp(wm);
      wm = '2';
      return new Response(JSON.stringify({ code: 'deletion_watermark_stale', error: 'stale' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
    }));
    expect(await synchronizeQueue()).toEqual({ sent: 0, removed: 1 });
    expect(await pendingCount()).toBe(0);
  });

  it('opens single ?includeMounts=1 EventSource and resumes durable job SSE with lastSeq + Last-Event-ID', async () => {
    const urls: string[] = [];
    vi.stubGlobal('EventSource', class { constructor(url: string) { urls.push(url); } close() {} });
    sessionEvents('01TESTSESSION0000000000000', ['01MOUNT0000000000000000000'], { includeMounts: true });
    expect(urls).toEqual(['/api/sessions/01TESTSESSION0000000000000/events?includeMounts=1&knownMountIds=01MOUNT0000000000000000000']);

    const seen: number[] = []; const reqs: Array<{ url: string; lastId: string | null }> = [];
    const sse = (chunks: string[]) => new Response(new ReadableStream({ start(c) { const enc = new TextEncoder(); for (const s of chunks) c.enqueue(enc.encode(s)); c.close(); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/jobs/job_1')) return new Response(JSON.stringify({ job: { id: 'job_1', status: 'running', lastSeq: 1 } }), { status: 200 });
      reqs.push({ url, lastId: new Headers(init?.headers).get('Last-Event-ID') });
      return reqs.length === 1 ? sse(['id: 1\nevent: progress\ndata: {"stage":"thinking"}\n\n']) : sse(['id: 1\nevent: progress\ndata: {"stage":"dup"}\n\n', 'id: 2\nevent: done\ndata: {"ok":true}\n\n']);
    }));
    expect(await subscribeDurableJobEvents<{ ok: boolean }>('job_1', ev => seen.push(ev.seq))).toEqual({ ok: true });
    expect(seen).toEqual([1, 2]);
    expect(reqs).toEqual([{ url: '/api/jobs/job_1/events?after=0', lastId: null }, { url: '/api/jobs/job_1/events?after=1', lastId: '1' }]);
  });

  it('prunes only tombstoned entities on watermark bump and preserves unrelated queued commands', async () => {
    localStorage.setItem(latestKey, '1');
    const erasedPaperReq = submissionId();
    const alivePaperReq = submissionId();
    const aliveDeckReq = submissionId();
    const aliveGoalReq = submissionId();
    const unscopedReq = submissionId();
    await enqueue({ kind: 'paper', id: erasedPaperReq, paperId: 'PAPER_ERASED', answers: { q1: 'A' } });
    await enqueue({ kind: 'paper', id: alivePaperReq, paperId: 'PAPER_ALIVE', answers: { q1: 'B' } });
    await enqueue({
      kind: 'memorize-encounter',
      id: aliveDeckReq,
      payload: {
        key: 'vivid',
        lang: 'en',
        deckId: 'DECK_ALIVE',
        day: '2026-12-07',
        signal: { outcome: 'correct', hintUsed: false, latencyMs: 450, taskMode: 'recognize', sourceOrigin: 'imported' },
      },
    });
    await enqueue({ kind: 'today-rule', id: aliveGoalReq, path: '/today/goal', payload: { id: 'GOAL_ALIVE', status: 'active' } });
    await enqueue({ kind: 'today-rule', id: unscopedReq, path: '/today/rules', payload: { kind: 'rest' } });

    const replayed: Array<[string, unknown]> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/lifecycle') return lifecycleResp('2', [{ id: 'PAPER_ERASED', generation: '2' }]);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        replayed.push([url, body.deletionWatermark]);
        if (url === '/api/papers/PAPER_ALIVE/attempts') {
          return okJson({ id: 'PAPER_ALIVE', attempts: [{ requestId: alivePaperReq }] }, '2');
        }
        if (url === '/api/memorize/encounter') return okJson({ key: 'vivid', level: 1, dueDay: '2026-12-08' }, '2');
        return okJson({ id: 'GOAL_ALIVE', rev: 2 }, '2');
      }),
    );

    expect(await synchronizeQueue()).toEqual({ sent: 3, removed: 2 });
    expect(await pendingCount()).toBe(0);
    expect(replayed).toEqual([
      ['/api/papers/PAPER_ALIVE/attempts', '2'],
      ['/api/memorize/encounter', '2'],
      ['/api/today/goal', '2'],
    ]);
  });

  it('moves non-retryable 4xx items to failed list without head-of-line blocking while keeping 401/503 retryable', async () => {
    const bad1 = submissionId();
    const good1 = submissionId();
    const bad2 = submissionId();
    const good2 = submissionId();
    await enqueue({ kind: 'today-rule', id: bad1, path: '/today/rules', payload: { id: 'R_BAD', kind: 'invalid' } });
    await enqueue({ kind: 'today-rule', id: good1, path: '/today/rules', payload: { id: 'R_GOOD_1', kind: 'rest' } });
    await enqueue({ kind: 'paper', id: bad2, paperId: 'PAPER_MISSING', answers: { q1: 'A' } });
    await enqueue({ kind: 'today-rule', id: good2, path: '/today/goal', payload: { id: 'G_GOOD_2', status: 'active' } });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/lifecycle') return lifecycleResp('0');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (body.requestId === bad1) {
          return new Response(JSON.stringify({ error: '规则参数无效', code: 'invalid_rule' }), {
            status: 422,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (body.requestId === bad2) {
          return new Response(JSON.stringify({ error: '试卷不存在' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return okJson({ id: String(body.id ?? 'ok'), rev: 1 }, '0');
      }),
    );

    const res = await synchronizeQueue();
    expect(res.sent).toBe(2);
    expect(res.removed).toBe(0);
    expect(res.failed).toBe(2);
    expect(res.blocked).toBeUndefined();
    expect(await pendingCount()).toBe(0);

    const failed = await listFailedOutboxItems();
    expect(failed.map(item => [item.id, item.status, item.reason])).toEqual([
      [bad1, 422, '规则参数无效'],
      [bad2, 404, '试卷不存在'],
    ]);
    await clearFailedOutboxItems();
    expect(await listFailedOutboxItems()).toEqual([]);

    // 503 stays queued and blocked for later retry.
    const transient = submissionId();
    await enqueue({ kind: 'today-rule', id: transient, path: '/today/rules', payload: { id: 'R_503' } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/lifecycle'
          ? lifecycleResp('0')
          : new Response(JSON.stringify({ error: '服务繁忙' }), { status: 503, headers: { 'Content-Type': 'application/json' } }),
      ),
    );
    const retryRes = await synchronizeQueue();
    expect(retryRes.sent).toBe(0);
    expect(retryRes.failed).toBeUndefined();
    expect(retryRes.blocked).toBeDefined();
    expect(await pendingCount()).toBe(1);
  });

  it('MAN-111 rejects ephemeral_24h from persistent outbox, summarizes N题·M页笔记, lists guarded keys, and emits silent replay events', async () => {
    await expect(
      enqueue({
        kind: 'material', id: submissionId(), title: '临时敏感笔记', text: '不应该落入持久队列',
        purposePreset: 'ephemeral_24h',
      } as never),
    ).rejects.toThrow('阅后即焚的内容不会保存在本机，请联网后使用。');
    expect(await pendingCount()).toBe(0);

    // Guarded kv keys only expose entries matching current watermark.
    await writeGuardedValue(offlinePackCacheKey('pack/reading', 1), { id: 'pack/reading', rev: 1 }, '0');
    await writeGuardedValue(offlinePaperCacheKey('PAPER_CACHED'), { id: 'PAPER_CACHED' }, '0');
    await writeGuardedValue('stale-key', { old: true }, '0');
    expect(await listGuardedKeys('0')).toEqual(
      expect.arrayContaining([offlinePackCacheKey('pack/reading', 1), offlinePaperCacheKey('PAPER_CACHED')]),
    );
    expect(await listGuardedKeys('1')).toEqual([]);

    const packReq = submissionId();
    const paperReq = submissionId();
    const noteReq = submissionId();
    const pages = [new File(['p1'], 'note1.jpg', { type: 'image/jpeg' }), new File(['p2'], 'note2.jpg', { type: 'image/jpeg' })];
    await enqueue({ kind: 'today-pack', id: packReq, packId: 'pack/reading', rev: 1, choice: 0, consent: 'teaching' });
    await enqueue({ kind: 'paper', id: paperReq, paperId: 'PAPER_CACHED', answers: { q1: 'A' } });
    await enqueue({ kind: 'paper-capture', id: noteReq, files: pages, purposePreset: 'learning', extraction: 'vision_llm' });

    const summary = await readOutboxSummary();
    expect(summary).toMatchObject({ total: 3, questions: 2, notes: 2 });
    expect(formatOfflineOutboxCopy(summary)).toBe('已保存在本机 · 联网后自动判分（2 题 · 2 页笔记）');

    const winTarget = new EventTarget();
    vi.stubGlobal('window', winTarget);
    const replayEvents: OutboxReplayEvent[] = [];
    const onChanged = (ev: Event) => {
      const detail = ev instanceof CustomEvent ? ev.detail : null;
      if (detail && typeof detail === 'object' && detail.kind === 'replayed') replayEvents.push(detail as OutboxReplayEvent);
    };
    winTarget.addEventListener(queueChanged, onChanged);

    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === '/api/lifecycle') return lifecycleResp('0');
          if (url === '/api/today/submit') return okJson({ id: 'sub-1', result: 'correct', explanation: '选对了！' }, '0');
          if (url === '/api/papers/PAPER_CACHED/attempts') {
            return okJson({ id: 'PAPER_CACHED', attempts: [{ id: 'att-1', requestId: paperReq, correctCount: 1, total: 1 }] }, '0');
          }
          return okJson(
            { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', purposePreset: 'learning', requestedExtraction: 'vision_llm', pageCount: 2, originals: [{ page: 1, size: 2 }, { page: 2, size: 2 }] },
            '0',
          );
        }),
      );
      const res = await synchronizeQueue();
      expect(res).toMatchObject({ sent: 3, removed: 0, paperCaptures: 1 });
      expect(await pendingCount()).toBe(0);
      expect(replayEvents).toEqual([
        {
          kind: 'replayed', commandKind: 'today-pack', requestId: packReq, packId: 'pack/reading', rev: 1,
          result: 'correct', explanation: '选对了！',
        },
        {
          kind: 'replayed', commandKind: 'paper', requestId: paperReq, paperId: 'PAPER_CACHED',
          receipt: { id: 'PAPER_CACHED', attempts: [{ id: 'att-1', requestId: paperReq, correctCount: 1, total: 1 }] },
        },
      ]);
    } finally {
      winTarget.removeEventListener(queueChanged, onChanged);
    }
  });
});
