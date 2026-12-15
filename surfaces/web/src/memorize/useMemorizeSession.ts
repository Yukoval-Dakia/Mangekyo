import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, submissionId } from '../api';
import { observedDeletionWatermark } from '../deletion-watermark';
import { deleteGuardedValue, readGuardedValue, withClientLock, writeGuardedValue } from '../offline/client-store';
import { enqueue, pendingCount, synchronizeQueue, type VocabEncounterPayload } from '../offline/offline-outbox';
import { fetchMemorizeSession, postVocabEncounter, type CompressionReceiptView, type MemorizeOutcome } from './api';
import {
  advanceQueue, deserializeSessionSnapshot, effectiveMode, markHint, memorizeSessionSnapshotKey,
  resolveMemorizeStoppingLine, resumeSession, serializeSessionSnapshot, type DeserializedSession,
} from './session-model';

export type SessionLoad = { readonly state: 'loading' } | { readonly state: 'error' } | { readonly state: 'ready' };
const EMPTY: DeserializedSession = { cards: [], progress: new Map(), index: 0, done: false, day: '', recentAttempts: [] };
const withIdb = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
  if (typeof indexedDB === 'undefined') return fallback;
  try {
    return await fn();
  } catch {
    return fallback;
  }
};

type EncounterReport = VocabEncounterPayload & { readonly conceptId?: string; readonly dripId?: string };

const measureAnswer = (outcome: MemorizeOutcome, shownAt: number) => ({
  outcome, latencyMs: Math.min(30000, Math.round(performance.now() - shownAt)),
});

