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

const [ULID_A, ULID_B, ULID_C] = [
  '01ARZ3NDEKTSV4RRFFQ69G5FA1', '01ARZ3NDEKTSV4RRFFQ69G5FA2', '01ARZ3NDEKTSV4RRFFQ69G5FA3',
] as const;
const json = (body: unknown, status = 200, wm = '0') => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'X-Deletion-Watermark': wm },
});
const setOnline = (value: boolean) => { Object.defineProperty(navigator, 'onLine', { configurable: true, value }); };
const goOnline = async () => {
  setOnline(true);
  await act(async () => { window.dispatchEvent(new Event('online')); });
};
const makeBookmark = (id: string, seg: string, wm = '0'): CommuteBookmarkRequest => ({
  requestId: id, deletionWatermark: wm,
  commute: { segmentId: seg, timeZone: 'Asia/Shanghai', at: '2026-12-20T08:00:00Z', basis: `basis:${seg}` },
});
async function queueBookmark(id: string, seg: string, wm = '0') {
  recordNewSubmission(id);
  const req = makeBookmark(id, seg, wm);
  await saveBookmark(req, { title: seg, spokenText: seg, savedAt: '08:00', persisted: 'queued' });
  return req;
}
async function mountStatus() {
  const view = scoped(await mountComponent(<OfflineStatus onOpenMaterial={vi.fn()} />));
  await flushMicrotasks(8);
  const copy = () => view.container.querySelector('.offline-status-copy')?.textContent ?? '';
  return { ...view, copy, waitCopy: (expected: string) => vi.waitFor(() => expect(copy()).toContain(expected)) };
}
const mockApi = (
  wm: () => string, notes?: (init?: RequestInit) => Response, extra?: (url: string) => Response | undefined,
) => vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
  const url = String(input);
  if (url.endsWith('/api/lifecycle')) return json({ watermark: wm(), tombstones: [] }, 200, wm());
  if (url.endsWith('/api/organizer/notes') && notes) return notes(init);
  return extra?.(url) ?? json({}, 404);
});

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
  expect(await readOutboxSummary()).toMatchObject({ total: 2, bookmarks: 2, notes: 0, questions: 0, other: 0 });
  mockApi(() => '0', init => {
    const body = JSON.parse(String(init?.body)) as CommuteBookmarkRequest;
    return json({ id: body.requestId, requestId: body.requestId, rev: 1 }, 201);
  });
  await using view = await mountStatus();
  expect([view.copy().includes('2 条书签'), /判分|页笔记/.test(view.copy())]).toEqual([true, false]);
  await goOnline();
  await view.waitCopy('已保存到整理夹');
  expect([view.copy().includes('2 条书签'), view.copy().includes('判分'), (await readOutboxSummary()).total])
    .toEqual([true, false, 0]);
});

it('MAN-413 混合队列独立统计书签、交入和作答，只对实际判分项返回判分结论', async () => {
  await queueBookmark(ULID_A, 'seg-1');
  recordNewSubmission(ULID_B);
  await enqueue({ kind: 'material', id: ULID_B, title: '笔记', text: '正文' });
  recordNewSubmission(ULID_C);
  await enqueue({ kind: 'today-pack', id: ULID_C, packId: 'pack-1', rev: 1, choice: 0, consent: 'teaching' });
  expect(await readOutboxSummary()).toMatchObject({ total: 3, bookmarks: 1, notes: 1, questions: 1, other: 0 });

  mockApi(() => '0', () => json({ id: ULID_A, requestId: ULID_A, rev: 1 }, 201), url => {
    if (url.endsWith('/api/materials')) return json({ id: ULID_B }, 201);
    if (url.endsWith('/api/today/submit')) return json({ result: 'correct', explanation: 'ok' });
    return undefined;
  });
  setOnline(true);
  await using view = await mountStatus();
  await view.waitCopy('判分结果已原地更新');
  for (const s of ['1 题作答', '1 条书签（已保存到整理夹）', '1 项交入（已保存）']) expect(view.copy()).toContain(s);
  expect([(await readOutboxSummary()).total, await synchronizeQueue()]).toEqual([0, { sent: 0, removed: 0 }]);
});

