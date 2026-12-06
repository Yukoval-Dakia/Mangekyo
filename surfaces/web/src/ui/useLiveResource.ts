import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { latestKey } from '../deletion-watermark';

const swrCache = new Map<string, unknown>();

export interface UseLiveResourceOptions<T> {
  path?: string | null | undefined;
  fetcher?: ((signal: AbortSignal, meta: { force: boolean }) => Promise<T>) | undefined;
  enabled?: boolean | undefined;
  cacheKey?: string | undefined;
  pollIntervalMs?: number | undefined;
  ssePath?: string | undefined;
  refreshOnFocus?: boolean | undefined;
  watchDeletionWatermark?: boolean | undefined;
  broadcastChannel?: string | undefined;
  keepStaleOnError?: boolean | undefined;
  subscribe?: ((reload: (force?: boolean, silent?: boolean) => void) => (() => void) | void) | undefined;
}

export interface LiveResourceState<T> {
  data: T | undefined;
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  reload: (force?: boolean, silent?: boolean) => void;
  replace: (value: T) => void;
}

export function useLiveResource<T>(options: UseLiveResourceOptions<T>): LiveResourceState<T> {
  const {
    path,
    fetcher,
    enabled = true,
    cacheKey,
    pollIntervalMs = 0,
    ssePath,
    refreshOnFocus = false,
    watchDeletionWatermark = false,
    broadcastChannel,
    keepStaleOnError = true,
    subscribe,
  } = options;
  const active = enabled && (Boolean(fetcher) || Boolean(path));
  const [data, setData] = useState<T | undefined>(() => (cacheKey ? (swrCache.get(cacheKey) as T | undefined) : undefined));
  const [loading, setLoading] = useState(() => active && !(cacheKey && swrCache.has(cacheKey)));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const refs = useRef({ fetcher, data, ctrl: null as AbortController | null });
  refs.current.fetcher = fetcher;
  refs.current.data = data;

  const run = useCallback(
    (force = false, silent = false) => {
      if (!active) return;
      refs.current.ctrl?.abort();
      const ctrl = new AbortController();
      refs.current.ctrl = ctrl;
      if (silent || refs.current.data !== undefined) setRefreshing(true);
      else setLoading(true);
      if (!silent) setError(null);
      const req = refs.current.fetcher ? refs.current.fetcher(ctrl.signal, { force }) : api<T>(path!, { signal: ctrl.signal });
      req
        .then(res => {
          if (ctrl.signal.aborted) return;
          if (cacheKey) swrCache.set(cacheKey, res);
          setData(res);
          setError(null);
        })
        .catch(err => {
          if (ctrl.signal.aborted) return;
          if (!(silent && keepStaleOnError && refs.current.data !== undefined))
            setError(err instanceof Error ? err : new Error(String(err)));
        })
        .finally(() => {
          if (ctrl.signal.aborted) return;
          setLoading(false);
          setRefreshing(false);
        });
    },
    [active, path, cacheKey, keepStaleOnError],
  );

  useEffect(() => {
    if (!active) {
      refs.current.ctrl?.abort();
      setData(undefined);
      setError(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const cached = cacheKey ? (swrCache.get(cacheKey) as T | undefined) : undefined;
    if (cached !== undefined && refs.current.data === undefined) setData(cached);
    run(false, cached !== undefined);

    const cleanups: (() => void)[] = [() => refs.current.ctrl?.abort()];
    if (pollIntervalMs > 0) {
      const id = window.setInterval(() => {
        if (!document.hidden) run(false, true);
      }, pollIntervalMs);
      cleanups.push(() => window.clearInterval(id));
    }
    if (ssePath && typeof EventSource !== 'undefined') {
      const es = new EventSource(ssePath);
      es.onmessage = () => run(false, true);
      cleanups.push(() => es.close());
    }
    if (refreshOnFocus || pollIntervalMs > 0) {
      const onVis = () => {
        if (!document.hidden) run(false, true);
      };
      window.addEventListener('focus', onVis);
      document.addEventListener('visibilitychange', onVis);
      cleanups.push(() => {
        window.removeEventListener('focus', onVis);
        document.removeEventListener('visibilitychange', onVis);
      });
    }
    if (broadcastChannel && typeof BroadcastChannel !== 'undefined') {
      const bus = new BroadcastChannel(broadcastChannel);
      const onMsg = () => run(false, true);
      bus.addEventListener('message', onMsg);
      cleanups.push(() => {
        bus.removeEventListener('message', onMsg);
        bus.close();
      });
    }
    if (watchDeletionWatermark) {
      const onInv = () => {
        if (cacheKey) swrCache.delete(cacheKey);
        setData(undefined);
        run(true, false);
      };
      const onStore = (e: StorageEvent) => {
        if (e.key === latestKey) onInv();
      };
      window.addEventListener(latestKey, onInv);
      window.addEventListener('storage', onStore);
      cleanups.push(() => {
        window.removeEventListener(latestKey, onInv);
        window.removeEventListener('storage', onStore);
      });
    }
    if (subscribe) {
      const unsub = subscribe(run);
      if (unsub) cleanups.push(unsub);
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [active, path, cacheKey, pollIntervalMs, ssePath, refreshOnFocus, broadcastChannel, watchDeletionWatermark, subscribe, run]);

  const replace = useCallback(
    (value: T) => {
      if (!active) return;
      if (cacheKey) swrCache.set(cacheKey, value);
      setData(value);
      setError(null);
      run(false, true);
    },
    [active, cacheKey, run],
  );

  return { data: active ? data : undefined, loading, refreshing, error: active ? error : null, reload: run, replace };
}
