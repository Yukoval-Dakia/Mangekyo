import { useCallback, useEffect, useRef, useState } from 'react';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import { deleteGuardedValue, readGuardedValue, subscribeQueueChanged } from './offline/client-store';
import { isUlid } from './shared/safe-values';
import {
  discardQueued, readOutboxSummary, synchronizeQueue, type OutboxSummary, type SyncResult,
} from './offline-queue';
import {
  countCommandKinds, lastPaperReceiptKey, type OutboxCategoryCounts, type OutboxReplayEvent, type PaperCaptureReceipt, type PendingCommand,
} from './offline/offline-outbox';
import { handleSpaNavigation } from './today-v2/shared';
import { materialPath } from './workspace';

const EMPTY_SUMMARY: OutboxSummary = {
  total: 0, questions: 0, notes: 0, bookmarks: 0, other: 0, paperIds: [], packKeys: [],
};
const EMPTY_COUNTS: OutboxCategoryCounts = { total: 0, graded: 0, bookmarks: 0, captures: 0, other: 0 };

function combineCounts(
  a?: OutboxCategoryCounts,
  b?: OutboxCategoryCounts,
): OutboxCategoryCounts | undefined {
  if (!a?.total) return b?.total ? b : undefined;
  if (!b?.total) return a;
  return {
    total: a.total + b.total,
    graded: a.graded + b.graded,
    bookmarks: a.bookmarks + b.bookmarks,
    captures: a.captures + b.captures,
    other: a.other + b.other,
  };
}

function formatCategoryList(counts: OutboxCategoryCounts): string {
  const parts: string[] = [];
  if (counts.graded > 0) parts.push(`${counts.graded} 题作答`);
  if (counts.bookmarks > 0) parts.push(`${counts.bookmarks} 条书签`);
  if (counts.captures > 0) parts.push(`${counts.captures} 项交入`);
  if (counts.other > 0) parts.push(`${counts.other} 项记录`);
  return parts.join(' · ');
}

function inferPrunedCounts(
  prev: OutboxSummary, next: OutboxSummary, prunedTotal: number,
): OutboxCategoryCounts {
  const bookmarks = Math.max(0, (prev.bookmarks ?? 0) - (next.bookmarks ?? 0));
  const graded = Math.max(0, prev.questions - next.questions);
  const noteDrop = Math.max(0, prev.notes - next.notes);
  const prevOther = prev.other ?? Math.max(0, prev.total - prev.questions - prev.notes - (prev.bookmarks ?? 0));
  const nextOther = next.other ?? Math.max(0, next.total - next.questions - next.notes - (next.bookmarks ?? 0));
  const other = Math.max(0, prevOther - nextOther);
  const captures = Math.min(noteDrop, Math.max(0, prunedTotal - bookmarks - graded - other));
  const sum = bookmarks + graded + captures + other;
  if (sum === 0 || sum > prunedTotal) return { ...EMPTY_COUNTS, total: prunedTotal };
  return { total: prunedTotal, graded, bookmarks, captures, other: other + Math.max(0, prunedTotal - sum) };
}

function hasSyncOutcome(result: SyncResult): boolean {
  return Boolean(
    result.sent > 0 || result.removed > 0 || (result.expired?.total ?? 0) > 0 ||
    (result.failed ?? 0) > 0 || result.blocked !== undefined || result.reason,
  );
}

function discardedEvent(detail: unknown): { id: string; kind: PendingCommand['kind'] } | null {
  if (!detail || typeof detail !== 'object') return null;
  const event = detail as Partial<OutboxReplayEvent>;
  if (event.kind === 'discarded' && typeof event.commandKind === 'string' && typeof event.requestId === 'string') {
    return { id: event.requestId, kind: event.commandKind };
  }
  if (
    event.kind === 'replayed' &&
    event.commandKind === 'commute-bookmark' &&
    event.result === 'discarded' &&
    typeof event.queueId === 'string'
  ) {
    return { id: event.queueId, kind: 'commute-bookmark' };
  }
  if (
    event.kind === 'reported' &&
    event.commandKind === 'memorize-encounter' &&
    event.status === 'discarded' &&
    typeof event.requestId === 'string'
  ) {
    return { id: event.requestId, kind: 'memorize-encounter' };
  }
  return null;
}

