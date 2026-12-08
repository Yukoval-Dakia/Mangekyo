import { useCallback } from 'react';
import { api, apiFetch, requestId } from '../api';
import { useLiveResource } from '../ui';

export type ReleaseView = {
  releaseId: string;
  commitSha: string;
  version: string;
  channel: string;
  codename?: string;
  title?: string;
  highlights?: string[];
  fixes?: string[];
  builtAt?: string | null;
  managementMode?: string;
};
export type ReleaseRecord = {
  releaseId: string;
  version: string;
  commitSha: string;
  builtAt: string;
  managementMode?: string;
  temporalBuildId?: string | null;
};
export type UpdateState = {
  status: 'idle' | 'checking' | 'staging' | 'verifying' | 'switching' | 'ready_to_reload' | 'rolled_back' | 'failed';
  updatedAt: string;
  targetReleaseId?: string | null;
  currentReleaseId?: string | null;
  available?: ReleaseView | null;
  rejected?: { releaseId: string; reason: string; detail?: string } | null;
  lastError?: { code: string; message: string } | null;
  step?: string | null;
  lastRequest?: { id: string; op: string; releaseId: string | null; at: string } | null;
};
export type UpdatesResponse = {
  current: ReleaseView;
  managementMode: 'managed' | 'readonly';
  daemon: 'available' | 'unavailable';
  state: UpdateState | null;
  available: ReleaseView | null;
  rejected: UpdateState['rejected'];
  history: ReleaseRecord[];
  previousReleaseId?: string | null;
  activeReleaseId?: string | null;
};

export const busy = (status?: string) => !!status && ['checking', 'staging', 'verifying', 'switching'].includes(status);
export const stepLabel = (status?: string) =>
  ({
    checking: '正在核验新版本的完整性…',
    staging: '正在准备新版本与保留资源…',
    verifying: '正在启动新版并检查健康…',
    switching: '正在切换本机入口，旧页面继续可用…',
    ready_to_reload: '新版已就绪，刷新即可启用。',
    rolled_back: '已安全回退，原版本继续服务。',
  })[status ?? ''] ?? '';
const channel = 'mangekyo:updates';
const bootKey = 'mangekyo:boot-release';

async function fetchUpdates(signal: AbortSignal): Promise<{ feed?: UpdatesResponse; served: string | null; err: string }> {
  const commit = await apiFetch('/today', { method: 'HEAD', cache: 'no-store', signal, emitAuth: false })
    .then(r => r.headers.get('x-mangekyo-web-commit'))
    .catch(() => null);
  if (commit)
    try {
      if (!sessionStorage.getItem(bootKey)) sessionStorage.setItem(bootKey, commit);
    } catch {
      /* private */
    }
  try {
    return { feed: await api<UpdatesResponse>('/system/updates', { signal }), served: commit, err: '' };
  } catch (problem) {
    return { served: commit, err: problem instanceof Error ? problem.message : String(problem) };
  }
}

export function useUpdates(intervalMs = 0) {
  const subscribe = useCallback((reload: (force?: boolean, silent?: boolean) => void) => {
    const onPop = () => reload(false, true);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const res = useLiveResource({
    fetcher: fetchUpdates,
    pollIntervalMs: intervalMs,
    refreshOnFocus: true,
    broadcastChannel: channel,
    subscribe,
  });
  const refresh = useCallback(() => res.reload(true, true), [res.reload]);
  return { data: res.data?.feed, error: res.data?.err ?? '', refresh, served: res.data?.served ?? null, boot: bootRelease() };
}

export const notifyUpdates = () => {
  if (typeof BroadcastChannel === 'undefined') return;
  const bus = new BroadcastChannel(channel);
  bus.postMessage('refresh');
  bus.close();
};
export const bootRelease = () => {
  try {
    return sessionStorage.getItem(bootKey);
  } catch {
    return null;
  }
};
export const applyUpdate = (releaseId: string) =>
  api('/system/updates/apply', { method: 'POST', body: { releaseId, requestId: requestId() } });
export const rollbackUpdate = (targetReleaseId?: string) =>
  api('/system/updates/rollback', { method: 'POST', body: { ...(targetReleaseId ? { targetReleaseId } : {}), requestId: requestId() } });
export const releaseDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' }) : '';
export async function activateUpdate() {
  const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null;
  const updating = reg?.update?.().catch(() => undefined);
  if (updating) await Promise.race([updating, new Promise<void>(done => window.setTimeout(done, 800))]);
  location.reload();
}
