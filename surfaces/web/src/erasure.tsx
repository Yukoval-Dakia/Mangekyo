import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { api, ApiError, requestId } from './api';
import { synchronizeDeletion } from './deletion-watermark';

type Receipt = {
  id: string; generation: string; blocked: true; original: 'removed' | 'pending';
  copies: 'unverified'; backups: 'unverified'; devices: 'unverified';
  stage?: 'blocked' | 'online_purged' | 'offline_backup_notice';
  stages?: { accessBlocked: true; onlinePurged: boolean; offlineBackupsUnverified: true };
};
type Intent = { requestId: string; expectedRev: number; receipt?: Receipt };
export type ErasureRequestRecord = {
  requestId: string; rootId: string; expectedRev: number; generation: string;
  objectRemoved: boolean; status: 'completed' | 'removing_object';
};

const KEY_PREFIX = 'mangekyo:erase-original:';
const storageKey = (id: string) => KEY_PREFIX + id;
const ERASURE_CONSEQUENCES = [
  '清除原件、修订、错因和检索索引，防止它们从备份中恢复。',
  '不影响无关记录。已发给外部模型的请求无法撤回。',
  '确认后不可撤销。',
] as const;
const RECEIPT_STEPS = [
  ['阻断读取', '已推进访问代次阻断读取'],
  ['清除原件、派生与索引载荷', '已清除派生与索引载荷'],
  ['写入防复活凭据', '已落无正文防复活凭据'],
] as const;

/** 长按 1.5s 才触发；指针松开/移出/取消与键盘松开、Escape 一律撤销，误触不会删除。 */
function useHoldToConfirm(onConfirm: () => void) {
  const [armed, setArmed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  const disarm = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setArmed(false);
  };
  const arm = () => {
    if (timer.current !== null) return;
    setArmed(true);
    timer.current = setTimeout(() => {
      disarm();
      onConfirm();
    }, 1500);
  };
  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const down = event.type === 'keydown';
    if (event.key !== ' ' && event.key !== 'Enter') { if (down && event.key === 'Escape') disarm(); return; }
    event.preventDefault();
    if (!down) disarm();
    else if (!event.repeat) arm();
  };
  const buttonProps = {
    onPointerDown: (event: PointerEvent) => { if (event.button === 0) arm(); },
    onPointerUp: disarm, onPointerLeave: disarm, onPointerCancel: disarm, onBlur: disarm,
    onKeyDown: onKey, onKeyUp: onKey, onContextMenu: (event: MouseEvent) => event.preventDefault(),
  };
  return { armed, disarm, buttonProps };
}

function validReceipt(data: Receipt | undefined, id: string): data is Receipt {
  return data?.blocked === true && data.id === id && typeof data.generation === 'string' &&
    /^(0|[1-9]\d*)$/.test(data.generation) && data.copies === 'unverified' && data.backups === 'unverified' &&
    (data.stages === undefined || (data.stages?.accessBlocked === true && data.stages.offlineBackupsUnverified === true &&
      data.stages.onlinePurged === (data.original === 'removed'))) &&
    data.devices === 'unverified' && (data.original === 'removed' || data.original === 'pending');
}

export function readErasure(id: string): Intent | null {
  try {
    const intent = JSON.parse(localStorage.getItem(storageKey(id)) ?? 'null');
    return intent && typeof intent.requestId === 'string' && Number.isSafeInteger(intent.expectedRev) &&
      intent.expectedRev > 0 && (!intent.receipt || validReceipt(intent.receipt, id)) ? intent : null;
  } catch { return null; }
}

export function pendingErasures() {
  try {
    return Object.keys(localStorage)
      .filter(k => k.startsWith(KEY_PREFIX))
      .map(k => k.slice(KEY_PREFIX.length))
      .filter(id => {
        const intent = readErasure(id);
        return intent && intent.receipt?.original !== 'removed';
      });
  } catch { return []; }
}

export async function fetchErasureRequests(signal?: AbortSignal): Promise<ErasureRequestRecord[]> {
  const result = await api<{ items?: ErasureRequestRecord[] }>('/erasure/requests', { cache: 'no-store', ...(signal ? { signal } : {}) });
  return Array.isArray(result.items) ? result.items : [];
}

