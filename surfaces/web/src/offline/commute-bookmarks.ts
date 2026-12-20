import { ApiError, requestId } from '../api';
import { bindDeletionWatermark, observedDeletionWatermark, validWatermark } from '../deletion-watermark';
import {
  bookmarkQueueId, commuteBookmarksKey, settleBookmarks, type BookmarkResult, type CommuteBookmark, type CommuteBookmarkRequest,
} from '../shared/commute-audio';
import { isRecord } from '../shared/safe-values';
import { notifyQueueChanged, openClientDb, transactStore } from './client-store';
import type { OutboxReplayEvent, OutboxRow } from './offline-outbox';

// requestId 已绑定学习者、水位、版本和含期次的段 ID。授权变化还须区分 basis。
type Briefing = { readonly bookmarks?: Readonly<Record<string, CommuteBookmarkRequest>> };
export const briefingKey = (zone: string, generation: string) => `commute-briefing:${zone}:${generation}`;
export const expiredKey = (zone: string, generation: string) => `commute-expired:${zone}:${generation}`;
export const hasExpiredRequest = (data: Briefing, ids: readonly string[]) =>
  Object.values(data.bookmarks ?? {}).some(request => ids.includes(bookmarkQueueId(request)));

const issuedAt = (data?: Briefing) => Date.parse(Object.values(data?.bookmarks ?? {})[0]?.commute.at ?? '');

// 和 410 结算串行，防止更早开始的加载或离线预取在失效后把旧副本写回来。
export async function cacheBriefing(
  zone: string, generation: string, data: Briefing, signal: AbortSignal, fromCache = false,
) {
  const result: { status: 'stale' | 'expired' | 'accepted'; denied: string[] } = { status: 'stale', denied: [] };
  await transactStore('kv', fromCache ? 'readonly' : 'readwrite', store => {
    const key = briefingKey(zone, generation);
    const current = store.get(key);
    const denied = store.get(expiredKey(zone, generation));
    denied.onsuccess = () => {
      if (signal.aborted || observedDeletionWatermark() !== generation) return;
      result.denied = denied.result?.value ?? [];
      if (hasExpiredRequest(data, result.denied)) {
        result.status = 'expired';
        return;
      }
      // 同一时刻的不同副本无法排序，保留已接受的版本，迟到响应也不能用于播放。
      const previous = current.result?.value;
      const incoming = issuedAt(data), latest = issuedAt(previous);
      if (!Number.isFinite(incoming) || latest > incoming) return;
      // 离线副本从读取到使用之间也可能被另一页替换或撤下。
      if (fromCache || latest === incoming) {
        if (JSON.stringify(previous) !== JSON.stringify(data)) return;
      } else {
        if (incoming <= (denied.result?.expiredThrough ?? 0)) return;
        store.put({ key, value: data, deletionWatermark: generation, updatedAt: Date.now() });
      }
      result.status = 'accepted';
    };
    return denied;
  });
  return result;
}

type QueuedBookmark = Extract<OutboxRow, { kind: 'commute-bookmark' }>;
type Attempt = { segmentId: string; queueId: string; token: string; startedAt: number };
type BookmarkRow = { value: CommuteBookmark[]; attempts?: Attempt[]; deletionWatermark: string };
type Change =
  | { kind: 'begin'; attempt: Attempt }
  | { kind: 'cancel'; token: string; expired?: CommuteBookmarkRequest }
  | { kind: 'remove'; item: CommuteBookmark }
  | { kind: 'save'; item: CommuteBookmark; token?: string; enqueue?: CommuteBookmarkRequest }
  | { kind: 'settle'; row: QueuedBookmark; result: BookmarkResult };

