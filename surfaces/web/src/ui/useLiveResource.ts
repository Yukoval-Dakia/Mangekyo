import { useCallback, useEffect, useRef, useState } from 'react';
import { api, AUTH_REQUIRED_EVENT } from '../api';
import { flushSync } from 'react-dom';
import { subscribeDeletionWatermark, subscribeMaterialAccess } from '../deletion-watermark';

const swrCache = new Map<string, unknown>();

export type PollInterval<T> = number | ((data: T | undefined) => number);
export type PollPredicate<T> = (data: T | undefined) => boolean;

export interface UseLiveResourceOptions<T> {
  path?: string | null | undefined;
  fetcher?: ((signal: AbortSignal, meta: { force: boolean }) => Promise<T>) | undefined;
  enabled?: boolean | undefined;
  cacheKey?: string | undefined;
  pollIntervalMs?: PollInterval<T> | undefined;
  pollWhen?: PollPredicate<T> | undefined;
  onSyncStart?: (() => void) | undefined;
  refreshOnFocus?: boolean | undefined;
  watchDeletionWatermark?: boolean | undefined;
  broadcastChannel?: string | undefined;
  keepStaleOnError?: boolean | undefined;
  /** Revoke the current view before each access check, including silent polls. Never reuse SWR data. */
  requireFreshAccess?: boolean;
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
    requireFreshAccess = false,
    pollIntervalMs = 0,
    pollWhen,
    onSyncStart,
    refreshOnFocus = false,
    watchDeletionWatermark = false,
    broadcastChannel,
    keepStaleOnError = true,
    subscribe,
  } = options;
  const cacheKey = requireFreshAccess ? undefined : options.cacheKey;
  const active = enabled && (Boolean(fetcher) || Boolean(path));
  const [data, setData] = useState<T | undefined>(() => (cacheKey ? (swrCache.get(cacheKey) as T | undefined) : undefined));
  const [loading, setLoading] = useState(() => active && !(cacheKey && swrCache.has(cacheKey)));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const refs = useRef({ fetcher, data, ctrl: null as AbortController | null, pollWhen, onSyncStart });
  refs.current.fetcher = fetcher;
  refs.current.data = data;
  refs.current.pollWhen = pollWhen;
  refs.current.onSyncStart = onSyncStart;

  const run = useCallback(
    (force = false, silent = false) => {
      if (!active) return;
      refs.current.ctrl?.abort();
      const ctrl = new AbortController();
      refs.current.ctrl = ctrl;
      if (requireFreshAccess) {
        setData(undefined);
        setError(null);
        setLoading(true);
      } else {
        if (silent || refs.current.data !== undefined) setRefreshing(true);
        else setLoading(true);
        if (!silent) setError(null);
      }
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
          if (requireFreshAccess || !(silent && keepStaleOnError && refs.current.data !== undefined))
            setError(err instanceof Error ? err : new Error(String(err)));
        })
        .finally(() => {
          if (ctrl.signal.aborted) return;
          setLoading(false);
          setRefreshing(false);
        });
    },
    [active, path, cacheKey, keepStaleOnError, requireFreshAccess],
  );

  // A native print can start in the same event as a foreground/access notification.
  const refresh = useCallback(() => {
    if (requireFreshAccess) flushSync(() => run(false, true));
    else run(false, true);
  }, [requireFreshAccess, run]);

  const requestedInterval = typeof pollIntervalMs === 'function' ? pollIntervalMs(data) : pollIntervalMs;
  const interval = active && Number.isFinite(requestedInterval) ? Math.max(0, requestedInterval) : 0;
  const intervalRef = useRef(interval);
  intervalRef.current = interval;
  const pollingConfigured = typeof pollIntervalMs === 'function' || pollIntervalMs > 0;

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
    if (requireFreshAccess) {
      cleanups.push(subscribeMaterialAccess(refresh));
      const onAuthRequired = () => {
        refs.current.ctrl?.abort();
        refs.current.ctrl = null;
        refs.current.data = undefined;
        setData(undefined);
        setError(null);
        setLoading(false);
        setRefreshing(false);
      };
      window.addEventListener(AUTH_REQUIRED_EVENT, onAuthRequired);
      cleanups.push(() => window.removeEventListener(AUTH_REQUIRED_EVENT, onAuthRequired));
    } else if (refreshOnFocus || pollingConfigured) {
      const onVis = () => {
        if (document.hidden) return;
        refs.current.onSyncStart?.();
        run(false, true);
      };
      const onPageShow = (event: PageTransitionEvent) => {
        if (!event.persisted) return;
        refs.current.onSyncStart?.();
        run(false, true);
      };
      window.addEventListener('focus', onVis);
      document.addEventListener('visibilitychange', onVis);
      window.addEventListener('pageshow', onPageShow);
      cleanups.push(() => {
        window.removeEventListener('focus', onVis);
        document.removeEventListener('visibilitychange', onVis);
        window.removeEventListener('pageshow', onPageShow);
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
      cleanups.push(subscribeDeletionWatermark(onInv));
    }
    if (subscribe) {
      const unsub = subscribe(run);
      if (unsub) cleanups.push(unsub);
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [active, path, cacheKey, refreshOnFocus, pollingConfigured, broadcastChannel, watchDeletionWatermark, subscribe, run,
    requireFreshAccess, refresh]);

  useEffect(() => {
    if (!active || interval <= 0) return;
    let timer: number | undefined;
    let stopped = false;
    const schedule = (ms: number) => {
      timer = window.setTimeout(() => {
        if (stopped) return;
        if (!document.hidden && (refs.current.pollWhen?.(refs.current.data) ?? true)) refresh();
        const next = intervalRef.current;
        if (!stopped && next > 0) schedule(next);
      }, ms);
    };
    schedule(interval);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [active, interval, refresh]);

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
