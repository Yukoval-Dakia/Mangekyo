import { useEffect,useEffectEvent,useRef,useState } from 'react';
import { api,ApiError,requestId } from './api';
import { bindDeletionWatermark, synchronizeDeletion, validWatermark } from './deletion-watermark';
import { pruneStaleClientStore } from './offline/client-store';

type Receipt = {id:string; generation:string; blocked:true; original:'removed'|'pending';
  copies:'unverified'; backups:'unverified'; devices:'unverified';
  stage?:'blocked'|'online_purged'|'offline_backup_notice';
  stages?:{accessBlocked:true; onlinePurged:boolean; offlineBackupsUnverified:true}};
type Intent = {requestId:string; expectedRev:number; receipt?:Receipt};
export type ErasureRequestRecord = {
  requestId: string;
  rootId: string;
  expectedRev: number;
  generation: string;
  objectRemoved: boolean;
  status: 'completed' | 'removing_object';
};
const keyPrefix = 'mangekyo:erase-original:';
const key = (id:string) => keyPrefix+id;
export function pendingErasures() {
  try {
    return Object.keys(localStorage).filter(k => k.startsWith(keyPrefix)).map(k => k.slice(keyPrefix.length))
      .filter(id => {const intent = readErasure(id);return intent && intent.receipt?.original !== 'removed';});
  } catch {return [];}
}

export async function fetchErasureRequests(signal?: AbortSignal): Promise<ErasureRequestRecord[]> {
  const result = await api<{ items?: ErasureRequestRecord[] }>('/erasure/requests', signal ? { signal, cache: 'no-store' } : { cache: 'no-store' });
  return Array.isArray(result.items) ? result.items : [];
}