// 只在事务内对最新值应用一次操作。进行中的请求不占列表名额，移除或挤出标记也撤销它的写回资格。
function applyChange(row: BookmarkRow, change: Change) {
  const items = row.value;
  const attempts = row.attempts ?? [];
  if (change.kind === 'begin') {
    // 异常关闭的标签页无法清理请求。仅保留一天内的在途标识，不保存正文。
    const { attempt } = change;
    const cutoff = Date.now() - 86_400_000;
    row.attempts = attempts.filter(a => a.startedAt > cutoff);
    row.attempts.push(attempt);
    return;
  }
  if (change.kind === 'cancel') {
    row.attempts = attempts.filter(a => a.token !== change.token);
    return;
  }
  if (change.kind === 'settle') {
    // 出队只结算匹配的待同步项。旧依据失效不能撤销同段正在进行的在线保存。
    row.value = settleBookmarks(items, change.row.id, change.result);
    return;
  }
  if (change.kind === 'remove') {
    const remaining = items.filter(b => b.segmentId !== change.item.segmentId || b.queueId !== change.item.queueId);
    if (remaining.length === items.length) return;
    row.value = remaining;
  } else {
    const { item, token } = change;
    if (token && !attempts.some(a => a.token === token && a.queueId === item.queueId)) return;
    // 另一页可能仍持旧依据，发起或完成保存都不代表同段的其他请求已失效。
    if (token) row.attempts = attempts.filter(a => a.token !== token);
    if (item.persisted === 'queued' && items.some(b => b.segmentId === item.segmentId && b.persisted === 'saved')) return;
    row.value = [item, ...items.filter(b => b.segmentId !== item.segmentId)].slice(0, 12);
  }
  const removed = items.filter(old => !row.value.some(b => b.segmentId === old.segmentId));
  if (removed.length && row.attempts) row.attempts = row.attempts.filter(a => !removed.some(b => b.segmentId === a.segmentId));
}

function matchesQueueEntry(existing: OutboxRow, request: CommuteBookmarkRequest) {
  return existing.kind === 'commute-bookmark' && existing.deletionWatermark === request.deletionWatermark &&
    existing.payload.commute.segmentId === request.commute.segmentId && bookmarkQueueId(existing.payload) === bookmarkQueueId(request);
}

