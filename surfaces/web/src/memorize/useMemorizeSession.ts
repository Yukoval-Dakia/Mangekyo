import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, submissionId } from '../api';
import { enqueue, synchronizeQueue, type VocabEncounterPayload } from '../offline/offline-outbox';
import { fetchMemorizeSession, postVocabEncounter, type MemorizeOutcome, type SessionCard } from './api';
import { advanceQueue, markHint, type CardProgress } from './session-model';

export type SessionLoad = { readonly state: 'loading' } | { readonly state: 'error' } | { readonly state: 'ready' };

type Internal = {
  cards: readonly SessionCard[];
  progress: ReadonlyMap<string, CardProgress>;
  index: number;
  done: boolean;
};

/* 会话状态机：拉队列 → 逐题推进 → 客观作答即上报 encounter（performance.now 实测 latency）；
   incorrect/revealed 队尾复检一次；离线或网络/5xx 失败写入单一 IndexedDB offline-outbox，刷新不丢记录。 */
export function useMemorizeSession(plan: string | undefined, deck: string | undefined) {
  const [internal, setInternal] = useState<Internal>({ cards: [], progress: new Map(), index: 0, done: false });
  const [day, setDay] = useState('');
  const [source, setSource] = useState<{ readonly kind: string; readonly label: string }>();
  const [load, setLoad] = useState<SessionLoad>({ state: 'loading' });
  const [reportError, setReportError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const stateRef = useRef(internal);
  stateRef.current = internal;
  const dayRef = useRef(day);
  dayRef.current = day;
  const shownAt = useRef(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());

  const enqueueEncounter = useCallback((payload: VocabEncounterPayload) => {
    const id = submissionId();
    chain.current = chain.current.then(async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await enqueue({ kind: 'memorize-encounter', id, payload });
        setReportError('当前离线，本次作答已暂存本机待发队列，刷新不会丢失；连网后会自动同步。');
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

  useEffect(() => {
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      void synchronizeQueue().catch(() => {});
    }
    const controller = new AbortController();
    setLoad({ state: 'loading' });
    setInternal({ cards: [], progress: new Map(), index: 0, done: false });
    setReportError('');
    void fetchMemorizeSession({ ...(plan ? { plan } : {}), ...(deck ? { deck } : {}) }, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setInternal({ cards: value.cards, progress: new Map(), index: 0, done: value.cards.length === 0 });
      setDay(value.day);
      setSource(value.source);
      setLoad({ state: 'ready' });
      shownAt.current = performance.now();
    }, () => { if (!controller.signal.aborted) setLoad({ state: 'error' }); });
    return () => controller.abort();
  }, [plan, deck, reloadTick]);

  const settle = useCallback((outcome: MemorizeOutcome) => {
    const state = stateRef.current;
    const current = state.cards[state.index];
    if (!current || state.done) return;
    const entry = state.progress.get(current.key);
    const latency = performance.now() - shownAt.current;
    const hintUsed = entry?.hintUsed ?? false;
    const currentDay = dayRef.current;
    enqueueEncounter({
      key: current.key, lang: current.lang, day: currentDay, ...(current.deckId ? { deckId: current.deckId } : {}),
      signal: { outcome, hintUsed, latencyMs: Math.min(30000, Math.round(latency)), taskMode: current.mode, sourceOrigin: current.origin },
    });
    const advanced = advanceQueue(state.cards, state.progress, state.index, outcome);
    const merged = new Map(advanced.progress);
    const prior = merged.get(current.key);
    if (prior) merged.set(current.key, { ...prior, hintUsed });
    shownAt.current = performance.now();
    setInternal({
      cards: advanced.cards,
      progress: merged,
      index: advanced.next ?? state.index,
      done: advanced.next === null,
    });
  }, [enqueueEncounter]);

  const useHint = useCallback(() => {
    const state = stateRef.current;
    const current = state.cards[state.index];
    if (!current) return;
    setInternal({ ...state, progress: markHint(state.progress, current) });
  }, []);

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
  return useMemo(() => ({
    load, card, cards: internal.cards, index: internal.index, progress: internal.progress, done: internal.done,
    total: internal.cards.length, day, source, reportError,
    settle, useHint, retryReports, reload,
  }), [load, card, internal, day, source, reportError, settle, useHint, retryReports, reload]);
}
