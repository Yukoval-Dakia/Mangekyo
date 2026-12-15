import { useCallback, useEffect, useRef, useState } from 'react';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import { subscribeQueueChanged } from './offline/client-store';
import {
  discardQueued, readOutboxSummary, synchronizeQueue, type OutboxSummary, type SyncResult,
} from './offline-queue';
import type { PaperCaptureReceipt } from './offline/offline-outbox';

const EMPTY_SUMMARY: OutboxSummary = { total: 0, questions: 0, notes: 0, paperIds: [], packKeys: [] };

export function formatOfflineOutboxCopy(summary: OutboxSummary): string {
  const parts: string[] = [];
  if (summary.questions > 0) parts.push(`${summary.questions} 题`);
  if (summary.notes > 0) parts.push(`${summary.notes} 页笔记`);
  const other = summary.total - summary.questions - summary.notes;
  if (parts.length > 0) {
    const suffix = other > 0 ? ` · 另 ${other} 项` : '';
    return `已保存在本机 · 联网后自动判分（${parts.join(' · ')}${suffix}）`;
  }
  return summary.total > 0 ? `已保存在本机 · 联网后自动同步（${summary.total} 项）` : '';
}
import { handleSpaNavigation } from './today-v2/shared';
import { materialPath } from './workspace';

export function OfflineStatus({ onOpenMaterial }: { onOpenMaterial: (href: string) => void }) {
  const [online, setOnline] = useState(navigator.onLine);
  const [summary, setSummary] = useState<OutboxSummary>(EMPTY_SUMMARY);
  const [prunedOutbox, setPrunedOutbox] = useState(0);
  const [sync, setSync] = useState<SyncResult>();
  const [syncing, setSyncing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<number>();
  const [paperReceipts, setPaperReceipts] = useState<readonly PaperCaptureReceipt[]>([]);
  const running = useRef(false);
  const count = summary.total;

  const reconcile = useCallback(async (allowLegacyPosition?: number) => {
    if (!navigator.onLine || running.current) return;
    running.current = true;
    setSyncing(true);
    setConfirmDiscard(undefined);
    try {
      setSync(await synchronizeQueue(allowLegacyPosition));
    } catch {
      setSync({ sent: 0, removed: 0, reason: '暂时无法确认同步结果。' });
    } finally {
      running.current = false;
      setSyncing(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    let revision = 0;
    const refresh = () => {
      const expected = ++revision;
      setOnline(navigator.onLine);
      void readOutboxSummary().then((next) => { if (active && expected === revision) setSummary(next); }).catch(() => {});
    };
    const reconnect = () => { refresh(); void reconcile(); };
    const onVisibility = () => { if (document.visibilityState === 'visible') reconnect(); };
    const onQueueChange = (detail: unknown) => {
      refresh();
      const receipt = detail && typeof detail === 'object' && 'pageCount' in detail ? (detail as PaperCaptureReceipt) : null;
      if (receipt?.deletionWatermark === observedDeletionWatermark()) {
        setPaperReceipts((cur) => [...cur.filter((item) => item.id !== receipt.id), receipt]);
      }
      const pruned = detail && typeof detail === 'object' && 'prunedOutbox' in detail
        ? (detail as { prunedOutbox?: unknown }).prunedOutbox : undefined;
      if (typeof pruned === 'number' && pruned > 0) setPrunedOutbox(pruned);
    };
    const unsubscribe = subscribeDeletionWatermark(() => {
      const current = observedDeletionWatermark();
      setPaperReceipts((receipts) => receipts.filter((item) => item.deletionWatermark === current));
    });
    const unsubscribeQueue = subscribeQueueChanged(onQueueChange);
    reconnect();

    const winEvents: readonly [string, EventListener][] = [
      ['online', reconnect], ['pageshow', reconnect], ['focus', reconnect], ['offline', refresh],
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

  const sent = (sync?.sent ?? 0) - (sync?.paperCaptures ?? 0);
  const removed = Math.max(sync?.removed ?? 0, prunedOutbox);
  const transientReceipt = online && !count && Boolean(sent || removed);
  useEffect(() => {
    if (!transientReceipt) return;
    const timer = window.setTimeout(() => setSync(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [transientReceipt, sync]);
  useEffect(() => {
    if (!prunedOutbox) return;
    const timer = window.setTimeout(() => setPrunedOutbox(0), 5000);
    return () => window.clearTimeout(timer);
  }, [prunedOutbox]);

  if (online && !count && !sent && !removed && !paperReceipts.length) return null;

  return (
    <div className="offline-status" role="status" aria-live="polite" aria-busy={syncing || undefined} data-state={online ? 'online' : 'offline'} data-syncing={syncing ? 'true' : undefined}>
      <span className="offline-status-dot" aria-hidden="true" />
      <span className="offline-status-copy">
        {!online && !count && '当前离线，可以先做已下载的练习，笔记照片会暂存在本机。'}
        {count > 0 && (
          <>
            {formatOfflineOutboxCopy(summary)}
            {online && (syncing ? ' · 正在同步…' : sync?.reason ? ` · ${sync.reason}` : '')}
          </>
        )}
        {sent > 0 && !count && <> 已同步 {sent} 项，判分结果已原地更新。</>}
        {removed > 0 && <> 删除状态已变化，已清除 {removed} 项旧提交。如果还需要，请重新交入。</>}
      </span>
      {paperReceipts.map((receipt) => {
        const href = materialPath(receipt.id);
        return (
          <a key={receipt.id} className="text-button" href={href} onClick={(e) => handleSpaNavigation(e, href, onOpenMaterial)}>
            原件已保存 · {receipt.pageCount} 页 · 查看原件
          </a>
        );
      })}
      {!online && <a className="text-button" href="/textbooks">离线自习：打开活教材</a>}
      {count > 0 && online && <button type="button" className="text-button" disabled={syncing} onClick={() => void reconcile()}>{syncing ? '同步中…' : '重新同步'}</button>}
      {count > 0 && online && sync?.legacy && (
        <button type="button" className="text-button" disabled={syncing} onClick={() => void reconcile(sync.blocked)}>
          核对旧设备的提交
        </button>
      )}
      {count > 0 && online && sync?.blocked !== undefined && (confirmDiscard === sync.blocked ? (
        <span className="offline-discard-confirm">
          确认丢弃这项未同步提交？
          <button type="button" className="text-button" disabled={syncing} onClick={() => { setConfirmDiscard(undefined); void discardQueued(sync.blocked!).then(() => reconcile()); }}>确认丢弃</button>
          <button type="button" className="text-button" onClick={() => setConfirmDiscard(undefined)}>取消</button>
        </span>
      ) : (
        <button type="button" className="text-button" disabled={syncing} onClick={() => setConfirmDiscard(sync.blocked)}>丢弃这项提交</button>
      ))}
      {transientReceipt && <button type="button" className="text-button" onClick={() => setSync(undefined)} aria-label="关闭同步提示">关闭</button>}
    </div>
  );
}
