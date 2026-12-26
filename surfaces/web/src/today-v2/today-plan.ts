import { CARE_PAUSE_CHANGED_EVENT } from '../shell/care-pause';
import { schoolPlanChanged } from '../shared/school-relief';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, remember, remembered } from '../api';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { fetchMemorize, type Overview } from '../memorize/api';
import { subscribeSourceRechecks } from '../memorize/source-rechecks';
import {
  listGuardedKeys, offlinePackCacheKey, offlinePaperCacheKey, readGuardedValue, subscribeQueueChanged,
  TODAY_PLAN_CACHE_KEY, writeGuardedValue,
} from '../offline/client-store';
import { isRecord, isUlid, readNumber } from '../shared/safe-values';
import {
  examReturnSaved, todayParams, type ActiveRoom, type Duration, type ExamOriginal, type PlanRulePayload, type ScheduledEntry,
  type TodayMode, type TodayPlanV2,
} from './today-types';

type CachedTodayPlan = { plan: TodayPlanV2; savedAt: string; deletionWatermark: string };

const isValidTodayPlan = (value: unknown): value is TodayPlanV2 =>
  isRecord(value) && Array.isArray(value.items) && Array.isArray(value.protectedItems) &&
  Array.isArray(value.rules) && Array.isArray(value.alternatives) && Number.isFinite(value.totalMinutes);

// 旧版考后卡中只有 paper-return 回执使用原件下载路径。材料详情链接也可能指向日记。
export function legacyPaperOriginal(href: string | null): ExamOriginal[] {
  const id = typeof href === 'string' && /^\/api\/materials\/([^/]+)\/original$/.exec(href)?.[1];
  return href && isUlid(id) ? [{ originalHref: href, exposure: 'none' }] : [];
}

async function readCachedTodayPlan(): Promise<CachedTodayPlan | null> {
  try {
    const saved = await readGuardedValue<unknown>(TODAY_PLAN_CACHE_KEY, observedDeletionWatermark());
    if (!isRecord(saved) || typeof saved.savedAt !== 'string' || typeof saved.deletionWatermark !== 'string' ||
      !isValidTodayPlan(saved.plan)) return null;
    const cached = saved as CachedTodayPlan;
    const review = cached.plan.postExamAutopsy;
    if (review && review.originals === undefined) {
      const originals = legacyPaperOriginal(review.originalHref);
      cached.plan.postExamAutopsy = originals.length ? { ...review, originals, exposure: 'none', correction: null } : null;
    }
    return cached;
  } catch {
    return null;
  }
}

