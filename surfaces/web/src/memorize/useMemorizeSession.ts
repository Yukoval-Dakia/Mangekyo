import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
   incorrect/revealed 队尾复检一次；上报串行链避免乱序，失败聚合提示。内部状态走 ref，回调引用稳定。 */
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
  const failedReports = useRef<Parameters<typeof postVocabEncounter>[0][]>([]);

  const enqueueEncounter = useCallback((payload: Parameters<typeof postVocabEncounter>[0]) => {
    chain.current = chain.current.then(() => postVocabEncounter(payload)).catch(() => {
      failedReports.current.push(payload);
      setReportError('这次作答没能记录。网络恢复后可点击重试保存，或重新打开本组继续。');
    });
    void chain.current.catch(() => {});
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoad({ state: 'loading' });
    setInternal({ cards: [], progress: new Map(), index: 0, done: false });
    setReportError('');
    failedReports.current = [];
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
    const day = dayRef.current;
    enqueueEncounter({
      key: current.key, lang: current.lang, day, ...(current.deckId ? { deckId: current.deckId } : {}),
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
    const queued = failedReports.current.splice(0);
    setReportError('');
    for (const payload of queued) enqueueEncounter(payload);
  }, [enqueueEncounter]);
  const reload = useCallback(() => setReloadTick(tick => tick + 1), []);

  const card = internal.cards[internal.index];
  return useMemo(() => ({
    load, card, cards: internal.cards, index: internal.index, progress: internal.progress, done: internal.done,
    total: internal.cards.length, day, source, reportError,
    settle, useHint, retryReports, reload,
  }), [load, card, internal, day, source, reportError, settle, useHint, retryReports, reload]);
}
