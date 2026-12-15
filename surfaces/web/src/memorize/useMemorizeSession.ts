import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, AUTH_RESTORED_EVENT, requestId } from '../api';
import { observedDeletionWatermark, recordNewSubmission, subscribeDeletionWatermark } from '../deletion-watermark';
import { deleteGuardedValue, readGuardedValue, subscribeQueueChanged, withClientLock, writeGuardedValue } from '../offline/client-store';
import {
  isEncounterStatus, isSettled, needsQueueCheck, updateReport, type EncounterEvent, type EncounterReport,
} from '../offline/encounter-receipts';
import { reconcileReports, sendEncounter, type EncounterPayload } from './encounters';
import { synchronizeQueue } from '../offline/offline-outbox';
import { fetchMemorizeSession, type CompressionReceiptView, type MemorizeOutcome } from './api';
import {
  advanceQueue, deserializeSessionSnapshot, effectiveMode, markHint, memorizeSessionSnapshotKey,
  resolveMemorizeStoppingLine, resumeSession, serializeSessionSnapshot, type DeserializedSession,
} from './session-model';

export type SessionLoad = { readonly state: 'loading' | 'error' | 'expired' | 'ready' };
const EMPTY: DeserializedSession = { cards: [], progress: new Map(), index: 0, done: false, day: '', recentAttempts: [] };
const withIdb = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
  if (typeof indexedDB === 'undefined') return fallback;
  try {
    return await fn();
  } catch {
    return fallback;
  }
};

const measureAnswer = (outcome: MemorizeOutcome, shownAt: number) => ({
  outcome, latencyMs: Math.min(30000, Math.round(performance.now() - shownAt)),
});

