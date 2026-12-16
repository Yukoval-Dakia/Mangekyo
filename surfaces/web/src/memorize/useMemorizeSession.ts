import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, AUTH_RESTORED_EVENT, requestId } from '../api';
import { observedDeletionWatermark, recordNewSubmission, subscribeDeletionWatermark } from '../deletion-watermark';
import { deleteGuardedValue, readGuardedValue, subscribeQueueChanged, withClientLock, writeGuardedValue } from '../offline/client-store';
import {
  isEncounterStatus, isSettled, needsQueueCheck, readResults, updateReport, type EncounterEvent, type EncounterReport,
} from '../offline/encounter-receipts';
import { reconcileReports, sendEncounter, type EncounterPayload } from './encounters';
import { synchronizeQueue } from '../offline/offline-outbox';
import { fetchMemorizeSession, type CompressionReceiptView, type MemorizeOutcome } from './api';
import {
  advanceQueue, deserializeSessionSnapshot, markHint, memorizeSessionSnapshotKey, reconcilePendingTask,
  resolveMemorizeStoppingLine, resolveTask, resumeSession, serializeSessionSnapshot, type DeserializedSession,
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

// 历史记录仅标明此页的请求归属。完成与否不能用来推断写入结果。
type SessionHistory = { snapshotKey: string; watermark: string; day: string; done: boolean; ids: string[] };
function pageRequests(snapshotKey: string, watermark: string) {
  const page: SessionHistory | undefined = history.state?.memorizePage;
  return page?.snapshotKey === snapshotKey && page.watermark === watermark && typeof page.day === 'string'
    && typeof page.done === 'boolean' && Array.isArray(page.ids) && page.ids.length && page.ids.every(id => typeof id === 'string')
    ? page : undefined;
}

function rememberPage(snapshotKey: string, watermark: string, next: DeserializedSession) {
  const reports = next.reports ?? [];
  const page = pageRequests(snapshotKey, watermark);
  if (!reports.length || (page?.day === next.day && page.done === next.done && page.ids.length === reports.length
    && reports.every((report, i) => report.id === page.ids[i]))) return;
  const memorizePage = { snapshotKey, watermark, day: next.day, done: next.done, ids: reports.map(r => r.id) };
  try {
    history.replaceState({ ...history.state, memorizeFirstRequest: reports[0]?.id, memorizePage }, '');
  } catch { /* 历史记录不可写时仍保留本页回执。 */ }
}

// 现场作答与恢复已判定的提交共用同一次推进。巩固也影响休息建议，只有首轮产生学习记录。
function advanceAttempt(cur: DeserializedSession, first: ReturnType<typeof measureAnswer>): DeserializedSession {
  const advanced = advanceQueue(cur.cards, cur.progress, cur.index, first.outcome);
  return {
    ...cur,
    cards: advanced.cards,
    progress: advanced.progress,
    index: advanced.next ?? cur.index,
    done: advanced.next === null,
    recentAttempts: [
      ...cur.recentAttempts, { correct: first.outcome === 'correct', latencyMs: first.latencyMs },
    ].slice(-8),
  };
}

// 两页可能先后继续同一组，也可能从某次作答开始分叉。首题尚无历史回执时，以判定时预留的请求号核对。
function restorePage(page: SessionHistory, saved: DeserializedSession | null): DeserializedSession {
  const prior = saved?.day === page.day ? saved.reports ?? [] : [];
  const overlap = Math.min(prior.length, page.ids.length);
  const shared = overlap > 0 && prior.slice(0, overlap).every((r, i) => r.id === page.ids[i]);
  if (shared && saved && !page.done && prior.length >= page.ids.length) return saved;

  const known = new Map(prior.map(r => [r.id, r]));
  const reports = page.ids.map(id => known.get(id) ?? { id, status: 'sending' as const });
  const summary = { ...EMPTY, day: page.day, done: page.done, reports };
  if (!saved || saved.day !== page.day || page.done) return summary;

  const card = saved.cards[saved.index];
  const entry = card && saved.progress.get(card.key);
  const matches = entry?.pendingId && entry.pendingId === page.ids[prior.length];
  if (!shared && !(prior.length === 0 && matches)) return summary;

  // 历史已登记提交但进度尚未落盘，只推进本机队列。旧快照没有预留号时仍需已有共同请求。
  if (entry?.pending && !entry.requeued) {
    if (entry.pendingId && !matches) return summary;
    return advanceAttempt({ ...saved, reports }, entry.pending);
  }
  return { ...saved, reports };
}

function clearPageRequests() {
  try {
    history.replaceState({ ...history.state, memorizeFirstRequest: undefined, memorizePage: undefined }, '');
  } catch { /* 仍可重新取卡 */ }
}

async function checkReceipts(snapshotKey: string, reports: readonly EncounterReport[], watermark: string, restoring = false) {
  const checked = await reconcileReports(reports, watermark, restoring);
  if (!checked.some(r => r.status === 'missing') || watermark !== observedDeletionWatermark()) return checked;
  const [results, saved] = await Promise.all([
    withIdb(() => readResults(snapshotKey, watermark), null),
    withIdb(() => readGuardedValue(snapshotKey, watermark), null),
  ]);
  const receipts = deserializeSessionSnapshot(saved)?.reports;
  return checked.map(report => {
    if (report.status !== 'missing') return report;
    const recorded = results?.get(report.id);
    const status = recorded && isSettled(recorded) ? recorded : receipts?.find(r => r.id === report.id)?.status;
    return status && isSettled(status) ? { id: report.id, status } : report;
  });
}

export function useMemorizeSession(plan: string | undefined, deck: string | undefined) {
  const snapshotKey = memorizeSessionSnapshotKey(plan, deck);
  const [state, renderState] = useState<DeserializedSession>(EMPTY);
  const [load, setLoad] = useState<SessionLoad>({ state: 'loading' });
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const [retrying, setRetrying] = useState(false);
  const [retryFailure, setRetryFailure] = useState<{ ids: Set<string>; message: string }>();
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

  const enqueueEncounter = useCallback((payload: EncounterPayload, id = requestId()): EncounterReport => {
    const active = sessionId.current;
    const deletionWatermark = generation.current;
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
    const checked = await checkReceipts(snapshotKey, reports, watermark);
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
    setRetryFailure(undefined);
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
      rememberPage(snapshotKey, generation.current, next);
      setState(next);
      setLoad({ state: 'ready' });
      shownAt.current = performance.now();
    };
    const readSnapshot = (day?: string) => withIdb(() => withClientLock(snapshotKey, async () => {
      if (ctrl.signal.aborted || generation.current !== observedDeletionWatermark()) return null;
      let saved = deserializeSessionSnapshot(await readGuardedValue(snapshotKey, generation.current));
      const page = pageRequests(snapshotKey, generation.current);
      if (page && (!day || page.day === day)) {
        saved = restorePage(page, saved);
      } else if (saved?.done && (reloadTick || history.state?.memorizeFirstRequest !== saved.reports?.[0]?.id)) {
        return null;
      }
      if (saved?.reports?.length) {
        saved = { ...saved, reports: await checkReceipts(snapshotKey, saved.reports, generation.current, true) };
      }
      // 先按历史请求号推进已提交的首答，再对在线、离线共用的未提交题面做兼容检查。
      return saved && generation.current === observedDeletionWatermark() ? reconcilePendingTask(saved) : null;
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
        const saved = await readSnapshot(fresh.day);
        let next = resumeSession(fresh, saved);
        if (saved?.reports?.length && saved.day === fresh.day && history.state?.memorizeFirstRequest === saved.reports[0]?.id) {
          // 已经记入的卡可能从今天的队列消失，仍保留本次打开的请求归属。
          next = saved.done ? saved : { ...next, reports: saved.reports };
        }
        if (ctrl.signal.aborted) return;
        if (generation.current !== observedDeletionWatermark()) return expireSession();
        const page = pageRequests(snapshotKey, generation.current);
        if (page && page.day !== fresh.day) clearPageRequests();
        apply(next);
        if (!next.done || !next.reports?.length) saveSnapshot(next);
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
      ...(prior ?? { hintUsed: false, requeued: false }),
      pending: { ...measureAnswer(outcome, shownAt.current), taskMode: resolveTask(card).mode },
      // 只预留身份。继续时才绑定删除水位并写入回执列表。
      ...(prior?.requeued ? {} : { pendingId: requestId() }),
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
      const next = advanceAttempt(cur, first);
      shownAt.current = performance.now();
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
            taskMode: prior?.pending?.taskMode ?? resolveTask(current).mode, sourceOrigin: current.origin,
          },
        }, prior?.pendingId);
        updated = { ...next, reports: [...(cur.reports ?? []), report] };
      }
      rememberPage(snapshotKey, generation.current, updated);
      setState(updated);
      saveSnapshot(updated);
    },
    [currentTurn, enqueueEncounter, saveSnapshot, setState, snapshotKey],
  );

  const useHint = useCallback(() => {
    const cur = currentTurn();
    const current = cur?.cards[cur.index];
    if (!cur || !current) return false;
    const prior = cur.progress.get(current.key);
    // 订正、回队时只查看线索，保留已锁定的首答帮助状态。
    if (prior?.pending || prior?.requeued) return true;
    const next: DeserializedSession = { ...cur, progress: markHint(cur.progress, current) };
    setState(next);
    saveSnapshot(next);
    return true;
  }, [currentTurn, saveSnapshot, setState]);

  const retryReports = useCallback(async () => {
    const active = sessionId.current;
    if (retrySession.current === active) return;
    retrySession.current = active;
    setRetrying(true);
    setRetryFailure(undefined);
    await reconcile();
    if (active !== sessionId.current) return;
    const ids = new Set(stateRef.current.reports?.filter(r => r.status === 'queued').map(r => r.id));
    if (ids.size) {
      const result = await synchronizeQueue().catch(() => null);
      if (active !== sessionId.current) return;
      await reconcile();
      if (active === sessionId.current && stateRef.current.reports?.some(r => ids.has(r.id) && r.status === 'queued')) {
        const message = !result ? '暂时无法同步，请检查网络和本机存储后重试。'
          : result.blocked || result.reason ? '同步暂时受阻，请稍后重试或查看待发队列。'
          : '本组仍有待发作答，请稍后重试。';
        setRetryFailure({ ids, message });
      }
    }
    if (active === sessionId.current) {
      retrySession.current = undefined;
      setRetrying(false);
    }
  }, [reconcile]);
  const reload = useCallback(() => {
    clearPageRequests();
    setReloadTick(t => t + 1);
  }, []);
  const retryNotice = retryFailure && state.reports?.some(r => r.status === 'queued' && retryFailure.ids.has(r.id))
    ? retryFailure.message : undefined;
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
      online, retrying, retryNotice, recheck: reconcile,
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
      load, card, state, online, retrying, retryNotice, reconcile, stoppingLine, compressionReceipt, compressionFallback,
      judge, settle, useHint, retryReports, reload,
    ],
  );
}
