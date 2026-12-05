import { useCallback, useEffect, useRef, useState } from 'react';
import { discardQueued,pendingCount,queueChanged,synchronizeQueue,type SyncResult } from './offline-queue';

export function OfflineStatus() {
  const [online,setOnline] = useState(navigator.onLine);
  const [count,setCount] = useState(0);
  const [sync, setSync] = useState<SyncResult>();
  const [syncing, setSyncing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<number>();
  const running = useRef(false);
  const reconcile = useCallback(async (allowLegacyPosition?: number) => {
    if (!navigator.onLine || running.current) return;
    running.current = true;
    setSyncing(true);
    setConfirmDiscard(undefined);
    try { setSync(await synchronizeQueue(allowLegacyPosition)); }
    catch { setSync({ sent: 0, removed: 0, reason: '暂时无法确认同步或回执。' }); }
    finally { running.current = false; setSyncing(false); }
  }, []);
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
    const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(queueChanged);
    channel?.addEventListener('message', refresh);
    reconnect();
    window.addEventListener('online',reconnect);
    window.addEventListener('pageshow',reconnect);
    window.addEventListener('focus',reconnect);
    window.addEventListener('offline',refresh);
    window.addEventListener(queueChanged,refresh);
    document.addEventListener('visibilitychange',onVisibility);
    return () => {
      active = false;
      channel?.close();
      window.removeEventListener('online',reconnect);
      window.removeEventListener('pageshow',reconnect);
      window.removeEventListener('offline',refresh);
      window.removeEventListener('focus',reconnect);
      window.removeEventListener(queueChanged,refresh);
      document.removeEventListener('visibilitychange',onVisibility);
    };
  },[reconcile]);
  const transientReceipt = online && !count && Boolean(sync?.sent || sync?.removed);
  useEffect(() => {
    if (!transientReceipt) return;
    const timer = window.setTimeout(() => setSync(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [transientReceipt, sync]);
  if (online && !count && !sync?.sent && !sync?.removed) return null;
  return <div className="offline-status" role="status" aria-live="polite" aria-busy={syncing || undefined} data-state={online ? 'online' : 'offline'} data-syncing={syncing ? 'true' : undefined}>
    <span className="offline-status-dot" aria-hidden="true" />
    <span className="offline-status-copy">
      {!online && '当前离线。'}
      {count > 0 && <>本机待发 {count} 项。{online && (syncing ? '正在同步…' : sync?.reason)}</>}
      {!!sync?.sent && <> 已收到 {sync.sent} 项服务端回执。</>}
      {!!sync?.removed && <> 删除状态已变化，已清除 {sync.removed} 项旧提交。需要时请重新明确交入。</>}
      {!online && !count && '可读内置讲义或交入材料。'}
    </span>
    {!online && <a className="text-button" href="/textbooks">离线自习：打开活教材</a>}
    {count > 0 && online && <button type="button" className="text-button" disabled={syncing} onClick={() => void reconcile()}>{syncing ? '同步中…' : '重新同步'}</button>}
    {count > 0 && online && sync?.legacy && <button type="button" className="text-button" disabled={syncing} onClick={() => void reconcile(sync.blocked)}>按旧设备水位核对</button>}
    {count > 0 && online && sync?.blocked !== undefined && (confirmDiscard === sync.blocked ? (
      <span className="offline-discard-confirm">确认丢弃这项未同步提交？
        <button type="button" className="text-button" disabled={syncing} onClick={() => { setConfirmDiscard(undefined); void discardQueued(sync.blocked!).then(() => reconcile()); }}>确认丢弃</button>
        <button type="button" className="text-button" onClick={() => setConfirmDiscard(undefined)}>取消</button>
      </span>
    ) : (
      <button type="button" className="text-button" disabled={syncing} onClick={() => setConfirmDiscard(sync.blocked)}>丢弃受阻项</button>
    ))}
    {transientReceipt && <button type="button" className="text-button" onClick={() => setSync(undefined)} aria-label="关闭同步提示">关闭</button>}
  </div>;
}