export function useMemorizeSession(plan: string | undefined, deck: string | undefined) {
  const snapshotKey = memorizeSessionSnapshotKey(plan, deck);
  const [state, renderState] = useState<DeserializedSession>(EMPTY);
  const [load, setLoad] = useState<SessionLoad>({ state: 'loading' });
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const [retrying, setRetrying] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [compressionReceipt, setCompressionReceipt] = useState<CompressionReceiptView>();
  const [compressionFallback, setCompressionFallback] = useState<string>();
  const sessionId = useRef(0);
  const retrySession = useRef<number | undefined>(undefined);
  const stateRef = useRef(state);
  const setState = useCallback((next: DeserializedSession) => {
    stateRef.current = next;
    renderState(next);
  }, []);
  const shownAt = useRef(0);
  const chain = useRef(Promise.resolve());

  const generation = useRef('');
  const saveSnapshot = useCallback(
    (next: DeserializedSession) => {
      const watermark = generation.current;
      const reports = next.reports ?? [];
      if (reports.length && history.state?.memorizeFirstRequest !== reports[0]?.id) {
        // 只在当前历史记录刷新时恢复完成页。重新从今天或材料进入仍可开始新的一组。
        try { history.replaceState({ ...history.state, memorizeFirstRequest: reports[0]?.id }, ''); } catch { /* 无历史记录 */ }
      }
      void withIdb(() => withClientLock(snapshotKey, async () => {
        if (watermark !== observedDeletionWatermark()) return;
        if (!next.day || (!next.cards.length && !reports.length)) return deleteGuardedValue(snapshotKey);
        // 与迟到的在线回执和跨页重放共用快照锁。完成后只保留回执元数据。
        const saved = reports.length ? deserializeSessionSnapshot(await readGuardedValue(snapshotKey, watermark)) : null;
        const prior = new Map(saved?.reports?.map(r => [r.id, r]));
        const snapshot = serializeSessionSnapshot({
          ...(next.done ? { ...EMPTY, done: true, day: next.day } : next),
          reports: reports.map(report => {
            const savedReport = prior.get(report.id);
            // 上次本机写入失败时，允许页面已拿到的明确结果修复旧的在途状态。
            if (!savedReport || (isSettled(report.status) && !isSettled(savedReport.status))) return report;
            return savedReport;
          }),
        });
        if (watermark === observedDeletionWatermark()) await writeGuardedValue(snapshotKey, snapshot, watermark);
      }), undefined);
    },
    [snapshotKey],
  );

  const enqueueEncounter = useCallback((payload: EncounterPayload): EncounterReport => {
    const active = sessionId.current;
    const deletionWatermark = generation.current;
    const id = requestId();
    try {
      recordNewSubmission(id);
    } catch {
      return { id, status: 'unsaved' };
    }
    chain.current = chain.current.then(async () => {
      const result = await sendEncounter({ id, payload, snapshotKey, deletionWatermark });
      if (active !== sessionId.current || deletionWatermark !== observedDeletionWatermark()) return;
      if (result?.compressionReceipt || result?.compressionFallback) {
        setCompressionReceipt(result.compressionReceipt);
        setCompressionFallback(result.compressionFallback?.fallbackReason);
      }
    });
    return { id, status: 'sending' };
  }, [snapshotKey]);

  const reconcile = useCallback(async () => {
    const reports = stateRef.current.reports;
    if (!reports?.some(r => needsQueueCheck(r.status))) return;
    const watermark = generation.current;
    const checked = await reconcileReports(reports, watermark);
    // 不支持跨页广播时只收到失效信号。缺行不能证明成功，须查同一请求在本代快照中的回执。
    if (checked.some(r => r.status === 'missing') && watermark === observedDeletionWatermark()) {
      const saved = await withIdb(() => readGuardedValue(snapshotKey, watermark), null);
      const receipts = deserializeSessionSnapshot(saved)?.reports;
      for (const [i, report] of checked.entries()) {
        if (report.status !== 'missing') continue;
        const receipt = receipts?.find(r => r.id === report.id);
        if (receipt && ['confirmed', 'rejected', 'expired', 'discarded'].includes(receipt.status)) checked[i] = receipt;
      }
    }
    if (watermark !== observedDeletionWatermark() || reports !== stateRef.current.reports) return;
    if (checked.some((r, i) => r !== reports[i])) setState({ ...stateRef.current, reports: checked });
  }, [setState, snapshotKey]);

  const expireSession = useCallback(() => {
    setCompressionReceipt(undefined);
    setCompressionFallback(undefined);
    const cur = stateRef.current;
    // 已收到的回执仍代表当次结果，过期后只保留摘要，不再展示旧题或重发。
    const reports = cur.reports?.map(report =>
      isSettled(report.status) ? report : { ...report, status: 'expired' as const });
    setState({ ...EMPTY, done: cur.done, reports: reports ?? [] });
    if (!cur.done) setLoad({ state: 'expired' });
  }, [setState]);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoad({ state: 'loading' });
    sessionId.current += 1;
    chain.current = Promise.resolve();
    setRetrying(false);
    generation.current = observedDeletionWatermark();
    setCompressionReceipt(undefined);
    setCompressionFallback(undefined);
    setState(EMPTY);
    const unsubscribe = subscribeQueueChanged(detail => {
      const event = detail as EncounterEvent | null;
      const cur = stateRef.current;
      if (event?.commandKind !== 'memorize-encounter') return void reconcile();
      if ((event.kind !== 'reported' && event.kind !== 'replayed') || !isEncounterStatus(event.status)) return;
      if (event.deletionWatermark !== generation.current || generation.current !== observedDeletionWatermark()) return;
      if (!cur.reports?.some(r => r.id === event.requestId)) return;
      setState({ ...cur, reports: updateReport(cur.reports, event.requestId, event.status) });
    });
    const stopWatermark = subscribeDeletionWatermark(() => {
      if (stateRef.current.day && generation.current !== observedDeletionWatermark()) expireSession();
    });
    const sync = () => {
      setOnline(navigator.onLine);
      if (navigator.onLine) void synchronizeQueue().catch(() => {}).then(reconcile);
    };
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    window.addEventListener(AUTH_RESTORED_EVENT, sync);
    const apply = (next: DeserializedSession) => {
      setState(next);
      setLoad({ state: 'ready' });
      shownAt.current = performance.now();
    };
    const readSnapshot = () => withIdb(() => withClientLock(snapshotKey, async () => {
      if (ctrl.signal.aborted || generation.current !== observedDeletionWatermark()) return null;
      let saved = deserializeSessionSnapshot(await readGuardedValue(snapshotKey, generation.current));
      if (saved?.reports?.length) {
        if (saved.done && (reloadTick || history.state?.memorizeFirstRequest !== saved.reports[0]?.id)) return null;
        saved = { ...saved, reports: await reconcileReports(saved.reports, generation.current, true) };
      }
      return generation.current === observedDeletionWatermark() ? saved : null;
    }), null);
    const hydrate = async () => {
      const saved = await readSnapshot();
      if (ctrl.signal.aborted || !saved) return false;
      apply(saved);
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
        const saved = await readSnapshot();
        let next = resumeSession(fresh, saved);
        if (saved?.reports?.length && saved.day === fresh.day && history.state?.memorizeFirstRequest === saved.reports[0]?.id) {
          // 已经记入的卡可能从今天的队列消失，仍保留本次打开的请求归属。
          next = saved.done ? saved : { ...next, reports: saved.reports };
        }
        if (ctrl.signal.aborted) return;
        if (generation.current !== observedDeletionWatermark()) return expireSession();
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
    return () => {
      ctrl.abort();
      unsubscribe();
      stopWatermark();
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
      window.removeEventListener(AUTH_RESTORED_EVENT, sync);
    };
  }, [plan, deck, reloadTick, snapshotKey, saveSnapshot, setState, reconcile, expireSession]);

  // 回队后下标可能不变，旧卡的延时回调必须同时核对队列身份。
  const currentTurn = useCallback(() => {
    const cur = stateRef.current;
    if (cur.done || cur.cards !== state.cards || cur.index !== state.index) return;
    if (generation.current === observedDeletionWatermark()) return cur;
    expireSession();
    return undefined;
  }, [state.cards, state.index, expireSession]);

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
      let updated = next;
      if (!prior?.requeued) {
        const report = enqueueEncounter({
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
        updated = { ...next, reports: [...(cur.reports ?? []), report] };
      }
      setState(updated);
      saveSnapshot(updated);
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

  const retryReports = useCallback(async () => {
    const active = sessionId.current;
    if (retrySession.current === active) return;
    retrySession.current = active;
    setRetrying(true);
    await reconcile();
    if (active !== sessionId.current) return;
    if (stateRef.current.reports?.some(r => r.status === 'queued')) {
      await synchronizeQueue().catch(() => {});
      await reconcile();
    }
    if (active === sessionId.current) {
      retrySession.current = undefined;
      setRetrying(false);
    }
  }, [reconcile]);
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
      reports: state.reports,
      online, retrying, recheck: reconcile,
      stoppingLine,
      compressionReceipt,
      compressionFallback,
      judge,
      settle,
      useHint,
      retryReports,
      reload,
    }),
    [
      load, card, state, online, retrying, reconcile, stoppingLine, compressionReceipt, compressionFallback,
      judge, settle, useHint, retryReports, reload,
    ],
  );
}
