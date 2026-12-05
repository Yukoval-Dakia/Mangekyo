import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, submissionId } from '../api';
import { deleteGuardedValue, readGuardedValue, writeGuardedValue } from '../offline/client-store';
import { enqueue, pendingCount, synchronizeQueue, type VocabEncounterPayload } from '../offline/offline-outbox';
import { fetchMemorizeSession, postVocabEncounter, type MemorizeOutcome, type MemorizeStoppingSignal, type SessionCard } from './api';
import {
  advanceQueue, deserializeSessionSnapshot, markHint, memorizeSessionSnapshotKey,
  resolveMemorizeStoppingLine, serializeSessionSnapshot,
  type CardProgress, type SessionAttemptTelemetry,
} from './session-model';

export type SessionLoad = { readonly state: 'loading' } | { readonly state: 'error' } | { readonly state: 'ready' };

type Internal = {
  cards: readonly SessionCard[];
  progress: ReadonlyMap<string, CardProgress>;
  index: number;
  done: boolean;
  recentAttempts: readonly SessionAttemptTelemetry[];
};

async function readSessionSnapshot(key: string) {
  try {
    if (typeof indexedDB !== 'undefined') {
      const fromIdb = await readGuardedValue(key);
      const parsed = deserializeSessionSnapshot(fromIdb);
      if (parsed) return parsed;
    }
  } catch { /* fall through to localStorage */ }
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    return raw ? deserializeSessionSnapshot(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

async function persistSessionSnapshot(key: string, snapshot: ReturnType<typeof serializeSessionSnapshot>) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, JSON.stringify(snapshot));
  } catch { /* ignore restricted storage */ }
  try {
    if (typeof indexedDB !== 'undefined') await writeGuardedValue(key, snapshot);
  } catch { /* ignore IDB write error */ }
}

async function clearSessionSnapshot(key: string) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
  } catch { /* ignore */ }
  try {
    if (typeof indexedDB !== 'undefined') await deleteGuardedValue(key);
  } catch { /* ignore */ }
}

/* 会话状态机：拉队列 → 逐题推进 → 客观作答即上报 encounter（performance.now 实测 latency）；
   incorrect/revealed 队尾复检一次；离线期间将当前进度快照写入 mangekyo-client-v1 kv + 待发 encounter 写入单一 IndexedDB offline-outbox，
   离线刷新 0 丢失并保留队列位置，连网监听 online 自动重放并由服务端 cognition@6.1 权威重算。 */