it('MAN-413 410 旧串讲依据失效与真实删除水位推进、主动取消及失败明确区分', async () => {
  await queueBookmark(ULID_A, 'seg-410');
  mockApi(() => '0', () => json({ error: 'basis gone' }, 410));
  await using view = await mountStatus();
  await goOnline();
  await view.waitCopy('旧串讲依据已失效');
  expect([/删除状态|教学授权|撤权/.test(view.copy()), (await readOutboxSummary()).total]).toEqual([false, 0]);

  setOnline(false);
  await queueBookmark(ULID_A, 'seg-409', '0');
  let lifecycleVersion = '0';
  mockApi(() => lifecycleVersion, () => {
    lifecycleVersion = '1';
    return json({ code: 'deletion_watermark_stale', error: 'stale' }, 409, '1');
  });
  setOnline(true);
  const staleRes = await synchronizeQueue();
  expect([staleRes, staleRes.expired]).toMatchObject([
    { removed: 1, watermarkRemoved: { total: 1, graded: 0, bookmarks: 1, captures: 0, other: 0 } }, undefined,
  ]);

  localStorage.setItem(latestKey, '1');
  setOnline(false);
  await queueBookmark(ULID_B, 'seg-wm-1', '1');
  await queueBookmark(ULID_C, 'seg-wm-2', '1');
  const notePosts = vi.fn(() => json({ id: ULID_B, requestId: ULID_B, rev: 1 }, 201, '2'));
  mockApi(() => '2', notePosts);
  setOnline(true);
  const wmRes = await synchronizeQueue();
  expect([wmRes, wmRes.expired, notePosts.mock.calls.length]).toMatchObject([
    { removed: 2, watermarkRemoved: { total: 2, graded: 0, bookmarks: 2, captures: 0, other: 0 } }, undefined, 0,
  ]);

  localStorage.setItem(latestKey, '2');
  setOnline(false);
  await queueBookmark(ULID_A, 'seg-wm-prune', '2');
  await flushMicrotasks(8);
  mockApi(() => '3');
  await act(async () => { await synchronizeDeletionAndPrune(); });
  await view.waitCopy('删除状态已变化');
  expect([view.copy().includes('1 条旧书签'), view.copy().includes('不会自动补写')]).toEqual([true, true]);

  localStorage.setItem(latestKey, '3');
  setOnline(false);
  await queueBookmark(ULID_B, 'seg-retry', '3');
  let mode: '503' | '422' = '503';
  mockApi(() => '3', () => (mode === '503' ? json({ error: 'busy' }, 503, '3') : json({ error: 'bad' }, 422, '3')));
  await goOnline();
  await view.waitCopy('书签同步暂时失败');
  expect((await readOutboxSummary()).total).toBe(1);

  for (const label of ['丢弃这项提交', '确认丢弃']) {
    await clickElement([...view.container.querySelectorAll('button')].find(b => b.textContent === label)!);
  }
  await view.waitCopy('已取消同步 1 条书签');
  expect((await readOutboxSummary()).total).toBe(0);

  mode = '422';
  setOnline(false);
  await queueBookmark(ULID_C, 'seg-422', '3');
  await goOnline();
  await view.waitCopy('1 条书签同步失败');
  expect((await readOutboxSummary()).total).toBe(0);
});

it('MAN-413 C1 并发 focus/空通知刷新不吞掉 expired 与 prunedOutbox 增量结算', async () => {
  const reqA = await queueBookmark(ULID_A, 'seg-c1-exp');
  await using view = await mountStatus();
  const trigger = (ev: Parameters<typeof notifyQueueChanged>[0]) => act(async () => {
    notifyQueueChanged(ev);
    window.dispatchEvent(new Event('focus'));
    notifyQueueChanged();
  });
  await trigger({
    kind: 'replayed', commandKind: 'commute-bookmark', queueId: bookmarkQueueId(reqA),
    timeZone: 'Asia/Shanghai', result: 'expired', dequeued: true,
  });
  await view.waitCopy('有 1 条书签对应的旧串讲依据已失效');
  await trigger({ prunedOutbox: 1 });
  await view.waitCopy('删除状态已变化，已清除 1');
});

it('MAN-413 C2 跨 tab 失效按去重 queueId 精确计数，不受并发保存/新入队或在线 410 干扰', async () => {
  await queueBookmark(ULID_A, 'seg-c2-exp');
  await using view = await mountStatus();
  const getRows = () => transactStore<OutboxRow[]>('outbox', 'readonly', s => s.getAll());
  const [rowA] = await getRows();
  if (!rowA || rowA.kind !== 'commute-bookmark') throw new Error('expected queued bookmark');
  recordNewSubmission(ULID_B);
  const reqB = makeBookmark(ULID_B, 'seg-c2-new');
  await transactStore('outbox', 'readwrite', s =>
    s.add({ kind: 'commute-bookmark', id: bookmarkQueueId(reqB), payload: reqB, deletionWatermark: '0' }),
  );
  await act(async () => { await finishBookmark(rowA, 'expired'); });
  await view.waitCopy('有 1 条书签对应的旧串讲依据已失效');
  expect(view.copy()).toContain('1 条书签');

  await queueBookmark(ULID_C, 'seg-c2-exp2');
  await flushMicrotasks(8);
  const rows = await getRows();
  const byReq = (id: string) => rows.find(r => r.kind === 'commute-bookmark' && r.payload.requestId === id);
  const [rowB, rowC] = [byReq(ULID_B), byReq(ULID_C)];
  if (!rowB || rowB.kind !== 'commute-bookmark' || !rowC || rowC.kind !== 'commute-bookmark') {
    throw new Error('expected two queued bookmarks');
  }
  await act(async () => {
    await finishBookmark(rowB, 'saved');
    await finishBookmark(rowC, 'expired');
  });
  await view.waitCopy('有 2 条书签对应的旧串讲依据已失效');
  await act(async () => { await cancelBookmarkSave(makeBookmark(ULID_A, 'seg-online-410'), 'tok-online', true); });
  await flushMicrotasks(8);
  expect(view.copy()).toContain('有 2 条书签对应的旧串讲依据已失效');
});