function expiredBookmarkId(detail: unknown): string | null {
  if (!detail || typeof detail !== 'object') return null;
  const event = detail as Partial<OutboxReplayEvent>;
  if (
    event.kind === 'replayed' &&
    event.commandKind === 'commute-bookmark' &&
    event.result === 'expired' &&
    event.dequeued === true &&
    typeof event.queueId === 'string'
  ) {
    return event.queueId;
  }
  return null;
}

function prunedOutboxEvent(
  detail: unknown,
): { total: number; counts?: OutboxCategoryCounts } | null {
  if (!detail || typeof detail !== 'object' || !('prunedOutbox' in detail)) return null;
  const raw = detail as { prunedOutbox?: unknown; prunedKinds?: unknown };
  if (typeof raw.prunedOutbox !== 'number' || raw.prunedOutbox <= 0) return null;
  if (
    Array.isArray(raw.prunedKinds) &&
    raw.prunedKinds.length === raw.prunedOutbox &&
    raw.prunedKinds.every((kind): kind is string => typeof kind === 'string')
  ) {
    return {
      total: raw.prunedOutbox,
      counts: countCommandKinds(raw.prunedKinds as PendingCommand['kind'][]),
    };
  }
  return { total: raw.prunedOutbox };
}

export function formatOfflineOutboxCopy(summary: OutboxSummary): string {
  if (summary.total <= 0) return '';
  const bookmarks = summary.bookmarks ?? 0;
  const { questions, notes } = summary;
  const other = summary.other ?? Math.max(0, summary.total - questions - notes - bookmarks);
  if (bookmarks > 0 && questions === 0 && notes === 0 && other === 0) {
    return `已保存在本机 · 联网后同步到整理夹（${bookmarks} 条书签）`;
  }
  if (questions > 0 && bookmarks === 0 && notes === 0 && other === 0) {
    return `已保存在本机 · 联网后自动判分（${questions} 题作答）`;
  }
  const parts: string[] = [];
  if (questions > 0) parts.push(`${questions} 题作答`);
  if (bookmarks > 0) parts.push(`${bookmarks} 条书签`);
  if (notes > 0) parts.push(`${notes} 项交入`);
  if (other > 0) parts.push(parts.length > 0 ? `另 ${other} 项` : `${other} 项`);
  if (questions > 0) return `已保存在本机 · 联网后自动同步（${parts.join(' · ')}，其中作答将自动判分）`;
  return `已保存在本机 · 联网后自动同步（${parts.length > 0 ? parts.join(' · ') : `${summary.total} 项`}）`;
}

function formatSentNotice(sync: SyncResult | undefined, hasPaperReceipts: boolean): string {
  if (!sync || sync.sent <= 0) return '';
  const byKind = sync.sentByKind;
  if (!byKind) {
    const sent = sync.sent - (sync.paperCaptures ?? 0);
    return sent > 0 ? `已同步 ${sent} 项。` : '';
  }
  const captures = hasPaperReceipts ? Math.max(0, byKind.captures - (sync.paperCaptures ?? 0)) : byKind.captures;
  const { graded, bookmarks, other } = byKind;
  if (bookmarks > 0 && graded === 0 && captures === 0 && other === 0) {
    return `已同步 ${bookmarks} 条书签，已保存到整理夹。`;
  }
  if (graded > 0 && bookmarks === 0 && captures === 0 && other === 0) {
    return `已同步 ${graded} 题作答，判分结果已原地更新。`;
  }
  if (captures > 0 && graded === 0 && bookmarks === 0 && other === 0) {
    return `已同步 ${captures} 项交入，已保存。`;
  }
  if (other > 0 && graded === 0 && bookmarks === 0 && captures === 0) {
    return `已同步 ${other} 项记录。`;
  }
  const parts: string[] = [];
  if (graded > 0) parts.push(`${graded} 题作答（判分结果已原地更新）`);
  if (bookmarks > 0) parts.push(`${bookmarks} 条书签（已保存到整理夹）`);
  if (captures > 0) parts.push(`${captures} 项交入（已保存）`);
  if (other > 0) parts.push(`${other} 项记录`);
  return parts.length > 0 ? `已同步：${parts.join('、')}。` : '';
}

function formatExpiredNotice(counts: OutboxCategoryCounts | undefined): string {
  if (!counts || counts.total <= 0) return '';
  if (counts.bookmarks > 0 && counts.bookmarks === counts.total) {
    return `有 ${counts.bookmarks} 条书签对应的旧串讲依据已失效，已移除待同步项。请重新获取串讲后再收藏。`;
  }
  if (counts.bookmarks > 0) {
    const rest = counts.total - counts.bookmarks;
    return `有 ${counts.bookmarks} 条书签对应的旧串讲依据已失效，另有 ${rest} 项依据已失效，已移除。请重新获取后再操作。`;
  }
  return `有 ${counts.total} 项提交对应的依据已失效，已移除。请重新获取后再操作。`;
}

