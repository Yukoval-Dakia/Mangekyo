import { useCallback, useEffect, useRef, useState } from 'react';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import { discardQueued,pendingCount,queueChanged,synchronizeQueue,type SyncResult } from './offline-queue';
import type { PaperCaptureReceipt } from './offline/offline-outbox';
import { handleSpaNavigation } from './today-v2/shared';
import { materialPath } from './workspace';

export function OfflineStatus({ onOpenMaterial }: { onOpenMaterial: (href: string) => void }) {
  const [online,setOnline] = useState(navigator.onLine);
  const [count,setCount] = useState(0);
  const [sync,setSync] = useState<SyncResult>();
  const [paperReceipts, setPaperReceipts] = useState<readonly PaperCaptureReceipt[]>([]);
  const running = useRef(false);
  const reconcile = useCallback(async (allowLegacyPosition?:number) => {
    if (!navigator.onLine || running.current) return;
    running.current = true;
    try { setSync(await synchronizeQueue(allowLegacyPosition)); }
    catch { setSync({sent:0,removed:0,reason:'暂时无法确认同步或回执。'}); }
    finally { running.current = false; }
  },[]);
  useEffect(() => {
    let active = true;
    let revision = 0;
    function refresh() {
      const expected = ++revision;
      setOnline(navigator.onLine);
      void pendingCount().then(n => {if (active && expected === revision) setCount(n);}).catch(() => {});
    }
    function reconnect() { refresh(); void reconcile(); }
    function onVisibility() { if (document.visibilityState === 'visible') reconnect(); }
    function onQueueChange(event: Event) {
      refresh();
      const receipt: PaperCaptureReceipt | null = event instanceof MessageEvent ? event.data
        : event instanceof CustomEvent ? event.detail : null;
      if (receipt?.deletionWatermark === observedDeletionWatermark()) {
        setPaperReceipts(current => [...current.filter(item => item.id !== receipt.id), receipt]);
      }
    }
    const unsubscribe = subscribeDeletionWatermark(() => {
      const current = observedDeletionWatermark();
      setPaperReceipts(receipts => receipts.filter(item => item.deletionWatermark === current));
    });
    const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(queueChanged);
    channel?.addEventListener('message', onQueueChange);
    reconnect();
    window.addEventListener('online',reconnect);
    window.addEventListener('pageshow',reconnect);
    window.addEventListener('focus',reconnect);
    window.addEventListener('offline',refresh);
    window.addEventListener(queueChanged,onQueueChange);
    document.addEventListener('visibilitychange',onVisibility);
    return () => {
      active = false;
      channel?.close();
      unsubscribe();
      window.removeEventListener('online',reconnect);
      window.removeEventListener('pageshow',reconnect);
      window.removeEventListener('offline',refresh);
      window.removeEventListener('focus',reconnect);
      window.removeEventListener(queueChanged,onQueueChange);
      document.removeEventListener('visibilitychange',onVisibility);
    };
  },[reconcile]);
  const sent = (sync?.sent ?? 0) - (sync?.paperCaptures ?? 0);
  const transientReceipt = online && !count && Boolean(sent || sync?.removed);
  useEffect(() => {
    if (!transientReceipt) return;
    const timer = window.setTimeout(() => setSync(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [transientReceipt, sync]);
  if (online && !count && !sent && !sync?.removed && !paperReceipts.length) return null;
  return <div className="offline-status" role="status">
    {!online && '当前离线。'}
    {count > 0 && <>本机待发 {count} 项。{online && sync?.reason}
      {online && <button className="text-button" onClick={() => void reconcile()}>重新同步</button>}
      {online && sync?.legacy && <button className="text-button" onClick={() => void reconcile(sync.blocked)}>按旧设备水位核对</button>}
      {online && sync?.blocked !== undefined && <button className="text-button" onClick={async () => {
        if (window.confirm('丢弃这项尚未同步的本机提交？此操作无法撤回。')) {
          await discardQueued(sync.blocked!); await reconcile();
        }
      }}>丢弃受阻项</button>}
    </>}
    {sent > 0 && <> 已收到 {sent} 项服务端回执。</>}
    {paperReceipts.map(receipt => {
      const href = materialPath(receipt.id);
      return <div key={receipt.id}>
        <a className="text-button" href={href} onClick={event => handleSpaNavigation(event, href, onOpenMaterial)}>
          试卷已保存 · {receipt.pageCount} 页 · 查看原件
        </a>
      </div>;
    })}
    {!!sync?.removed && <> 删除状态已变化，已清除 {sync.removed} 项旧提交。需要时请重新明确交入。</>}
    {!online && !count && '可读内置讲义或交入材料。'}
    {transientReceipt && <button type="button" className="text-button" onClick={() => setSync(undefined)} aria-label="关闭同步提示">关闭</button>}
  </div>;
}
