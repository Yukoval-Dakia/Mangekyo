// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness';
import { latestKey, recordNewSubmission, synchronizeDeletionAndPrune } from '../deletion-watermark';
import { OfflineStatus } from '../offline-status';
import type { CommuteBookmarkRequest } from '../shared/commute-audio';
import { saveBookmark } from './commute-bookmarks';
import { enqueue, readOutboxSummary, synchronizeQueue } from './offline-outbox';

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
