import { requestId } from '../api';
import { bindDeletionWatermark, observedDeletionWatermark, validWatermark } from '../deletion-watermark';
import {
  bookmarkQueueId, commuteBookmarksKey, settleBookmarks, type BookmarkResult, type CommuteBookmark, type CommuteBookmarkRequest,
} from '../shared/commute-audio';
import { isRecord } from '../shared/safe-values';
import { notifyQueueChanged, openClientDb } from './client-store';
import type { OutboxReplayEvent, OutboxRow } from './offline-outbox';

type QueuedBookmark = Extract<OutboxRow, { kind: 'commute-bookmark' }>;
type Attempt = { segmentId: string; queueId: string; token: string; startedAt: number };
type BookmarkRow = { value: CommuteBookmark[]; attempts?: Attempt[]; deletionWatermark: string };
type Change =
  | { kind: 'begin'; attempt: Attempt }
  | { kind: 'cancel'; token: string }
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
    row.attempts = attempts.filter(a => a.startedAt > Date.now() - 86_400_000 &&
      (a.segmentId !== attempt.segmentId || a.queueId === attempt.queueId));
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
    row.attempts = attempts.filter(a => a.token !== token && (a.segmentId !== item.segmentId || a.queueId === item.queueId));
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
  let changed = false;
  let dequeued = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(enqueue || replay ? ['outbox', 'kv'] : ['kv'], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('这期串讲已更新，请重新打开。'));
      const store = tx.objectStore('kv');
      const queueId = enqueue ? bookmarkQueueId(enqueue) : replay?.id;
      const queued = queueId ? tx.objectStore('outbox').index('id').get(queueId) : null;
      const cached = store.get(key);
      cached.onsuccess = () => {
        const existing: OutboxRow | undefined = queued?.result;
        if (replay) {
          // 无 Web Locks 时也不能用上一轮的回执结算同 ID 的新队列项。
          if (existing?.position !== replay.position) return;
          tx.objectStore('outbox').delete(replay.position);
          dequeued = true;
        }
        if (!validWatermark(deletionWatermark) || observedDeletionWatermark() !== deletionWatermark) {
          if (!replay) tx.abort();
          return;
        }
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
        applyChange(row, change);
        changed = value !== row.value;
        if (changed || attempts !== row.attempts) store.put({ ...row, key, updatedAt: Date.now() });
      };
    });
  } finally { db.close(); }
  if (change.kind === 'settle' && dequeued) {
    notifyQueueChanged(changed ? {
      kind: 'replayed', commandKind: change.row.kind, queueId: change.row.id, result: change.result,
    } satisfies OutboxReplayEvent : null);
  } else if (changed || enqueue) notifyQueueChanged();
  return changed;
}

export async function beginBookmarkSave(request: CommuteBookmarkRequest) {
  const attempt = { segmentId: request.commute.segmentId, queueId: bookmarkQueueId(request), token: requestId(), startedAt: Date.now() };
  // 本机库不可用仍允许在线保存笔记。登记失败的标识在回包时无法匹配，不能重建标记。
  await changeBookmarks(request.commute.timeZone, request.deletionWatermark, { kind: 'begin', attempt }).catch(() => {});
  return attempt.token;
}

export function cancelBookmarkSave(request: CommuteBookmarkRequest, token: string) {
  return changeBookmarks(request.commute.timeZone, request.deletionWatermark, { kind: 'cancel', token });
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