function formatWatermarkNotice(counts: OutboxCategoryCounts | undefined): string {
  if (!counts || counts.total <= 0) return '';
  if (counts.bookmarks > 0 && counts.bookmarks === counts.total) {
    return `删除状态已变化，已清除 ${counts.bookmarks} 条旧书签，不会自动补写。如仍需要，请重新获取串讲后主动收藏。`;
  }
  const breakdown = formatCategoryList(counts);
  if (counts.bookmarks > 0) {
    return `删除状态已变化，已清除 ${counts.total} 项旧提交（${breakdown}），不会自动补写。` +
      `其中 ${counts.bookmarks} 条书签需重新获取串讲后主动收藏，其余请按需重新提交。`;
  }
  if (breakdown) {
    return `删除状态已变化，已清除 ${counts.total} 项旧提交（${breakdown}），不会自动补写。如果还需要，请重新交入或提交。`;
  }
  return `删除状态已变化，已清除 ${counts.total} 项旧提交，不会自动补写。如含书签或已交入内容，请重新获取后主动收藏或重新交入。`;
}

function formatFailedNotice(sync: SyncResult | undefined): string {
  const total = sync?.failed ?? 0;
  if (!sync || total <= 0) return '';
  const counts = sync.failedItems?.length
    ? countCommandKinds(sync.failedItems.map(item => item.kind))
    : { ...EMPTY_COUNTS, total };
  if (counts.bookmarks > 0 && counts.bookmarks === counts.total) {
    return `有 ${counts.bookmarks} 条书签同步失败，未能保存到整理夹，请重新打开串讲后再试。`;
  }
  if (counts.bookmarks > 0) {
    const rest = counts.total - counts.bookmarks;
    return `有 ${counts.bookmarks} 条书签同步失败（请重新打开串讲后再试），另有 ${rest} 项未能保存，请核对后重试。`;
  }
  return `有 ${counts.total} 项同步失败，未能保存，请核对后重新提交。`;
}

function formatDiscardedNotice(counts: OutboxCategoryCounts | undefined): string {
  if (!counts || counts.total <= 0) return '';
  if (counts.bookmarks > 0 && counts.bookmarks === counts.total) {
    return `已取消同步 ${counts.bookmarks} 条书签。`;
  }
  return `已取消同步 ${formatCategoryList(counts) || `${counts.total} 项待同步提交`}。`;
}

function formatBlockedSuffix(sync: SyncResult | undefined): string {
  if (!sync) return '';
  if (sync.failureKind === 'retryable') {
    return sync.blockedKind === 'commute-bookmark'
      ? '书签同步暂时失败，已保留在本机，可稍后重试'
      : '同步暂时失败，已保留在本机，可稍后重试';
  }
  if (sync.failureKind === 'auth') return sync.reason || '需要确认访问权限后继续同步';
  if (sync.failureKind === 'legacy') return sync.reason || '旧设备未记录删除进度，可以核对或丢弃这次提交';
  if (sync.failureKind === 'watermark_unconfirmed') {
    return sync.reason || '暂时无法确认删除状态，待同步项已保留，请稍后重试';
  }
  if (sync.failureKind === 'receipt_unconfirmed') return sync.reason || '提交结果待核对，待同步项已保留';
  return sync.reason ?? '';
}