export function useMemorizeSession(plan: string | undefined, deck: string | undefined) {
  const snapshotKey = memorizeSessionSnapshotKey(plan, deck);
  const [internal, setInternal] = useState<Internal>({ cards: [], progress: new Map(), index: 0, done: false, recentAttempts: [] });
  const [day, setDay] = useState('');
  const [source, setSource] = useState<{ readonly kind: string; readonly label: string }>();
  const [stoppingSignal, setStoppingSignal] = useState<MemorizeStoppingSignal>();
  const [load, setLoad] = useState<SessionLoad>({ state: 'loading' });
  const [reportError, setReportError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const stateRef = useRef(internal);
  stateRef.current = internal;
  const dayRef = useRef(day);
  dayRef.current = day;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const stoppingRef = useRef(stoppingSignal);
  stoppingRef.current = stoppingSignal;
  const shownAt = useRef(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());

  const saveSnapshot = useCallback((next: Internal, nextDay: string, nextSource?: { readonly kind: string; readonly label: string }, nextStop?: MemorizeStoppingSignal) => {
    if (!nextDay || next.cards.length === 0) return;
    void persistSessionSnapshot(snapshotKey, serializeSessionSnapshot({
      cards: next.cards,
      progress: next.progress,
      index: next.index,
      done: next.done,
      day: nextDay,
      ...(nextSource ? { source: nextSource } : {}),
      ...(nextStop ? { stoppingSignal: nextStop } : {}),
      recentAttempts: next.recentAttempts,
    }));
  }, [snapshotKey]);

  const enqueueEncounter = useCallback((payload: VocabEncounterPayload) => {
    const id = submissionId();
    chain.current = chain.current.then(async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await enqueue({ kind: 'memorize-encounter', id, payload });
        setReportError('当前离线，本次作答已暂存本机待发队列，刷新不会丢失；连网后会自动同步并由 cognition@6.1 重算。');
        return;
      }
      try {
        await postVocabEncounter(payload, id);
      } catch (failure) {
        if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) {
          setReportError(failure.message || '这次作答未能记入，请核对最新记录。');
          return;
        }
        await enqueue({ kind: 'memorize-encounter', id, payload });
        setReportError('这次作答已存入本机待发队列，刷新不会丢失；连网后会自动同步，也可点击重试保存。');
      }
    }).catch(() => {
      setReportError('这次作答未能暂存，请检查浏览器存储权限后重试。');
    });
    void chain.current.catch(() => {});
  }, []);

  // Reconnect auto-replay: flush offline-outbox -> authoritative server cognition@6.1 recomputation
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => {
      void synchronizeQueue().then(result => {
        if (result.reason) setReportError(result.reason);
        else if (result.sent > 0) setReportError('');
      }, () => {});
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoad({ state: 'loading' });
    setInternal({ cards: [], progress: new Map(), index: 0, done: false, recentAttempts: [] });
    setReportError('');

    const hydrateFromSnapshot = async () => {
      const saved = await readSessionSnapshot(snapshotKey);
      if (controller.signal.aborted || !saved) return false;
      setInternal({
        cards: saved.cards,
        progress: saved.progress,
        index: saved.index,
        done: saved.done,
        recentAttempts: saved.recentAttempts,
      });
      setDay(saved.day);
      setSource(saved.source);
      setStoppingSignal(saved.stoppingSignal);
      setLoad({ state: 'ready' });
      shownAt.current = performance.now();
      const queued = await pendingCount().catch(() => 0);
      if (queued > 0) {
        setReportError(`已从本机恢复当前进度（${queued} 条作答待连网同步）。`);
      }
      return true;
    };

    const boot = async () => {
      const offline = typeof navigator !== 'undefined' && !navigator.onLine;
      if (offline) {
        if (await hydrateFromSnapshot()) return;
        if (!controller.signal.aborted) setLoad({ state: 'error' });
        return;
      }
      // Replay any offline-queued encounters BEFORE fetching the fresh cognition@6.1 session
      await synchronizeQueue().catch(() => {});
      try {
        const value = await fetchMemorizeSession({ ...(plan ? { plan } : {}), ...(deck ? { deck } : {}) }, controller.signal);
        if (controller.signal.aborted) return;
        const fresh: Internal = { cards: value.cards, progress: new Map(), index: 0, done: value.cards.length === 0, recentAttempts: [] };
        setInternal(fresh);
        setDay(value.day);
        setSource(value.source);
        setStoppingSignal(value.stoppingSignal);
        setLoad({ state: 'ready' });
        shownAt.current = performance.now();
        saveSnapshot(fresh, value.day, value.source, value.stoppingSignal);
      } catch {
        if (controller.signal.aborted) return;
        if (await hydrateFromSnapshot()) return;
        setLoad({ state: 'error' });
      }
    };

    void boot();
    return () => controller.abort();
  }, [plan, deck, reloadTick, snapshotKey, saveSnapshot]);

  const settle = useCallback((outcome: MemorizeOutcome) => {
    const state = stateRef.current;
    const current = state.cards[state.index];
    if (!current || state.done) return;
    const entry = state.progress.get(current.key);
    const latency = Math.min(30000, Math.round(performance.now() - shownAt.current));
    const hintUsed = entry?.hintUsed ?? false;
    const currentDay = dayRef.current;
    enqueueEncounter({
      key: current.key, lang: current.lang, day: currentDay, ...(current.deckId ? { deckId: current.deckId } : {}),
      signal: { outcome, hintUsed, latencyMs: latency, taskMode: current.mode, sourceOrigin: current.origin },
    });
    const advanced = advanceQueue(state.cards, state.progress, state.index, outcome);
    const merged = new Map(advanced.progress);
    const prior = merged.get(current.key);
    if (prior) merged.set(current.key, { ...prior, hintUsed });
    const nextAttempts = [...state.recentAttempts, { correct: outcome === 'correct', latencyMs: latency }].slice(-8);
    shownAt.current = performance.now();
    const nextInternal: Internal = {
      cards: advanced.cards,
      progress: merged,
      index: advanced.next ?? state.index,
      done: advanced.next === null,
      recentAttempts: nextAttempts,
    };
    setInternal(nextInternal);
    if (nextInternal.done && (typeof navigator === 'undefined' || navigator.onLine)) {
      void clearSessionSnapshot(snapshotKey);
    } else {
      saveSnapshot(nextInternal, currentDay, sourceRef.current, stoppingRef.current);
    }
  }, [enqueueEncounter, saveSnapshot, snapshotKey]);

  const useHint = useCallback(() => {
    const state = stateRef.current;
    const current = state.cards[state.index];
    if (!current) return;
    const nextInternal: Internal = { ...state, progress: markHint(state.progress, current) };
    setInternal(nextInternal);
    saveSnapshot(nextInternal, dayRef.current, sourceRef.current, stoppingRef.current);
  }, [saveSnapshot]);

  const retryReports = useCallback(() => {
    setReportError('');
    void synchronizeQueue().then(result => {
      if (result.reason) setReportError(result.reason);
    }, () => {
      setReportError('暂时无法同步，作答仍保留在本机待发队列中。');
    });
  }, []);
  const reload = useCallback(() => setReloadTick(tick => tick + 1), []);

  const card = internal.cards[internal.index];
  const stoppingLine = useMemo(
    () => resolveMemorizeStoppingLine(stoppingSignal, internal.recentAttempts),
    [stoppingSignal, internal.recentAttempts],
  );
  return useMemo(() => ({
    load, card, cards: internal.cards, index: internal.index, progress: internal.progress, done: internal.done,
    total: internal.cards.length, day, source, reportError, stoppingLine,
    settle, useHint, retryReports, reload,
  }), [load, card, internal, day, source, reportError, stoppingLine, settle, useHint, retryReports, reload]);
}
