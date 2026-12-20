// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness';
import { latestKey, recordNewSubmission, synchronizeDeletionAndPrune } from '../deletion-watermark';
import { formatOfflineOutboxCopy, OfflineStatus } from '../offline-status';
import { bookmarkQueueId, type CommuteBookmarkRequest } from '../shared/commute-audio';
import { notifyQueueChanged, queueChanged, transactStore } from './client-store';
import { cancelBookmarkSave, finishBookmark, saveBookmark } from './commute-bookmarks';
import { enqueue, readOutboxSummary, synchronizeQueue, type OutboxRow } from './offline-outbox';

const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
const ULID_B = '01ARZ3NDEKTSV4RRFFQ69G5FA2';
const ULID_C = '01ARZ3NDEKTSV4RRFFQ69G5FA3';

const json = (body: unknown, status = 200, wm = '0') => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'X-Deletion-Watermark': wm },
});

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value });
}

function makeBookmark(id: string, seg: string, wm = '0'): CommuteBookmarkRequest {
  return {
    requestId: id, deletionWatermark: wm,
    commute: { segmentId: seg, timeZone: 'Asia/Shanghai', at: '2026-12-20T08:00:00Z', basis: `basis:${seg}` },
  };
}

async function queueBookmark(id: string, seg: string, wm = '0') {
  recordNewSubmission(id);
  const req = makeBookmark(id, seg, wm);
  await saveBookmark(req, { title: seg, spokenText: seg, savedAt: '08:00', persisted: 'queued' });
  return req;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('indexedDB', new IDBFactory());
  setOnline(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('MAN-413 纯书签队列按书签数量提示待同步与已保存到整理夹，不报作答或判分', async () => {
  await queueBookmark(ULID_A, 'seg-1');
  await queueBookmark(ULID_B, 'seg-2');
  const summary = await readOutboxSummary();
  expect(summary).toMatchObject({ total: 2, bookmarks: 2, notes: 0, questions: 0, other: 0 });

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '0', tombstones: [] });
    if (url.endsWith('/api/organizer/notes')) {
      const body = JSON.parse(String(init?.body)) as CommuteBookmarkRequest;
      return json({ id: body.requestId, requestId: body.requestId, rev: 1 }, 201);
    }
    return json({}, 404);
  });

  await using view = scoped(await mountComponent(<OfflineStatus onOpenMaterial={vi.fn()} />));
  await flushMicrotasks(8);
  const copy = () => view.container.querySelector('.offline-status-copy')?.textContent ?? '';
  expect(copy()).toContain('2 条书签');
  expect(copy()).not.toMatch(/判分|页笔记/);

  setOnline(true);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await vi.waitFor(() => expect(copy()).toContain('已保存到整理夹'));
  expect(copy()).toContain('2 条书签');
  expect(copy()).not.toContain('判分');
  expect((await readOutboxSummary()).total).toBe(0);
});

it('MAN-413 混合队列独立统计书签、交入和作答，只对实际判分项返回判分结论', async () => {
  await queueBookmark(ULID_A, 'seg-1');
  recordNewSubmission(ULID_B);
  await enqueue({ kind: 'material', id: ULID_B, title: '笔记', text: '正文' });
  recordNewSubmission(ULID_C);
  await enqueue({ kind: 'today-pack', id: ULID_C, packId: 'pack-1', rev: 1, choice: 0, consent: 'teaching' });

  const summary = await readOutboxSummary();
  expect(summary).toMatchObject({ total: 3, bookmarks: 1, notes: 1, questions: 1, other: 0 });

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '0', tombstones: [] });
    if (url.endsWith('/api/organizer/notes')) return json({ id: ULID_A, requestId: ULID_A, rev: 1 }, 201);
    if (url.endsWith('/api/materials')) return json({ id: ULID_B }, 201);
    if (url.endsWith('/api/today/submit')) return json({ result: 'correct', explanation: 'ok' });
    return json({}, 404);
  });

  setOnline(true);
  await using view = scoped(await mountComponent(<OfflineStatus onOpenMaterial={vi.fn()} />));
  const copy = () => view.container.querySelector('.offline-status-copy')?.textContent ?? '';
  await vi.waitFor(() => expect(copy()).toContain('1 题作答'));
  expect(copy()).toContain('判分结果已原地更新');
  expect(copy()).toContain('1 条书签（已保存到整理夹）');
  expect(copy()).toContain('1 项交入（已保存）');
  expect((await readOutboxSummary()).total).toBe(0);

  // 二次空队列同步不重复计数
  const again = await synchronizeQueue();
  expect(again).toEqual({ sent: 0, removed: 0 });
});