async function changeBookmarks(timeZone: string, deletionWatermark: string, change: Change) {
  const key = commuteBookmarksKey(timeZone, deletionWatermark);
  const db = await openClientDb();
  const enqueue = change.kind === 'save' ? change.enqueue : undefined;
  const replay = change.kind === 'settle' ? change.row : undefined;
  const expired = change.kind === 'cancel' ? change.expired
    : change.kind === 'settle' && change.result === 'expired' ? change.row.payload : undefined;
  const deniedKey = expiredKey(timeZone, deletionWatermark);
  const dataKey = briefingKey(timeZone, deletionWatermark);
  const saving = change.kind === 'begin' ? change.attempt.queueId : change.kind === 'save' ? change.item.queueId : undefined;
  let blocked = false;
  let changed = false;
  let dequeued = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(enqueue || replay || expired ? ['outbox', 'kv'] : ['kv'], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('这期串讲已更新，请重新打开。'));
      const store = tx.objectStore('kv');
      const queueId = expired ? bookmarkQueueId(expired) : enqueue ? bookmarkQueueId(enqueue) : replay?.id;
      const denied = store.get(deniedKey);
      const briefing = expired && store.get(dataKey);
      const queued = queueId ? tx.objectStore('outbox').index('id').get(queueId) : null;
      const cached = store.get(key);
      cached.onsuccess = () => {
        const existing: OutboxRow | undefined = queued?.result;
        if (replay) {
          // 无 Web Locks 时也不能用上一轮的回执结算同 ID 的新队列项。
          if (existing?.position === replay.position) {
            tx.objectStore('outbox').delete(replay.position);
            dequeued = true;
          } else if (!expired) return;
        }
        if (!validWatermark(deletionWatermark) || observedDeletionWatermark() !== deletionWatermark) {
          if (!replay) tx.abort();
          return;
        }
        const ids: string[] = denied.result?.value ?? [];
        if (saving && ids.includes(saving)) {
          blocked = true;
          return;
        }
        if (expired && queueId) {
          const data = briefing?.result?.value;
          const matches = data && hasExpiredRequest(data, [queueId]);
          // 清除正文后仍保留签发时间。旧回执可能对应同一依据更早的请求，不能让排序倒退。
          const expiredThrough = Math.max(
            denied.result?.expiredThrough ?? 0, Date.parse(expired.commute.at) || 0, matches ? issuedAt(data) || 0 : 0,
          );
          if (!ids.includes(queueId)) ids.push(queueId);
          store.put({ key: deniedKey, value: ids, expiredThrough, deletionWatermark, updatedAt: Date.now() });
          if (matches) store.delete(dataKey);
          if (!replay && existing && matchesQueueEntry(existing, expired)) {
            tx.objectStore('outbox').delete(existing.position);
            dequeued = true;
          }
        }
        // 即使同一请求已被别页丢弃，410 对原节目的复核仍成立；新队列项按自己的位置结算。
        if (enqueue) {
          if (bindDeletionWatermark(enqueue.requestId) !== deletionWatermark || (existing && !matchesQueueEntry(existing, enqueue))) {
            tx.abort();
            return;
          }
          if (!existing) tx.objectStore('outbox').add({ kind: 'commute-bookmark', id: queueId, payload: enqueue, deletionWatermark });
        }
        const row: BookmarkRow = cached.result ?? { value: [], deletionWatermark };
        if (row.deletionWatermark !== deletionWatermark || !Array.isArray(row.value) || !row.value.every(isRecord)) return;
        const { value, attempts } = row;
        if (expired) {
          if (value.some(b => b.queueId === queueId)) row.value = value.filter(b => b.queueId !== queueId);
          row.attempts = attempts?.filter(a => a.queueId !== queueId) ?? [];
        } else applyChange(row, change);
        changed = value !== row.value;
        if (changed || attempts !== row.attempts) store.put({ ...row, key, updatedAt: Date.now() });
      };
    });
  } finally { db.close(); }
  if (blocked) throw new ApiError(410, '这段串讲已失效，请重新获取。');
  if (expired && observedDeletionWatermark() === deletionWatermark) {
    notifyQueueChanged({
      kind: 'replayed',
      commandKind: 'commute-bookmark',
      queueId: bookmarkQueueId(expired),
      timeZone,
      result: 'expired',
      dequeued,
    } satisfies OutboxReplayEvent);
  } else if (change.kind === 'settle' && dequeued) {
    // 再次离线保存已存段落时，标记不会降级为待同步，但排队提示仍需收到本次出队结果。
    notifyQueueChanged(observedDeletionWatermark() === deletionWatermark ? {
      kind: 'replayed',
      commandKind: change.row.kind,
      queueId: change.row.id,
      timeZone,
      result: change.result,
      dequeued: true,
    } satisfies OutboxReplayEvent : null);
  } else if (changed || enqueue) notifyQueueChanged();
  return changed;
}

export async function beginBookmarkSave(request: CommuteBookmarkRequest) {
  const attempt = { segmentId: request.commute.segmentId, queueId: bookmarkQueueId(request), token: requestId(), startedAt: Date.now() };
  // 本机库不可用仍允许在线保存笔记。登记失败的标识在回包时无法匹配，不能重建标记。
  await changeBookmarks(request.commute.timeZone, request.deletionWatermark, { kind: 'begin', attempt }).catch(error => {
    if (error instanceof ApiError) throw error;
  });
  return attempt.token;
}

export function cancelBookmarkSave(request: CommuteBookmarkRequest, token: string, expired: boolean) {
  return changeBookmarks(request.commute.timeZone, request.deletionWatermark, {
    kind: 'cancel', token, ...(expired && { expired: request }),
  });
}

export function saveBookmark(
  request: CommuteBookmarkRequest,
  item: Pick<CommuteBookmark, 'title' | 'spokenText' | 'savedAt'> & { persisted: 'saved' | 'queued' },
  token?: string,
) {
  return changeBookmarks(request.commute.timeZone, request.deletionWatermark, {
    kind: 'save', item: { ...item, segmentId: request.commute.segmentId, queueId: bookmarkQueueId(request) }, ...(token && { token }),
    ...(item.persisted === 'queued' && { enqueue: request }),
  });
}

export function removeBookmark(timeZone: string, generation: string, item: CommuteBookmark) {
  return changeBookmarks(timeZone, generation, { kind: 'remove', item });
}

export function finishBookmark(row: QueuedBookmark, result: BookmarkResult) {
  return changeBookmarks(row.payload.commute.timeZone, row.payload.deletionWatermark, { kind: 'settle', row, result });
}
