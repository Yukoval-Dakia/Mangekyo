import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch, requestId } from '../api';
import { isRecord } from '../shared/safe-values';
import { defineWindowEvent } from '../ui/event-bus';
import { useLiveResource } from '../ui/useLiveResource';

export const CARE_PAUSE_CHANGED_EVENT = 'mangekyo:care-pause-changed';
const changed = defineWindowEvent<boolean>(CARE_PAUSE_CHANGED_EVENT);
type Pause = { active: boolean; expiresAt?: string };
export const CarePauseContext = createContext({
  active: false,
  refresh: () => {},
  apply: (pause: Pause) => { changed.dispatch(pause.active); },
});

// 开启直接返回状态，读取和恢复返回 { pause }。支持文案始终使用本地版本。
async function readPause(response: Response): Promise<Pause> {
  if (!response.ok) throw new Error();
  const body: unknown = await response.json();
  const pause = isRecord(body) && 'pause' in body ? body.pause : body;
  if (!isRecord(pause) || typeof pause.active !== 'boolean') throw new Error();
  return { active: pause.active, ...(typeof pause.expiresAt === 'string' && { expiresAt: pause.expiresAt }) };
}

async function fetchPause(signal: AbortSignal) {
  return readPause(await apiFetch('/api/care/support', { signal, cache: 'no-store', emitAuth: false }));
}

export function useShellCarePause() {
  const { data, reload, replace } = useLiveResource({ fetcher: fetchPause, refreshOnFocus: true });
  const expired = Boolean(data?.active && data.expiresAt && Date.parse(data.expiresAt) <= Date.now());
  const active = data?.active === true && !expired;
  const announced = useRef(false);
  const recheckedExpiry = useRef<string | null>(null);
  useEffect(() => {
    const sync = (event: Event) => {
      const active: unknown = (event as CustomEvent).detail;
      if (typeof active !== 'boolean') return reload();
      if (announced.current === active) return;
      announced.current = active;
      replace({ active });
    };
    const online = () => reload();
    window.addEventListener(CARE_PAUSE_CHANGED_EVENT, sync);
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener(CARE_PAUSE_CHANGED_EVENT, sync);
      window.removeEventListener('online', online);
    };
  }, [reload, replace]);

  useEffect(() => {
    if (announced.current === active) return;
    announced.current = active;
    changed.dispatch(active);
  }, [active]);

  useEffect(() => {
    if (!data?.active || !data.expiresAt) return;
    const remaining = Date.parse(data.expiresAt) - Date.now();
    if (!Number.isFinite(remaining)) return;
    if (remaining <= 0) {
      if (recheckedExpiry.current === data.expiresAt) return;
      recheckedExpiry.current = data.expiresAt;
      replace({ active: false });
      return;
    }
    const timer = window.setTimeout(() => {
      recheckedExpiry.current = data.expiresAt ?? null;
      replace({ active: false });
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [data, replace]);

  return useMemo(() => ({ active, refresh: reload, apply: replace }), [active, reload, replace]);
}

// 历史回合只触发复核，不能把已经解除的暂停重新打开。
export function useCheckCarePause(signal: string | undefined) {
  const { refresh } = useContext(CarePauseContext);
  useEffect(() => { if (signal) refresh(); }, [signal, refresh]);
}

export async function changeCarePause(active: boolean) {
  const pause = await readPause(await apiFetch(active ? '/api/care/pause' : '/api/care/pause/resume', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: requestId() }),
    signal: AbortSignal.timeout(8000), emitAuth: false,
  }));
  if (pause.active !== active) throw new Error();
  return pause;
}

export function useCareAction() {
  const { active, refresh, apply } = useContext(CarePauseContext);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function setPaused(next: boolean) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      apply(await changeCarePause(next));
    } catch {
      setMessage('暂时没能确认，等连接好些再试就好。');
      refresh();
    } finally {
      setBusy(false);
    }
  }
  return { active, busy, message, toggle: () => setPaused(!active), resume: () => setPaused(false) };
}