export function ErasureRequestsList({ onNavigate }: { onNavigate?: ((href: string) => void) | undefined }) {
  const [serverItems, setServerItems] = useState<ErasureRequestRecord[] | null>(null);
  const [error, setError] = useState('');
  const localIds = pendingErasures();

  useEffect(() => {
    const controller = new AbortController();
    void fetchErasureRequests(controller.signal)
      .then(items => {
        if (!controller.signal.aborted) setServerItems(items);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('暂时无法从服务端读取原件删除记录，仅显示本机待核对请求。');
      });
    return () => controller.abort();
  }, []);

  const serverIds = new Set((serverItems ?? []).map(item => item.rootId));
  const mergedLocalOnly = localIds.filter(id => !serverIds.has(id));
  const hasAny = (serverItems?.length ?? 0) > 0 || mergedLocalOnly.length > 0;

  return (
    <div className="me-v2-stack">
      {error && <p className="me-v2-foot" role="status">{error}</p>}
      {serverItems === null && !error ? (
        <p className="me-v2-empty-inline" role="status">正在读取原件删除进度…</p>
      ) : hasAny ? (
        <ul className="me-v2-erasure-list">
          {(serverItems ?? []).map(item => {
            const href = '/materials/' + encodeURIComponent(item.rootId);
            return (
              <li key={item.requestId}>
                <a
                  className="text-button"
                  href={href}
                  onClick={onNavigate ? (e => { e.preventDefault(); onNavigate(href); }) : undefined}
                >
                  {item.status === 'completed' ? '已完成清除' : '正在清理本机原件'} · {item.rootId.slice(-6)}（世代 #{item.generation}）
                </a>
              </li>
            );
          })}
          {mergedLocalOnly.map(id => {
            const href = '/materials/' + encodeURIComponent(id);
            return (
              <li key={id}>
                <a
                  className="text-button"
                  href={href}
                  onClick={onNavigate ? (e => { e.preventDefault(); onNavigate(href); }) : undefined}
                >
                  查看待核对的原件删除请求 · {id.slice(-6)}
                </a>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="me-v2-empty-inline">暂无原件删除请求。</p>
      )}
      <p className="me-v2-foot">
        请在材料详情中发起原件的永久删除；列表会实时同步服务端清理状态。
      </p>
    </div>
  );
}

function validReceipt(data:Receipt|undefined,id:string):data is Receipt {
  return data?.blocked === true && data.id === id && /^(0|[1-9]\d*)$/.test(data.generation) &&
    typeof data.generation === 'string' && data.copies === 'unverified' && data.backups === 'unverified' &&
    data.devices === 'unverified' && (data.original === 'removed' || data.original === 'pending');
}

export function readErasure(id:string):Intent|null {
  try {
    const intent = JSON.parse(localStorage.getItem(key(id)) ?? 'null');
    return intent && typeof intent.requestId === 'string' && Number.isSafeInteger(intent.expectedRev) &&
      intent.expectedRev > 0 && (!intent.receipt || validReceipt(intent.receipt,id)) ? intent : null;
  } catch {return null;}
}

export function EraseOriginal({id,revision,onConfirmed}:{id:string;revision:number;onConfirmed:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error,setError] = useState('');
  function confirm() {
    try {
      // Write once before sending. A reload or a lost response reuses the same identity.
      if (!readErasure(id)) localStorage.setItem(key(id),JSON.stringify({requestId:requestId(),expectedRev:revision}));
      onConfirmed();
    } catch {setError('无法保存删除请求标识，操作尚未开始。');}
  }
  return <>
    <button type="button" className="text-button danger erasure-trigger" onClick={() => dialog.current?.showModal()}>永久删除原件</button>
    <dialog ref={dialog} className="settings-dialog" aria-label="确认永久删除原件">
      <h2>永久删除这份原件？</h2>
      <p>将删除此材料、交入记录、关联命令和已归属的本机原件。此操作无法撤回。</p>
      <p>其他产物、第三方副本、离线设备与备份的清除状态均未核实。</p>
      {error && <p role="alert">{error}</p>}
      <button type="button" className="tonal-button" autoFocus onClick={() => dialog.current?.close()}>取消</button>
      <button type="button" className="text-button danger" onClick={confirm}>确认永久删除</button>
    </dialog>
  </>;
}

export function ErasureProgress({id,initial,start,onReset}:{id:string;initial:Intent;start:boolean;onReset:()=>void}) {
  const [intent,setIntent] = useState(initial);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [rejected,setRejected] = useState(false);
  const started = useRef(false);
  async function send() {
    if (busy || intent.receipt?.original === 'removed') return;
    setBusy(true);setError('');
    try {
      const result = await api<Receipt>('/materials/'+encodeURIComponent(id)+'/erasure',{method:'POST',
        body:{requestId:intent.requestId,expectedRev:intent.expectedRev,confirmation:'permanently-delete-original'}});
      if (!validReceipt(result,id)) throw new Error('删除回执格式不完整。');
      const saved = {...intent,receipt:result};
      localStorage.setItem(key(id),JSON.stringify(saved));
      setIntent(saved);
      if (validWatermark(result.generation)) {
        void pruneStaleClientStore(result.generation, bindDeletionWatermark).catch(() => {});
      }
      void synchronizeDeletion().catch(() => {});
    } catch (failure) {
      setRejected(failure instanceof ApiError && (failure.status === 409 || failure.status === 403));
      setError(failure instanceof ApiError ? failure.message : '删除结果尚未确认，请沿用原请求核对。');
    } finally {setBusy(false);}
  }
  const sendConfirmed = useEffectEvent(send);
  useEffect(() => {
    if (start && !started.current) {started.current=true;void sendConfirmed();}
  },[start]);
  const receipt = intent.receipt;
  const onlinePurged = receipt?.stages?.onlinePurged ?? receipt?.original === 'removed';
  return <section className="goal-panel">
    <h1>原件删除进度</h1>
    <ol aria-label="永久删除三个阶段" aria-live="polite">
      <li aria-current={receipt && !onlinePurged ? 'step' : undefined}>
        {receipt ? '在线访问已立即停止并锁定删除状态' : '等待确认停止在线访问'}
      </li>
      <li>{onlinePurged ? '在线学习记录与本机原件均已清除' : receipt ? '在线记录已清除，本机原件待重试清理' : '等待在线清除确认'}</li>
      <li aria-current={onlinePurged ? 'step' : undefined}>
        离线备份、其他未同步设备与外部副本无法远端核实；设备重连时会自动同步删除记录，拦截旧数据回流。
      </li>
    </ol>
    {error && <p role="alert">{error}</p>}
    {intent.receipt?.original !== 'removed' && <button className="tonal-button" disabled={busy} onClick={() => void send()}>
      {busy ? '正在核对…' : '以原请求继续核对'}</button>}
    {rejected && !intent.receipt && <button className="text-button" onClick={() => {localStorage.removeItem(key(id));onReset();}}>重新查看原件版本</button>}
    <a className="text-button" href="/materials">返回材料</a>
  </section>;
}