it('MAN-413 410 旧串讲依据失效与真实删除水位推进、主动取消及失败明确区分', async () => {
  await queueBookmark(ULID_A, 'seg-410');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '0', tombstones: [] });
    if (url.endsWith('/api/organizer/notes')) return json({ error: 'basis gone' }, 410);
    return json({}, 404);
  });

  await using view = scoped(await mountComponent(<OfflineStatus onOpenMaterial={vi.fn()} />));
  await flushMicrotasks(8);
  const copy = () => view.container.querySelector('.offline-status-copy')?.textContent ?? '';

  setOnline(true);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await vi.waitFor(() => expect(copy()).toContain('旧串讲依据已失效'));
  expect(copy()).not.toContain('删除状态');
  expect(copy()).not.toMatch(/教学授权|撤权/);
  expect((await readOutboxSummary()).total).toBe(0);

  // 47: 重放期间服务端水位推进返回 409 deletion_watermark_stale -> 重读水位并清除，不自动补写
  setOnline(false);
  await queueBookmark(ULID_A, 'seg-409', '0');
  let lifecycleVersion = '0';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/lifecycle')) {
      return json({ watermark: lifecycleVersion, tombstones: [] }, 200, lifecycleVersion);
    }
    if (url.endsWith('/api/organizer/notes')) {
      lifecycleVersion = '1';
      return json({ code: 'deletion_watermark_stale', error: 'stale' }, 409, '1');
    }
    return json({}, 404);
  });
  setOnline(true);
  const staleResult = await synchronizeQueue();
  expect(staleResult.removed).toBe(1);
  expect(staleResult.watermarkRemoved).toEqual({ total: 1, graded: 0, bookmarks: 1, captures: 0, other: 0 });
  expect(staleResult.expired).toBeUndefined();

  // 真实删除水位推进（46）：交代受影响数量与需重新主动收藏的范围，不自动补写
  localStorage.setItem(latestKey, '1');
  setOnline(false);
  await queueBookmark(ULID_B, 'seg-wm-1', '1');
  await queueBookmark(ULID_C, 'seg-wm-2', '1');
  const notePosts = vi.fn(() => json({ id: ULID_B, requestId: ULID_B, rev: 1 }, 201, '2'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '2', tombstones: [] }, 200, '2');
    if (url.endsWith('/api/organizer/notes')) return notePosts();
    return json({}, 404);
  });

  setOnline(true);
  const wmResult = await synchronizeQueue();
  expect(wmResult.removed).toBe(2);
  expect(wmResult.watermarkRemoved).toEqual({ total: 2, graded: 0, bookmarks: 2, captures: 0, other: 0 });
  expect(wmResult.expired).toBeUndefined();
  expect(notePosts).not.toHaveBeenCalled();

  // 跨模块 pruneStaleClientStore 路径也汇报书签水位清除范围
  localStorage.setItem(latestKey, '2');
  setOnline(false);
  await queueBookmark(ULID_A, 'seg-wm-prune', '2');
  await flushMicrotasks(8);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input).endsWith('/api/lifecycle')) return json({ watermark: '3', tombstones: [] }, 200, '3');
    return json({}, 404);
  });
  await act(async () => { await synchronizeDeletionAndPrune(); });
  await vi.waitFor(() => expect(copy()).toContain('删除状态已变化'));
  expect(copy()).toContain('1 条旧书签');
  expect(copy()).toContain('不会自动补写');

  // 503 可重试失败保留队列，两步确认主动取消与 422 不可重试失败分别反馈
  localStorage.setItem(latestKey, '3');
  setOnline(false);
  await queueBookmark(ULID_B, 'seg-retry', '3');
  let mode: '503' | '422' = '503';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '3', tombstones: [] }, 200, '3');
    if (url.endsWith('/api/organizer/notes')) {
      return mode === '503' ? json({ error: 'busy' }, 503, '3') : json({ error: 'bad' }, 422, '3');
    }
    return json({}, 404);
  });
  setOnline(true);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await vi.waitFor(() => expect(copy()).toContain('书签同步暂时失败'));
  expect((await readOutboxSummary()).total).toBe(1);

  await clickElement([...view.container.querySelectorAll('button')].find(b => b.textContent === '丢弃这项提交')!);
  await clickElement([...view.container.querySelectorAll('button')].find(b => b.textContent === '确认丢弃')!);
  await vi.waitFor(() => expect(copy()).toContain('已取消同步 1 条书签'));
  expect((await readOutboxSummary()).total).toBe(0);

  mode = '422';
  setOnline(false);
  await queueBookmark(ULID_C, 'seg-422', '3');
  setOnline(true);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await vi.waitFor(() => expect(copy()).toContain('1 条书签同步失败'));
  expect((await readOutboxSummary()).total).toBe(0);
});