const fmtMin = (m: number) => {
  const c = Math.max(0, Math.min(1440, Math.round(m)));
  return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`;
};

export function formatExpiredWindowLabel(plan: TodayPlanV2): string | undefined {
  if (plan.resting || plan.paused || plan.budgetMinutes !== 0 || !plan.goal) return undefined;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(plan.day) ? new Date(plan.day) : null;
  const weekday = parsed && Number.isFinite(parsed.getTime()) ? parsed.getUTCDay() : new Date().getDay();
  const windows = plan.rules
    .map(r => r.data)
    .filter((d): d is PlanRulePayload & { start: number; end: number } =>
      d.kind === 'window' && (d.weekday == null || d.weekday === weekday) && typeof d.start === 'number' && typeof d.end === 'number' && d.end > d.start)
    .sort((a, b) => a.start - b.start);
  if (!windows.length) return undefined;
  const merged: { start: number; end: number }[] = [];
  for (const w of windows) {
    const prev = merged.at(-1);
    if (prev && w.start <= prev.end) prev.end = Math.max(prev.end, w.end);
    else merged.push({ start: w.start, end: w.end });
  }
  return merged.map(w => `${fmtMin(w.start)}–${fmtMin(w.end)}`).join('、');
}

export function isEntryOfflineReady(entry: ScheduledEntry, cachedKeys: ReadonlySet<string>): boolean {
  const ref = entry.candidate.open;
  if (!ref) return false;
  if (ref.kind === 'pack') return cachedKeys.has(offlinePackCacheKey(ref.id, ref.rev));
  if (ref.kind === 'activity') return cachedKeys.has(offlinePaperCacheKey(ref.id));
  if (ref.kind === 'vocab') {
    for (const key of cachedKeys) if (key.startsWith('memorize-session:')) return true;
  }
  return false;
}

export function partitionOfflineEntries(
  entries: readonly ScheduledEntry[],
  cachedKeys: ReadonlySet<string>,
): { readonly ready: ScheduledEntry[]; readonly onlineOnly: ScheduledEntry[] } {
  const ready: ScheduledEntry[] = [];
  const onlineOnly: ScheduledEntry[] = [];
  for (const entry of entries) {
    if (isEntryOfflineReady(entry, cachedKeys)) ready.push(entry);
    else onlineOnly.push(entry);
  }
  return { ready, onlineOnly };
}

export function useCachedOfflineKeys(): ReadonlySet<string> {
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void listGuardedKeys(observedDeletionWatermark())
        .then(list => { if (active) setKeys(new Set(list)); })
        .catch(() => {});
    };
    refresh();
    const unsub = subscribeDeletionWatermark(refresh);
    const unsubQueue = subscribeQueueChanged(refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);
    return () => {
      active = false;
      unsub();
      unsubQueue();
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
    };
  }, []);
  return keys;
}

export function useMemorizeOverview(enabled: boolean): Overview | undefined {
  const [overview, setOverview] = useState<Overview | undefined>(undefined);
  useEffect(() => {
    if (!enabled) {
      setOverview(undefined);
      return;
    }
    let request: AbortController | undefined;
    const load = () => {
      request?.abort();
      const { signal } = (request = new AbortController());
      void fetchMemorize('/memorize/overview', signal).then(value => { if (!signal.aborted) setOverview(value); }, () => undefined);
    };
    load();
    const unsubscribe = subscribeSourceRechecks(load);
    return () => {
      request?.abort();
      unsubscribe();
    };
  }, [enabled]);
  return overview;
}

export function sanitizeLastOpenedAt(raw: string | null | undefined, nowMs = Date.now()): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms <= nowMs ? new Date(ms).toISOString() : null;
}

export async function fetchTodayPlanWithRecovery(
  params: URLSearchParams,
  signal: AbortSignal,
  clearLastVisit?: () => void,
): Promise<TodayPlanV2> {
  try {
    return await api<TodayPlanV2>('/today?' + params, { signal });
  } catch (failure) {
    if (signal.aborted || !(failure instanceof ApiError) || failure.status !== 400 || !params.has('lastOpenedAt')) {
      throw failure;
    }
    params.delete('lastOpenedAt');
    remember('today-last-open', null);
    clearLastVisit?.();
    return api<TodayPlanV2>('/today?' + params, { signal });
  }
}

export function useTodayPlan(mode: TodayMode, duration: Duration | undefined, timeZone: string, probeOptIn: boolean, reducedPressure: boolean) {
  const normalIntensity = new URLSearchParams(location.search).get('intensity') === 'normal';
  const [plan, setPlan] = useState<TodayPlanV2 | null>(null);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [cachedSavedAt, setCachedSavedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  const [activeRoom, setActiveRoom] = useState<ActiveRoom | null>(null);
  const [clock, setClock] = useState(() => new Date());
  const localDay = clock.toDateString();
  const hour = clock.getHours();
  const lastVisitRef = useRef(remembered('today-last-open'));
  const reload = () => setReloadTick(c => c + 1);

  useEffect(() => {
    const refreshClock = () => {
      const now = new Date();
      setClock(previous =>
        previous.toDateString() === now.toDateString() && previous.getHours() === now.getHours() ? previous : now);
    };
    const refreshOnResume = () => {
      if (document.hidden) return;
      refreshClock();
      reload();
    };
    const timer = window.setInterval(refreshClock, 60_000);
    window.addEventListener(CARE_PAUSE_CHANGED_EVENT, reload);
    window.addEventListener(examReturnSaved.name, reload);
    window.addEventListener(schoolPlanChanged.name, reload);
    window.addEventListener('online', refreshOnResume);
    document.addEventListener('visibilitychange', refreshOnResume);
    const unsub = subscribeDeletionWatermark(() => {
      void readCachedTodayPlan().then(cached => {
        if (!cached) {
          setCachedSavedAt(prev => {
            if (prev) setPlan(null);
            return null;
          });
        }
      });
      reload();
    });
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(CARE_PAUSE_CHANGED_EVENT, reload);
      window.removeEventListener(examReturnSaved.name, reload);
      window.removeEventListener(schoolPlanChanged.name, reload);
      window.removeEventListener('online', refreshOnResume);
      document.removeEventListener('visibilitychange', refreshOnResume);
      unsub();
    };
  }, []);

  useEffect(() => {
    if (!navigator.onLine) {
      setActiveRoom(null);
      return;
    }
    const controller = new AbortController();
    void api<{ items?: ActiveRoom[] }>('/classrooms?status=active', { signal: controller.signal, cache: 'no-store' })
      .then(v => { if (!controller.signal.aborted) setActiveRoom(Array.isArray(v?.items) ? v.items.find(i => i?.id) ?? null : null); })
      .catch(() => { if (!controller.signal.aborted) setActiveRoom(null); });
    return () => controller.abort();
  }, [reloadTick]);

  useEffect(() => {
    const controller = new AbortController();
    const params = todayParams(mode, duration);
    params.set('timeZone', timeZone);
    const safeLastOpen = sanitizeLastOpenedAt(lastVisitRef.current);
    if (safeLastOpen) params.set('lastOpenedAt', safeLastOpen);
    else if (lastVisitRef.current) {
      lastVisitRef.current = null;
      remember('today-last-open', null);
    }
    const returnedAt = sanitizeLastOpenedAt(remembered('today-reentry-start'));
    if (returnedAt && Date.now() - Date.parse(returnedAt) < 7 * 86_400_000) params.set('reentryWeek', '1');
    if (probeOptIn) params.set('probe', '1');
    if (reducedPressure) params.set('reducedPressure', '1');
    if (normalIntensity) params.set('intensity', 'normal');
    if (new URLSearchParams(location.search).get('debugPack') === '1') params.set('debugPack', '1');

    const applyOfflineCache = (cached: CachedTodayPlan | null) => {
      setPlan(cached?.plan ?? null);
      setCachedSavedAt(cached?.savedAt ?? null);
      setOffline(true);
      setError('');
    };
    if (!navigator.onLine) {
      void readCachedTodayPlan().then(cached => {
        if (controller.signal.aborted) return;
        applyOfflineCache(cached);
        setLoading(false);
      });
      return () => controller.abort();
    }
    setLoading(true);
    setError('');
    void fetchTodayPlanWithRecovery(params, controller.signal, () => { lastVisitRef.current = null; })
      .then(value => {
        if (controller.signal.aborted) return;
        if (!isValidTodayPlan(value)) throw new Error('今日安排回执不完整。');
        const normalized: TodayPlanV2 = {
          ...value,
          actions: Array.isArray(value.actions) ? value.actions : [],
          budgetMinutes: readNumber(value.budgetMinutes) ?? 0,
          budgetBasis: typeof value.budgetBasis === 'string' ? value.budgetBasis : '',
        };
        setOffline(false);
        setCachedSavedAt(null);
        setPlan(normalized);
        const watermark = observedDeletionWatermark();
        const { firstLessonReview: _liveOnly, recoveryRhythm: _recoveryRhythm, ...cachedPlan } = normalized;
        if (cachedPlan.examTaper) cachedPlan.examTaper = { ...cachedPlan.examTaper, pocketNotes: [] };
        void writeGuardedValue<CachedTodayPlan>(TODAY_PLAN_CACHE_KEY, {
          plan: cachedPlan, savedAt: new Date().toISOString(), deletionWatermark: watermark,
        }, watermark).catch(() => {});
        if (typeof value.openedAt === 'string') {
          if (value.reentryPlan?.triggered && !params.has('reentryWeek')) remember('today-reentry-start', value.openedAt);
          remember('today-last-open', value.openedAt);
        }
      })
      .catch(async failure => {
        if (controller.signal.aborted) return;
        const cached = !navigator.onLine || !(failure instanceof ApiError) ? await readCachedTodayPlan() : null;
        if (controller.signal.aborted) return;
        if (cached) {
          applyOfflineCache(cached);
          return;
        }
        setPlan(null);
        setCachedSavedAt(null);
        setOffline(failure instanceof TypeError || !navigator.onLine);
        setError(failure instanceof ApiError && failure.status !== 404 ? failure.message : '暂时读不到今天的安排。');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [mode, duration, probeOptIn, reloadTick, timeZone, reducedPressure, localDay, normalIntensity]);

  return { plan, error, offline, cachedSavedAt, loading, activeRoom, reload, evening: hour >= 22 || hour < 6 };
}