it('MAN-413 C3 延迟超过 150ms 的同 eventId BroadcastChannel 回声不双计 prunedWatermark', async () => {
  const peers = new Map<string, Set<DelayedChannel>>();
  class DelayedChannel extends EventTarget {
    private closed = false;
    constructor(readonly name: string) {
      super();
      (peers.get(name) ?? peers.set(name, new Set()).get(name)!).add(this);
    }
    postMessage(data: unknown) {
      const targets = [...(peers.get(this.name) ?? [])].filter(p => p !== this && !p.closed);
      window.setTimeout(() => {
        for (const p of targets) if (!p.closed) p.dispatchEvent(new MessageEvent('message', { data }));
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
    await using view = await mountStatus();
    mockApi(() => '1');
    await act(async () => { await synchronizeDeletionAndPrune(); });
    await view.waitCopy('已清除 1 条旧书签');
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await flushMicrotasks(8);
    expect([view.copy().includes('已清除 1 条旧书签'), view.copy().includes('已清除 2')]).toEqual([true, false]);

    const remote = new DelayedChannel(queueChanged);
    for (let i = 0; i < 2; i++) {
      remote.postMessage({ eventId: 'remote-tab-prune-1', prunedOutbox: 1, prunedKinds: ['commute-bookmark'] });
    }
    remote.close();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    await flushMicrotasks(8);
    expect([view.copy().includes('已清除 2 条旧书签'), view.copy().includes('已清除 3')]).toEqual([true, false]);
  } finally {
    vi.useRealTimers();
  }
});

it('MAN-44 同步后刷新可打开拍卷，删除水位推进后撤下入口', async () => {
  recordNewSubmission(ULID_A);
  // fake-indexeddb 只克隆 happy-dom 文件的自有字段。
  const files = [1, 2].map(size => Object.defineProperty(new File(['x'.repeat(size)], size + '.jpg'),
    'size', { enumerable: true, value: size }));
  await enqueue({ kind: 'paper-capture', id: ULID_A, files });
  let watermark = '0';
  mockApi(() => watermark, undefined, url => url.endsWith('/api/intake') ? json({
    id: ULID_B, purposePreset: 'save_only', pageCount: 2,
    originals: [{ page: 1, size: 1 }, { page: 2, size: 2 }],
  }, 201) : undefined);
  setOnline(true);
  expect(await synchronizeQueue()).toMatchObject({ sent: 1, paperCaptures: 1 });
  await using view = await mountStatus();
  const link = () => view.container.querySelector(`a[href="/materials/saved/${ULID_B}"]`);
  await vi.waitFor(() => expect(link()?.textContent).toContain('2 页'));
  watermark = '1';
  await act(async () => { await synchronizeDeletionAndPrune(); });
  expect(link()).toBeNull();
});

it('MAN-413 C4 多页 paper-capture 按件统计且遗留 practice 归入 other 不提示自动判分', async () => {
  recordNewSubmission(ULID_A);
  await enqueue({ kind: 'paper-capture', id: ULID_A, files: ['p1', 'p2', 'p3'].map(p => new File(['1'], `${p}.jpg`)) });
  const captureOnly = await readOutboxSummary();
  await transactStore('outbox', 'readwrite', s =>
    s.add({ kind: 'practice', id: ULID_B, version: 'v1', answers: { q1: 0 }, deletionWatermark: '0' }),
  );
  const withLegacy = await readOutboxSummary();
  const [c1, c2, c3] = [
    formatOfflineOutboxCopy(captureOnly), formatOfflineOutboxCopy(withLegacy),
    formatOfflineOutboxCopy({ total: 1, questions: 0, notes: 0, bookmarks: 0, other: 1, paperIds: [], packKeys: [] }),
  ];
  expect([
    captureOnly, withLegacy,
    c1.includes('1 项交入'), /3 项交入|判分/.test(c1),
    c2.includes('1 项交入 · 另 1 项'), /判分|作答/.test(c2),
    c3.includes('1 项'), /判分|作答/.test(c3),
  ]).toMatchObject([
    { total: 1, questions: 0, notes: 1, bookmarks: 0, other: 0 },
    { total: 2, questions: 0, notes: 1, bookmarks: 0, other: 1 },
    true, false, true, false, true, false,
  ]);
});
