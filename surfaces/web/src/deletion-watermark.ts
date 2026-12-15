import { apiFetch, requestId } from './api';
import { pruneStaleClientStore } from './offline/client-store';
import type { LifecycleTombstone } from './offline/outbox-tombstones';
export type { LifecycleTombstone } from './offline/outbox-tombstones';
// A command keeps its original generation even if another tab observes a deletion.
export const latestKey = 'mangekyo:lifecycle-watermark';
const bindingKey = (id:string) => 'mangekyo:command-watermark:'+id;
export const validWatermark = (value:unknown):value is string => typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value);
export const watermarkHeader = 'X-Deletion-Watermark';

export function observedDeletionWatermark() {
  try { return localStorage.getItem(latestKey) ?? '0'; }
  catch { return '0'; }
}

// Permission changes invalidate reads but never advance the deletion generation.
const accessKey = 'mangekyo:access-changed';
export function notifyAccessChange() {
  window.dispatchEvent(new Event(accessKey));
  try { localStorage.setItem(accessKey, requestId()); } catch { /* SSE and focus also recheck access. */ }
}

export function subscribeDeletionWatermark(change: () => void, includeAccess = false) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === latestKey || event.key === null || (includeAccess && event.key === accessKey)) change();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(latestKey, change);
  if (includeAccess) window.addEventListener(accessKey, change);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(latestKey, change);
    if (includeAccess) window.removeEventListener(accessKey, change);
  };
}

export function subscribeMaterialAccess(recheck: () => void) {
  const resume = () => { if (!document.hidden) recheck(); };
  const restore = (event: PageTransitionEvent) => { if (event.persisted) recheck(); };
  const unsubscribe = subscribeDeletionWatermark(recheck, true);
  window.addEventListener('focus', resume);
  window.addEventListener('pageshow', restore);
  window.addEventListener('online', recheck);
  window.addEventListener('offline', recheck);
  document.addEventListener('visibilitychange', resume);
  return () => {
    unsubscribe();
    window.removeEventListener('focus', resume);
    window.removeEventListener('pageshow', restore);
    window.removeEventListener('online', recheck);
    window.removeEventListener('offline', recheck);
    document.removeEventListener('visibilitychange', resume);
  };
}

export async function readLifecycleState(signal?: AbortSignal): Promise<{ watermark: string; tombstones: readonly LifecycleTombstone[] }> {
  const response = await apiFetch('/api/lifecycle', { cache: 'no-store', ...(signal && { signal }) });
  if (response.status === 401) throw new Error('当前操作需要确认访问权限。');
  if (!response.ok) throw new Error('没能同步删除记录，请稍后重试。');
  const state = (await response.json()) as { watermark?: unknown; tombstones?: unknown };
  const validList = Array.isArray(state.tombstones) && state.tombstones.every(
    (t: { id?: unknown; generation?: unknown } | null) =>
      Boolean(t) && typeof t?.id === 'string' && validWatermark(t.generation) && BigInt(t.generation) <= BigInt(String(state.watermark)),
  );
  if (!validWatermark(state.watermark) || response.headers.get(watermarkHeader) !== state.watermark || !validList) {
    throw new Error('还不能确认最新的删除记录。');
  }
  const last = localStorage.getItem(latestKey);
  if (last !== null && (!validWatermark(last) || BigInt(last) > BigInt(state.watermark))) {
    throw new Error('删除记录还没同步，已暂停发送。');
  }
  const tombstones = state.tombstones as readonly LifecycleTombstone[];
  if (last !== state.watermark) {
    localStorage.setItem(latestKey, state.watermark);
    if ((last ?? '0') !== state.watermark && typeof window !== 'undefined') window.dispatchEvent(new Event(latestKey));
  }
  return { watermark: state.watermark, tombstones };
}

export async function synchronizeDeletionAndPrune(signal?: AbortSignal) {
  const { watermark, tombstones } = await readLifecycleState(signal);
  const pruned = await pruneStaleClientStore(watermark, bindDeletionWatermark, tombstones)
    .catch(() => ({ outbox: 0, frozen: 0, kv: 0 }));
  return { watermark, pruned };
}

export async function synchronizeDeletion(signal?: AbortSignal) {
  const { watermark } = await synchronizeDeletionAndPrune(signal);
  return watermark;
}

export function bindDeletionWatermark(id:string):string {
  const key = bindingKey(id);
  // Unbound IDs predate generation support. Generation zero can never advance their authority.
  const value = localStorage.getItem(key) ?? '0';
  if (!validWatermark(value)) throw new Error('暂时无法核对提交时的删除记录。');
  return value;
}

export function recordNewSubmission(id:string) {
  const value = localStorage.getItem(latestKey) ?? '0';
  if (!validWatermark(value)) throw new Error('暂时读不到本机的删除记录。');
  localStorage.setItem(bindingKey(id),value);
  return id;
}

export function guardedPath(path:string) {
  return path === '/iqdb/proposals' || path === '/iqdb/papers' || path === '/materials' || path === '/papers/sealed-practice' ||
    path === '/activities/shadow-observations' || path === '/today/submit' || path === '/kb/gardening/actions' ||
    path === '/kb/gardening/undo' || path === '/research/playbooks/govern' || path === '/research/standing-directives' ||
    path === '/memorize/marks' || path === '/memorize/marks/withdraw' || path === '/memorize/complete' ||
    path === '/memorize/encounter' || path === '/memorize/import/commit' ||
    /^\/workspace\/questions\/[0-9A-HJKMNP-TV-Z]{26}\/undo$/.test(path) ||
    /^\/materials\/[0-9A-HJKMNP-TV-Z]{26}\/vocab-cue$/.test(path) ||
    /^\/textbooks\/[0-9A-HJKMNP-TV-Z]{26}\/pulse\/questions$/.test(path) ||
    /^\/papers\/[0-9A-HJKMNP-TV-Z]{26}\/items\/[^/]+\/near-miss-verify$/.test(path) ||
    /^\/papers\/[0-9A-HJKMNP-TV-Z]{26}\/attempts(?:\/[0-9A-HJKMNP-TV-Z]{26}\/(?:corrections|step-repairs|self-evaluations|appeals(?:\/[A-Za-z0-9_-]+\/reevaluate)?))?$/.test(path);
}

export function verifyGenerationReceipt(response:Response, expected:string) {
  if (response.ok && response.headers.get(watermarkHeader) !== expected)
    throw new Error('还不能确认删除记录是否同步，请稍后再看。');
}