it('MAN-413 C1 并发 focus/空通知刷新不吞掉 expired 与 prunedOutbox 增量结算', async () => {
  const reqA = await queueBookmark(ULID_A, 'seg-c1-exp');
  await using view = scoped(await mountComponent(<OfflineStatus onOpenMaterial={vi.fn()} />));
  await flushMicrotasks(8);
  const copy = () => view.container.querySelector('.offline-status-copy')?.textContent ?? '';

  await act(async () => {
    notifyQueueChanged({
      kind: 'replayed', commandKind: 'commute-bookmark',
      queueId: bookmarkQueueId(reqA), timeZone: 'Asia/Shanghai', result: 'expired', dequeued: true,
    });
    window.dispatchEvent(new Event('focus'));
    notifyQueueChanged();
  });
  await vi.waitFor(() => expect(copy()).toContain('有 1 条书签对应的旧串讲依据已失效'));

  await act(async () => {
    notifyQueueChanged({ prunedOutbox: 1 });
    window.dispatchEvent(new Event('focus'));
    notifyQueueChanged();
  });
  await vi.waitFor(() => expect(copy()).toContain('删除状态已变化，已清除 1'));
});

it('MAN-413 C2 跨 tab 失效按去重 queueId 精确计数，不受并发保存/新入队或在线 410 干扰', async () => {
  await queueBookmark(ULID_A, 'seg-c2-exp');
  await using view = scoped(await mountComponent(<OfflineStatus onOpenMaterial={vi.fn()} />));
  await flushMicrotasks(8);
  const copy = () => view.container.querySelector('.offline-status-copy')?.textContent ?? '';

  // 1 条 410 失效的同时并发入队 1 条新书签（prev.bookmarks - next.bookmarks === 0），仍精确报 1 条失效
  const [rowA] = await transactStore<OutboxRow[]>('outbox', 'readonly', s => s.getAll());
  if (!rowA || rowA.kind !== 'commute-bookmark') throw new Error('expected queued bookmark');
  recordNewSubmission(ULID_B);
  const reqB = makeBookmark(ULID_B, 'seg-c2-new');
  await transactStore('outbox', 'readwrite', s =>
    s.add({ kind: 'commute-bookmark', id: bookmarkQueueId(reqB), payload: reqB, deletionWatermark: '0' }),
  );
  await act(async () => { await finishBookmark(rowA, 'expired'); });
  await vi.waitFor(() => expect(copy()).toContain('有 1 条书签对应的旧串讲依据已失效'));
  expect(copy()).toContain('1 条书签');

  // 2 条中 1 条保存 + 1 条 410 失效（prev - next === 2），只报新增的 1 条失效（累计 2 条，不误报 3 条）
  await queueBookmark(ULID_C, 'seg-c2-exp2');
  await flushMicrotasks(8);
  const rows = await transactStore<OutboxRow[]>('outbox', 'readonly', s => s.getAll());
  const rowB = rows.find(r => r.kind === 'commute-bookmark' && r.payload.requestId === ULID_B);
  const rowC = rows.find(r => r.kind === 'commute-bookmark' && r.payload.requestId === ULID_C);
  if (!rowB || rowB.kind !== 'commute-bookmark' || !rowC || rowC.kind !== 'commute-bookmark') {
    throw new Error('expected two queued bookmarks');
  }
  await act(async () => {
    await finishBookmark(rowB, 'saved');
    await finishBookmark(rowC, 'expired');
  });
  await vi.waitFor(() => expect(copy()).toContain('有 2 条书签对应的旧串讲依据已失效'));

  // 纯在线 410（不在出站队列）携带 dequeued=false，不误报待同步移除
  await act(async () => {
    await cancelBookmarkSave(makeBookmark(ULID_A, 'seg-online-410'), 'tok-online', true);
  });
  await flushMicrotasks(8);
  expect(copy()).toContain('有 2 条书签对应的旧串讲依据已失效');
});

