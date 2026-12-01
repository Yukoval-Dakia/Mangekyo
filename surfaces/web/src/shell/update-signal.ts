import { useCallback, useEffect, useState } from 'react';
import { api, requestId } from '../api';

export type ReleaseView = { releaseId: string; commitSha: string; version: string; channel: string; codename?: string; title?: string; highlights?: string[];
  fixes?: string[]; builtAt?: string | null; managementMode?: string };
export type ReleaseRecord = { releaseId: string; version: string; commitSha: string; builtAt: string; managementMode?: string; temporalBuildId?: string | null };
export type UpdateState = { status: 'idle' | 'checking' | 'staging' | 'verifying' | 'switching' | 'ready_to_reload' | 'rolled_back' | 'failed'; updatedAt: string;
  targetReleaseId?: string | null; currentReleaseId?: string | null; available?: ReleaseView | null; rejected?: { releaseId: string; reason: string; detail?: string } | null;
  lastError?: { code: string; message: string } | null; step?: string | null; lastRequest?: { id: string; op: string; releaseId: string | null; at: string } | null };
export type UpdatesResponse = { current: ReleaseView; managementMode: 'managed' | 'readonly'; daemon: 'available' | 'unavailable'; state: UpdateState | null;
  available: ReleaseView | null; rejected: UpdateState['rejected']; history: ReleaseRecord[]; previousReleaseId?: string | null; activeReleaseId?: string | null };
export const busy = (status?: string) => !!status && ['checking', 'staging', 'verifying', 'switching'].includes(status);
export const stepLabel = (status?: string) => ({ checking: '正在核验新版本的完整性…', staging: '正在准备新版本与保留资源…', verifying: '正在启动新版并检查健康…',
  switching: '正在切换本机入口，旧页面继续可用…', ready_to_reload: '新版已就绪，刷新即可启用。', rolled_back: '已安全回退，原版本继续服务。' })[status ?? ''] ?? '';
const channel = 'mangekyo:updates', bootKey = 'mangekyo:boot-release';

/** The served commit comes from the proxy header, so a tab notices a switch even when the other build predates these routes. */
async function servedCommit() {
  const response = await fetch('/today', { method: 'HEAD', cache: 'no-store' });
  return response.headers.get('x-mangekyo-web-commit');
}

/** Shared update feed: fetch on demand, poll while asked, and fan out refreshes across tabs. */
export function useUpdates(intervalMs = 0) {
  const [data, setData] = useState<UpdatesResponse>();
  const [error, setError] = useState('');
  const [served, setServed] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick(value => value + 1), []);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const commit = await servedCommit().catch(() => null);
      if (active && commit) {
        setServed(commit);
        try { if (!sessionStorage.getItem(bootKey)) sessionStorage.setItem(bootKey, commit); } catch { /* private mode */ }
      }
      try {
        const feed = await api<UpdatesResponse>('/system/updates');
        if (active) { setData(feed); setError(''); }
      } catch (problem) {
        if (active) { setData(undefined); setError(problem instanceof Error ? problem.message : String(problem)); }
      }
    };
    void load();
    const timer = intervalMs ? window.setInterval(load, intervalMs) : 0;
    const bus = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(channel);
    bus?.addEventListener('message', load);
    const onVisible = () => { if (!document.hidden) void load(); };
    window.addEventListener('focus', onVisible); document.addEventListener('visibilitychange', onVisible); window.addEventListener('popstate', load);
    return () => {
      active = false; window.clearInterval(timer); bus?.close();
      window.removeEventListener('focus', onVisible); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('popstate', load);
    };
  }, [tick, intervalMs]);
  return { data, error, refresh, served, boot: bootRelease() };
}
export const notifyUpdates = () => { const bus = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(channel); bus?.postMessage('refresh'); bus?.close(); };
export const bootRelease = () => { try { return sessionStorage.getItem(bootKey); } catch { return null; } };
export const applyUpdate = (releaseId: string) => api('/system/updates/apply', { method: 'POST', body: { releaseId, requestId: requestId() } });
export const rollbackUpdate = (targetReleaseId?: string) => api('/system/updates/rollback', {
  method: 'POST', body: { ...(targetReleaseId ? { targetReleaseId } : {}), requestId: requestId() },
});
export const releaseDate = (iso?: string | null) => iso ? new Date(iso).toLocaleDateString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' }) : '';

/** Ask the service worker for a new shell (≤800ms, never blocking), then reload this tab. */
export async function activateUpdate() {
  const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null;
  const updating = registration?.update?.().catch(() => undefined);
  if (updating) await Promise.race([updating, new Promise<void>(done => window.setTimeout(done, 800))]);
  location.reload();
}