export function ErasureRequestsList({ onNavigate }: { onNavigate?: ((href: string) => void) | undefined }) {
  const [serverItems, setServerItems] = useState<ErasureRequestRecord[] | null>(null);
  const [error, setError] = useState('');
  const localIds = pendingErasures();

  useEffect(() => {
    const controller = new AbortController();
    void fetchErasureRequests(controller.signal)
      .then(items => { if (!controller.signal.aborted) setServerItems(items); })
      .catch(() => { if (!controller.signal.aborted) setError('暂时无法从服务端读取原件删除记录，仅显示本机待核对请求。'); });
    return () => controller.abort();
  }, []);

  const serverIds = new Set((serverItems ?? []).map(item => item.rootId));
  const entries = [
    ...(serverItems ?? []).map(item => ({
      key: item.requestId, href: '/materials/' + encodeURIComponent(item.rootId),
      label: `${item.status === 'completed' ? '已完成清除' : '正在清理本机原件'} · ${item.rootId.slice(-6)}（世代 #${item.generation}）`,
    })),
    ...localIds.filter(id => !serverIds.has(id)).map(id => ({
      key: id, href: '/materials/' + encodeURIComponent(id), label: `查看待核对的原件删除请求 · ${id.slice(-6)}`,
    })),
  ];

  return (
    <div className="me-v2-stack">
      {error && <p className="me-v2-foot" role="status">{error}</p>}
      {serverItems === null && !error ? (
        <p className="me-v2-empty-inline" role="status">正在读取原件删除进度…</p>
      ) : entries.length ? (
        <ul className="me-v2-erasure-list">
          {entries.map(item => (
            <li key={item.key}>
              <a
                className="text-button" href={item.href}
                onClick={onNavigate ? (e => {
                  e.preventDefault();
                  onNavigate(item.href);
                }) : undefined}
              >
                {item.label}
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="me-v2-empty-inline">暂无原件删除请求。</p>
      )}
      <p className="me-v2-foot">请在材料详情中发起原件的永久删除；列表会实时同步服务端清理状态。</p>
    </div>
  );
}

export function EraseOriginal({ id, revision, onConfirmed }: { id: string; revision: number; onConfirmed: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  const hold = useHoldToConfirm(() => {
    try {
      if (!readErasure(id)) localStorage.setItem(storageKey(id), JSON.stringify({ requestId: requestId(), expectedRev: revision }));
      onConfirmed();
    } catch { setError('无法保存删除请求标识，操作尚未开始。'); }
  });
  return (
    <>
      <button type="button" className="text-button danger erasure-trigger" onClick={() => dialog.current?.showModal()}>永久删除原件</button>
      <dialog ref={dialog} className="settings-dialog" aria-label="确认永久删除原件" onCancel={hold.disarm} onClose={hold.disarm}>
        <h2>永久删除这份原件？</h2>
        <ul className="erasure-consequences">{ERASURE_CONSEQUENCES.map(line => <li key={line}>{line}</li>)}</ul>
        {error && <p role="alert">{error}</p>}
        <button type="button" className="tonal-button" autoFocus onClick={() => { hold.disarm(); dialog.current?.close(); }}>取消</button>
        <button type="button" className="tonal-button erasure-hold-button" data-armed={hold.armed || undefined} aria-label="长按确认永久删除（约 1.5 秒）" {...hold.buttonProps}>
          {hold.armed ? '继续按住…' : '长按 1.5 秒确认删除'}
        </button>
      </dialog>
    </>
  );
}

export function ErasureProgress({ id, initial, start, onReset }: { id: string; initial: Intent; start: boolean; onReset: () => void }) {
  const [intent, setIntent] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [rejected, setRejected] = useState(false);
  const started = useRef(false);

  async function send() {
    if (busy || intent.receipt?.original === 'removed') return;
    setBusy(true);
    setError('');
    try {
      const result = await api<Receipt>('/materials/' + encodeURIComponent(id) + '/erasure', {
        method: 'POST',
        body: { requestId: intent.requestId, expectedRev: intent.expectedRev, confirmation: 'permanently-delete-original' },
      });
      if (!validReceipt(result, id)) throw new Error('删除回执格式不完整。');
      const saved = { ...intent, receipt: result };
      localStorage.setItem(storageKey(id), JSON.stringify(saved));
      setIntent(saved);
      void synchronizeDeletion().catch(() => {});
    } catch (failure) {
      setRejected(failure instanceof ApiError && (failure.status === 409 || failure.status === 403));
      setError(failure instanceof ApiError ? failure.message : '删除结果尚未确认，请沿用原请求核对。');
    } finally { setBusy(false); }
  }

  const sendConfirmed = useEffectEvent(send);
  useEffect(() => {
    if (start && !started.current) {
      started.current = true;
      void sendConfirmed();
    }
  }, [start]);

  const receipt = intent.receipt;
  // 访问阻断与防复活凭据在同一事务落库。原件清理失败时仍须重试第二步。
  const blocked = receipt?.stages?.accessBlocked ?? receipt?.blocked;
  const onlinePurged = receipt?.stages?.onlinePurged ?? receipt?.original === 'removed';
  const stepDone = [blocked, onlinePurged, blocked && Boolean(receipt?.generation)];
  const currentStep = stepDone.findIndex(done => !done);
  return (
    <section className="goal-panel">
      <h1>原件删除进度</h1>
      <ol className="erasure-receipt" aria-label="永久删除三个阶段" aria-live="polite">
        {RECEIPT_STEPS.map(([action, completed], index) => {
          const state = stepDone[index] ? 'done' : receipt ? 'pending' : 'waiting';
          const label = state === 'done' ? completed : state === 'pending' ? '待重试：' + action : '等待确认：' + action;
          return (
            <li key={action} data-state={state} aria-current={currentStep === index ? 'step' : undefined}>
              {state === 'done' ? '✓ ' : ''}{label}
            </li>
          );
        })}
      </ol>
      {error && <p role="alert">{error}</p>}
      {receipt?.original !== 'removed' && (
        <button className="tonal-button" disabled={busy} onClick={() => void send()}>{busy ? '正在核对…' : '以原请求继续核对'}</button>
      )}
      {receipt && <p>离线备份、其他设备与外部副本无法远端核实；设备重连会自动同步删除记录。</p>}
      {rejected && !receipt && (
        <button className="text-button" onClick={() => {
          localStorage.removeItem(storageKey(id));
          onReset();
        }}>重新查看原件版本</button>
      )}
      <a className="text-button" href="/materials">返回材料</a>
    </section>
  );
}