export function useMemorizeSession(plan: string | undefined, deck: string | undefined) {
  const snapshotKey = memorizeSessionSnapshotKey(plan, deck);
  const [state, renderState] = useState<DeserializedSession>(EMPTY);
  const [load, setLoad] = useState<SessionLoad>({ state: 'loading' });
  const [reportError, setReportError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [compressionReceipt, setCompressionReceipt] = useState<CompressionReceiptView>();
  const [compressionFallback, setCompressionFallback] = useState<string>();
  const sessionId = useRef(0);
  const stateRef = useRef(state);
  const setState = useCallback((next: DeserializedSession) => {
    stateRef.current = next;
    renderState(next);
  }, []);
  const shownAt = useRef(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());

  const generation = useRef('');
  const saveSnapshot = useCallback(
    (next: DeserializedSession) => {
      const watermark = generation.current;
      const clear = next.done && (typeof navigator === 'undefined' || navigator.onLine);
      void withIdb(() => withClientLock(snapshotKey, async () => {
        if (watermark !== observedDeletionWatermark()) return;
        if (clear) await deleteGuardedValue(snapshotKey);
        else if (next.day && next.cards.length) await writeGuardedValue(snapshotKey, serializeSessionSnapshot(next), watermark);
      }), undefined);
    },
    [snapshotKey],
  );

  const enqueueEncounter = useCallback((payload: EncounterReport) => {
    const active = sessionId.current;
    const id = submissionId();
    chain.current = chain.current
      .then(async () => {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          await enqueue({ kind: 'memorize-encounter', id, payload });
          setReportError('当前离线，本次作答已暂存本机，刷新不会丢失；本地记忆曲线将在连网后自动同步。');
          return;
        }
        try {
          const result = await postVocabEncounter(payload, id);
          if (active !== sessionId.current) return;
          if (result?.compressionReceipt || result?.compressionFallback) {
            setCompressionReceipt(result.compressionReceipt);
            setCompressionFallback(result.compressionFallback?.fallbackReason);
          }
        } catch (f) {
          if (f instanceof ApiError && f.status >= 400 && f.status < 500) {
            setReportError(f.message || '这次作答未能记入，请核对最新记录。');
            return;
          }
          await enqueue({ kind: 'memorize-encounter', id, payload });
          setReportError('这次作答已存入本机待发队列，刷新不会丢失；连网后会自动同步，也可点击重试保存。');
        }
      })
      .catch(() => setReportError('这次作答未能暂存，请检查浏览器存储权限后重试。'));
    void chain.current.catch(() => {});
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () =>
      void synchronizeQueue().then(
        r => {
          if (r.reason) setReportError(r.reason);
          else if (r.sent > 0) setReportError('');
        },
        () => {},
      );
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoad({ state: 'loading' });
    sessionId.current += 1;
    generation.current = observedDeletionWatermark();
    setCompressionReceipt(undefined);
    setCompressionFallback(undefined);
    setState(EMPTY);
    setReportError('');
    const apply = (next: DeserializedSession) => {
      setState(next);
      setLoad({ state: 'ready' });
      shownAt.current = performance.now();
    };
    const readSnapshot = () => withIdb(() => withClientLock(snapshotKey, async () => {
      if (ctrl.signal.aborted || generation.current !== observedDeletionWatermark()) return null;
      const saved = deserializeSessionSnapshot(await readGuardedValue(snapshotKey, generation.current));
      return generation.current === observedDeletionWatermark() ? saved : null;
    }), null);
    const hydrate = async () => {
      const saved = await readSnapshot();
      if (ctrl.signal.aborted || !saved) return false;
      apply(saved);
      const queued = await pendingCount().catch(() => 0);
      if (queued > 0) setReportError(`已从本机恢复当前进度（${queued} 条作答待连网同步）。`);
      return true;
    };
    void (async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        if (!(await hydrate()) && !ctrl.signal.aborted) setLoad({ state: 'error' });
        return;
      }
      await synchronizeQueue().catch(() => {});
      if (ctrl.signal.aborted) return;
      generation.current = observedDeletionWatermark();
      try {
        const value = await fetchMemorizeSession({ ...(plan ? { plan } : {}), ...(deck ? { deck } : {}) }, ctrl.signal);
        if (ctrl.signal.aborted) return;
        const fresh: DeserializedSession = {
          cards: value.cards,
          progress: new Map(),
          index: 0,
          done: !value.cards.length,
          day: value.day,
          source: value.source,
          ...(value.stoppingSignal ? { stoppingSignal: value.stoppingSignal } : {}),
          recentAttempts: [],
        };
        const next = resumeSession(fresh, await readSnapshot());
        if (ctrl.signal.aborted) return;
        if (generation.current !== observedDeletionWatermark()) return setLoad({ state: 'error' });
        apply(next);
        saveSnapshot(next);
      } catch (error) {
        if (ctrl.signal.aborted) return;
        const denied = error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
        if (denied || !(await hydrate())) {
          if (!ctrl.signal.aborted) setLoad({ state: 'error' });
        }
      }
    })();
    return () => ctrl.abort();
  }, [plan, deck, reloadTick, snapshotKey, saveSnapshot, setState]);

  // 回队后下标可能不变，旧卡的延时回调必须同时核对队列身份。
  const currentTurn = useCallback(() => {
    const cur = stateRef.current;
    if (cur.done || cur.cards !== state.cards || cur.index !== state.index) return;
    if (generation.current === observedDeletionWatermark()) return cur;
    setLoad({ state: 'error' });
    return undefined;
  }, [state.cards, state.index]);

  const judge = useCallback((outcome: MemorizeOutcome) => {
    const cur = currentTurn();
    const card = cur?.cards[cur.index];
    if (!cur || !card) return;
    const prior = cur.progress.get(card.key);
    if (prior?.pending) return;
    const progress = new Map(cur.progress).set(card.key, {
      ...(prior ?? { hintUsed: false, requeued: false }), pending: measureAnswer(outcome, shownAt.current),
    });
    const next = { ...cur, progress };
    setState(next);
    saveSnapshot(next);
  }, [currentTurn, saveSnapshot, setState]);

  const settle = useCallback(
    (outcome: MemorizeOutcome) => {
      const cur = currentTurn();
      const current = cur?.cards[cur.index];
      if (!cur || !current) return;
      const prior = cur.progress.get(current.key);
      const first = prior?.pending ?? measureAnswer(outcome, shownAt.current);
      const advanced = advanceQueue(cur.cards, cur.progress, cur.index, first.outcome);
      shownAt.current = performance.now();
      const next: DeserializedSession = {
        ...cur,
        cards: advanced.cards,
        progress: advanced.progress,
        index: advanced.next ?? cur.index,
        done: advanced.next === null,
        // 巩固也影响休息建议，只有首轮产生学习记录。
        recentAttempts: [
          ...cur.recentAttempts, { correct: first.outcome === 'correct', latencyMs: first.latencyMs },
        ].slice(-8),
      };
      setState(next);
      if (!prior?.requeued) {
        enqueueEncounter({
          key: current.key,
          lang: current.lang,
          day: cur.day,
          ...(current.deckId ? { deckId: current.deckId } : {}),
          ...(current.conceptId ? { conceptId: current.conceptId } : {}),
          ...(current.dripId ? { dripId: current.dripId } : {}),
          signal: {
            outcome: first.outcome, latencyMs: first.latencyMs, hintUsed: prior?.hintUsed ?? false,
            taskMode: effectiveMode(current), sourceOrigin: current.origin,
          },
        });
      }
      saveSnapshot(next);
    },
    [currentTurn, enqueueEncounter, saveSnapshot, setState],
  );

  const useHint = useCallback(() => {
    const cur = currentTurn();
    const current = cur?.cards[cur.index];
    if (!cur || !current || cur.progress.get(current.key)?.pending) return;
    const next: DeserializedSession = { ...cur, progress: markHint(cur.progress, current) };
    setState(next);
    saveSnapshot(next);
  }, [currentTurn, saveSnapshot, setState]);

  const retryReports = useCallback(() => {
    setReportError('');
    void synchronizeQueue().then(
      r => {
        if (r.reason) setReportError(r.reason);
      },
      () => setReportError('暂时无法同步，作答仍保留在本机待发队列中。'),
    );
  }, []);
  const reload = useCallback(() => setReloadTick(t => t + 1), []);
  const card = state.cards[state.index];
  const stoppingLine = useMemo(
    () => resolveMemorizeStoppingLine(state.stoppingSignal, state.recentAttempts),
    [state.stoppingSignal, state.recentAttempts],
  );

  return useMemo(
    () => ({
      load,
      card,
      cards: state.cards,
      index: state.index,
      progress: state.progress,
      done: state.done,
      total: state.cards.length,
      day: state.day,
      source: state.source,
      reportError,
      stoppingLine,
      compressionReceipt,
      compressionFallback,
      judge,
      settle,
      useHint,
      retryReports,
      reload,
    }),
    [load, card, state, reportError, stoppingLine, compressionReceipt, compressionFallback, judge, settle, useHint, retryReports, reload],
  );
}