it('MAN-413 C3 延迟超过 150ms 的同 eventId BroadcastChannel 回声不双计 prunedWatermark', async () => {
  const peers = new Map<string, Set<DelayedChannel>>();
  class DelayedChannel extends EventTarget {
    readonly name: string;
    private closed = false;
    constructor(name: string) {
      super();
      this.name = name;
      const set = peers.get(name) ?? new Set();
      set.add(this);
      peers.set(name, set);
    }
    postMessage(data: unknown) {
      const targets = [...(peers.get(this.name) ?? [])].filter(peer => peer !== this && !peer.closed);
      window.setTimeout(() => {
        for (const peer of targets) {
          if (!peer.closed) peer.dispatchEvent(new MessageEvent('message', { data }));
        }
      }, 200);
    }
    close() {
      this.closed = true;
      peers.get(this.name)?.delete(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', DelayedChannel);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await queueBookmark(ULID_A, 'seg-c3');
    await using view = scoped(await mountComponent(<OfflineStatus onOpenMaterial={vi.fn()} />));
    await flushMicrotasks(8);
    const copy = () => view.container.querySelector('.offline-status-copy')?.textContent ?? '';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith('/api/lifecycle')) return json({ watermark: '1', tombstones: [] }, 200, '1');
      return json({}, 404);
    });
    await act(async () => { await synchronizeDeletionAndPrune(); });
    await vi.waitFor(() => expect(copy()).toContain('已清除 1 条旧书签'));

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await flushMicrotasks(8);
    expect(copy()).toContain('已清除 1 条旧书签');
    expect(copy()).not.toContain('已清除 2');

    // 另一 tab 不同 eventId 的 BroadcastChannel 通知正常累加，重复同 eventId 不再双计
    const remote = new DelayedChannel(queueChanged);
    remote.postMessage({ eventId: 'remote-tab-prune-1', prunedOutbox: 1, prunedKinds: ['commute-bookmark'] });
    remote.postMessage({ eventId: 'remote-tab-prune-1', prunedOutbox: 1, prunedKinds: ['commute-bookmark'] });
    remote.close();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await flushMicrotasks(8);
    expect(copy()).toContain('已清除 2 条旧书签');
    expect(copy()).not.toContain('已清除 3');
  } finally {
    vi.useRealTimers();
  }
});

it('MAN-413 C4 多页 paper-capture 按件统计且遗留 practice 归入 other 不提示自动判分', async () => {
  recordNewSubmission(ULID_A);
  const files = [new File(['1'], 'p1.jpg'), new File(['2'], 'p2.jpg'), new File(['3'], 'p3.jpg')];
  await enqueue({ kind: 'paper-capture', id: ULID_A, files });
  const captureOnly = await readOutboxSummary();
  expect(captureOnly).toMatchObject({ total: 1, questions: 0, notes: 1, bookmarks: 0, other: 0 });
  expect(formatOfflineOutboxCopy(captureOnly)).toContain('1 项交入');
  expect(formatOfflineOutboxCopy(captureOnly)).not.toMatch(/3 项交入|判分/);

  await transactStore('outbox', 'readwrite', s =>
    s.add({ kind: 'practice', id: ULID_B, version: 'v1', answers: { q1: 0 }, deletionWatermark: '0' }),
  );
  const withLegacy = await readOutboxSummary();
  expect(withLegacy).toMatchObject({ total: 2, questions: 0, notes: 1, bookmarks: 0, other: 1 });
  expect(formatOfflineOutboxCopy(withLegacy)).toContain('1 项交入 · 另 1 项');
  expect(formatOfflineOutboxCopy(withLegacy)).not.toMatch(/判分|作答/);

  const practiceOnlyCopy = formatOfflineOutboxCopy({
    total: 1, questions: 0, notes: 0, bookmarks: 0, other: 1, paperIds: [], packKeys: [],
  });
  expect(practiceOnlyCopy).toContain('1 项');
  expect(practiceOnlyCopy).not.toMatch(/判分|作答/);
});