export function OfflineStatus({ onOpenMaterial }: { onOpenMaterial: (href: string) => void }) {
  const [online, setOnline] = useState(navigator.onLine);
  const [summary, setSummary] = useState<OutboxSummary>(EMPTY_SUMMARY);
  const [prunedWatermark, setPrunedWatermark] = useState<OutboxCategoryCounts>();
  const [discarded, setDiscarded] = useState<OutboxCategoryCounts>();
  const [crossTabExpired, setCrossTabExpired] = useState<OutboxCategoryCounts>();
  const [sync, setSync] = useState<SyncResult>();
  const [syncing, setSyncing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<number>();
  const [paperReceipts, setPaperReceipts] = useState<readonly PaperCaptureReceipt[]>([]);
  const running = useRef(false);
  const restoredPaper = useRef(false);
  const summaryRef = useRef<OutboxSummary>(EMPTY_SUMMARY);
  const seenDiscarded = useRef(new Set<string>());
  const seenExpired = useRef(new Set<string>());
  const count = summary.total;

  const clearTransient = useCallback(() => {
    setSync(undefined);
    setPrunedWatermark(undefined);
    setDiscarded(undefined);
    setCrossTabExpired(undefined);
    seenDiscarded.current.clear();
    seenExpired.current.clear();
  }, []);

  const reconcile = useCallback(async (allowLegacyPosition?: number, preserveLocal = false) => {
    if (!navigator.onLine || running.current) return;
    running.current = true;
    setSyncing(true);
    setConfirmDiscard(undefined);
    try {
      const next = await synchronizeQueue(allowLegacyPosition);
      // 同步先向服务端核对删除水位，离线或核对失败时不恢复旧入口。
      if (!restoredPaper.current) {
        const last = await readGuardedValue<PaperCaptureReceipt>(lastPaperReceiptKey).catch(() => null);
        if (!restoredPaper.current && last && isUlid(last.id) && Number.isSafeInteger(last.pageCount) &&
          last.pageCount > 0 && last.deletionWatermark === observedDeletionWatermark()) {
          setPaperReceipts(current => current.length ? current : [last]);
        }
        restoredPaper.current = true;
      }
      if (hasSyncOutcome(next)) {
        if (!preserveLocal) {
          setDiscarded(undefined);
          seenDiscarded.current.clear();
        }
        setPrunedWatermark(undefined);
        setCrossTabExpired(undefined);
        seenExpired.current.clear();
        setSync(next);
      } else {
        setSync(prev => (prev?.blocked !== undefined || Boolean(prev?.reason) ? undefined : prev));
      }
    } catch {
      setSync({
        sent: 0, removed: 0, failureKind: 'retryable',
        reason: '暂时无法确认同步结果，待同步内容已保留，请稍后重试。',
      });
    } finally {
      running.current = false;
      setSyncing(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    let refreshChain = Promise.resolve();
    const refresh = (prunedTotal = 0) => {
      setOnline(navigator.onLine);
      refreshChain = refreshChain.then(async () => {
        if (!active) return;
        const prev = summaryRef.current;
        const next = await readOutboxSummary().catch(() => null);
        if (!active) return;
        if (next) {
          summaryRef.current = next;
          setSummary(next);
        }
        if (prunedTotal > 0) {
          const delta = next
            ? inferPrunedCounts(prev, next, prunedTotal)
            : { ...EMPTY_COUNTS, total: prunedTotal };
          setPrunedWatermark(cur => combineCounts(cur, delta));
        }
      });
    };
    const reconnect = () => { refresh(); void reconcile(); };
    const onVisibility = () => { if (document.visibilityState === 'visible') reconnect(); };
    const onQueueChange = (detail: unknown) => {
      const receipt = detail && typeof detail === 'object' && 'pageCount' in detail
        ? (detail as PaperCaptureReceipt) : null;
      if (receipt?.deletionWatermark === observedDeletionWatermark()) {
        setPaperReceipts((cur) => [...cur.filter((item) => item.id !== receipt.id), receipt]);
      }
      const discardedItem = discardedEvent(detail);
      if (discardedItem && !seenDiscarded.current.has(discardedItem.id)) {
        seenDiscarded.current.add(discardedItem.id);
        setDiscarded(cur => combineCounts(cur, countCommandKinds([discardedItem.kind])));
      }
      const expiredId = !running.current ? expiredBookmarkId(detail) : null;
      if (expiredId && !seenExpired.current.has(expiredId)) {
        seenExpired.current.add(expiredId);
        setCrossTabExpired(cur => combineCounts(cur, {
          ...EMPTY_COUNTS, total: 1, bookmarks: 1,
        }));
      }
      const pruned = !running.current ? prunedOutboxEvent(detail) : null;
      if (pruned?.counts) {
        setPrunedWatermark(cur => combineCounts(cur, pruned.counts));
      }
      refresh(pruned && !pruned.counts ? pruned.total : 0);
    };
    const unsubscribe = subscribeDeletionWatermark(() => {
      const current = observedDeletionWatermark();
      setPaperReceipts((receipts) => receipts.filter((item) => item.deletionWatermark === current));
    });
    const unsubscribeQueue = subscribeQueueChanged(onQueueChange);
    reconnect();

    const winEvents: readonly [string, EventListener][] = [
      ['online', reconnect], ['pageshow', reconnect], ['focus', reconnect], ['offline', () => refresh()],
    ];
    for (const [ev, fn] of winEvents) window.addEventListener(ev, fn);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      unsubscribeQueue();
      unsubscribe();
      for (const [ev, fn] of winEvents) window.removeEventListener(ev, fn);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [reconcile]);

  const watermarkCounts = combineCounts(
    sync?.watermarkRemoved ?? (sync?.removed ? { ...EMPTY_COUNTS, total: sync.removed } : undefined),
    prunedWatermark,
  );
  const expiredCounts = combineCounts(sync?.expired, crossTabExpired);
  const notices = [
    formatSentNotice(sync, paperReceipts.length > 0),
    formatExpiredNotice(expiredCounts),
    formatWatermarkNotice(watermarkCounts),
    formatFailedNotice(sync),
    formatDiscardedNotice(discarded),
  ].filter(Boolean);
  const blockedSuffix = formatBlockedSuffix(sync);
  const hasNotice = notices.length > 0;
  const transientReceipt = online && !count && hasNotice;

  useEffect(() => {
    if (!transientReceipt) return;
    const timer = window.setTimeout(clearTransient, 5000);
    return () => window.clearTimeout(timer);
  }, [transientReceipt, sync, prunedWatermark, discarded, crossTabExpired, clearTransient]);

  if (online && !count && !hasNotice && !paperReceipts.length) return null;

  return (
    <div
      className="offline-status"
      role="status"
      aria-live="polite"
      aria-busy={syncing || undefined}
      data-state={online ? 'online' : 'offline'}
      data-syncing={syncing ? 'true' : undefined}
    >
      <span className="offline-status-dot" aria-hidden="true" />
      <span className="offline-status-copy">
        {!online && !count && '当前离线，可以先做已下载的练习，笔记照片和书签会暂存在本机。'}
        {count > 0 && (
          <>
            {formatOfflineOutboxCopy(summary)}
            {online && (syncing ? ' · 正在同步…' : blockedSuffix ? ` · ${blockedSuffix}` : '')}
          </>
        )}
        {notices.map((text, index) => (
          <span key={index}>{count > 0 || index > 0 ? ' ' : ''}{text}</span>
        ))}
      </span>
      {paperReceipts.map((receipt) => {
        const href = materialPath(receipt.id);
        return (
          <a
            key={receipt.id}
            className="text-button"
            href={href}
            onClick={(e) => handleSpaNavigation(e, href, onOpenMaterial)}
          >
            原件已保存 · {receipt.pageCount} 页 · 查看原件
          </a>
        );
      })}
      {!!paperReceipts.length && (
        <button type="button" className="text-button" onClick={() => {
          restoredPaper.current = true;
          setPaperReceipts([]);
          void deleteGuardedValue(lastPaperReceiptKey).catch(() => {});
        }}>关闭原件提示</button>
      )}
      {!online && <a className="text-button" href="/textbooks">离线自习：打开活教材</a>}
      {count > 0 && online && (
        <button type="button" className="text-button" disabled={syncing} onClick={() => void reconcile()}>
          {syncing ? '同步中…' : '重新同步'}
        </button>
      )}
      {count > 0 && online && sync?.legacy && (
        <button
          type="button"
          className="text-button"
          disabled={syncing}
          onClick={() => void reconcile(sync.blocked)}
        >
          核对旧设备的提交
        </button>
      )}
      {count > 0 && online && sync?.blocked !== undefined && (confirmDiscard === sync.blocked ? (
        <span className="offline-discard-confirm">
          确认丢弃这项未同步提交？
          <button
            type="button"
            className="text-button"
            disabled={syncing}
            onClick={() => {
              setConfirmDiscard(undefined);
              void discardQueued(sync.blocked!).then(() => reconcile(undefined, true));
            }}
          >
            确认丢弃
          </button>
          <button type="button" className="text-button" onClick={() => setConfirmDiscard(undefined)}>取消</button>
        </span>
      ) : (
        <button
          type="button"
          className="text-button"
          disabled={syncing}
          onClick={() => setConfirmDiscard(sync.blocked)}
        >
          丢弃这项提交
        </button>
      ))}
      {transientReceipt && (
        <button type="button" className="text-button" onClick={clearTransient} aria-label="关闭同步提示">
          关闭
        </button>
      )}
    </div>
  );
}
