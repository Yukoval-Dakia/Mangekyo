import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, AUTH_RESTORED_EVENT, requestId } from '../api';
import { observedDeletionWatermark, recordNewSubmission, subscribeDeletionWatermark } from '../deletion-watermark';
import { deleteGuardedValue, readGuardedValue, subscribeQueueChanged, withClientLock, writeGuardedValue } from '../offline/client-store';
import {
  isEncounterStatus, isSettled, needsQueueCheck, readResults, updateReport, type EncounterEvent, type EncounterReport,
} from '../offline/encounter-receipts';
import { reconcileReports, sendEncounter, type EncounterPayload } from './encounters';
import { synchronizeQueue } from '../offline/offline-outbox';
import { fetchMemorizeSession, type CompressionReceiptView, type MemorizeOutcome, type SessionCard } from './api';
import {
  advanceQueue, collectRevisitKeys, deserializeSessionSnapshot, markHint, memorizeSessionSnapshotKey, reduceConfirmedReview,
  reconcilePendingTask, resolveMemorizeStoppingLine, resolveTask, resumeSession, serializeSessionSnapshot,
  type DeserializedSession,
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

type FirstAnswer = { readonly outcome: MemorizeOutcome; readonly latencyMs: number; readonly hintUsed: boolean;
  readonly taskMode?: SessionCard['mode']; readonly requestId: string; readonly opportunity: string };
type SavedLock = { readonly state: 'settled' | 'pending'; readonly saved: DeserializedSession;
  readonly first?: FirstAnswer };
const opportunityOf = (card: Pick<SessionCard, 'key' | 'opportunity'>) => card.opportunity ?? card.key;
const payloadFor = (card: SessionCard, day: string, first: FirstAnswer): EncounterPayload => ({
  key: card.key, lang: card.lang, day,
  ...(card.deckId ? { deckId: card.deckId } : {}),
  ...(card.conceptId ? { conceptId: card.conceptId } : {}),
  ...(card.dripId ? { dripId: card.dripId } : {}),
  ...(card.opportunity ? { opportunity: card.opportunity } : {}),
  signal: {
    outcome: first.outcome, latencyMs: first.latencyMs, hintUsed: first.hintUsed,
    taskMode: first.taskMode ?? resolveTask(card).mode, sourceOrigin: card.origin,
  },
});
// 同机会首次判定写入快照并锁定结果、帮助、耗时与请求号；旧页只能收敛到该判定。
function savedLock(saved: DeserializedSession, card: SessionCard, day: string): SavedLock | undefined {
  if (saved.day !== day) return undefined;
  if (saved.done) return { state: 'settled', saved };
  const savedCard = saved.cards.find(item => item.key === card.key);
  const sameCard = savedCard && opportunityOf(savedCard) === opportunityOf(card);
  if (!sameCard) return savedCard || saved.reports?.length ? { state: 'settled', saved } : undefined;
  const entry = saved.progress.get(card.key);
  if (entry?.outcome !== undefined) return { state: 'settled', saved };
  if (!entry?.pending || !entry.pendingId) return undefined;
  return { state: 'pending', saved, first: {
    ...entry.pending, hintUsed: entry.hintUsed, requestId: entry.pendingId, opportunity: opportunityOf(card) } };
}
function savedConsolidationAdvanced(saved: DeserializedSession, card: SessionCard, day: string): boolean {
  if (saved.day !== day) return false;
  if (saved.done) return true;
  const savedIndex = saved.cards.findIndex(item => item.key === card.key);
  if (savedIndex < 0 || savedIndex < saved.index) return true;
  return !saved.progress.get(card.key)?.requeued;
}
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
function advanceAttempt(
  cur: DeserializedSession,
  first: ReturnType<typeof measureAnswer>,
  meta?: { readonly requestId?: string; readonly firstOpportunity?: string },
): DeserializedSession {
  const advanced = advanceQueue(cur.cards, cur.progress, cur.index, first.outcome, meta);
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
    return advanceAttempt({ ...saved, reports }, entry.pending, {
      ...(entry.pendingId ? { requestId: entry.pendingId } : {}),
      ...(card?.opportunity ? { firstOpportunity: card.opportunity } : {}),
    });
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
  const writeSnapshot = useCallback(async (
    next: DeserializedSession, watermark: string, saved?: DeserializedSession | null, fresh = false,
  ) => {
    if (watermark !== observedDeletionWatermark()) return;
    const reports = next.reports ?? [];
    if (!next.day || (!next.cards.length && !reports.length)) return deleteGuardedValue(snapshotKey);
    const prior = new Map((!fresh && saved?.day === next.day ? saved.reports : undefined)?.map(r => [r.id, r]));
    const merged = reports.map(report => {
      const savedReport = prior.get(report.id);
      return !savedReport || (isSettled(report.status) && !isSettled(savedReport.status)) ? report : savedReport;
    });
    const snapshot = serializeSessionSnapshot({
      ...(next.done ? { ...EMPTY, done: true, day: next.day } : next), reports: merged });
    await writeGuardedValue(snapshotKey, snapshot, watermark);
  }, [snapshotKey]);

  const saveSnapshot = useCallback(
    (next: DeserializedSession, fresh = false) => {
      const watermark = generation.current;
      void withIdb(() => withClientLock(snapshotKey, async () => {
        if (watermark !== observedDeletionWatermark()) return;
        // 与迟到的在线回执和跨页重放共用快照锁。完成后只保留回执元数据。
        const saved = deserializeSessionSnapshot(await readGuardedValue(snapshotKey, watermark));
        const card = next.cards[next.index];
        const requeued = card ? next.progress.get(card.key)?.requeued === true : false;
        if (!fresh && saved && card) {
          if (requeued) {
            if (savedConsolidationAdvanced(saved, card, next.day)) return setState(saved);
          } else {
            const locked = savedLock(saved, card, next.day);
            if (locked) return setState(locked.saved);
          }
        }
        await writeSnapshot(next, watermark, saved, fresh);
      }), undefined);
    },
    [setState, snapshotKey, writeSnapshot],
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
      if (!result || result.converged || result.key !== payload.key || result.requestId !== id) return;
      if (!payload.dripId || result.dripId !== payload.dripId || result.conceptId !== payload.conceptId) return;
      const current = stateRef.current;
      if (current.done || current.cards[0]?.key !== payload.key || !current.cards[0].compressionTargets) return;
      if (result.compressionFallback) setCompressionFallback(result.compressionFallback.fallbackReason);
      if (!result.compressionCandidates || payload.signal.hintUsed || payload.signal.outcome !== 'correct') return;
      const reduced = reduceConfirmedReview(current, id, result.compressionCandidates);
      if (!reduced) return;
      setCompressionReceipt(reduced.receipt);
      setState(reduced.next);
      saveSnapshot(reduced.next);
    });
    return { id, status: 'sending' };
  }, [snapshotKey, saveSnapshot, setState]);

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
    const readLockedSnapshot = async (day?: string) => {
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
    };
    const readSnapshot = (day?: string) =>
      withIdb(() => withClientLock(snapshotKey, () => readLockedSnapshot(day)), null);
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
        const loadRemote = (revisit?: readonly string[]) => fetchMemorizeSession({
          ...(plan ? { plan } : {}),
          ...(deck ? { deck } : {}),
          ...(revisit?.length ? { revisit } : {}),
        }, ctrl.signal);
        let value = await loadRemote();
        if (ctrl.signal.aborted) return;
        let requestedRevisit: readonly string[] = [];
        let verified = false;
        let next: DeserializedSession | undefined;
        const mergeLocked = async () => {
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
          const saved = await readLockedSnapshot(fresh.day);
          if (ctrl.signal.aborted) return 'abort' as const;
          if (!verified && saved && !saved.done && saved.day === fresh.day) {
            const byKey = new Map(value.cards.map(card => [card.key, card]));
            const needed = collectRevisitKeys(saved).filter(key => {
              const card = byKey.get(key);
              if (!card) return true;
              const old = saved.cards.find(item => item.key === key);
              const entry = saved.progress.get(key);
              return Boolean(
                entry?.requeued && old?.opportunity && card.opportunity
                && card.opportunity !== old.opportunity && !card.latestEncounter,
              );
            });
            if (needed.length) {
              verified = true;
              requestedRevisit = needed;
              return 'refetch' as const;
            }
          }
          let merged = resumeSession(fresh, saved, value.revisitCards);
          if (saved?.reports?.length && saved.day === fresh.day
            && history.state?.memorizeFirstRequest === saved.reports[0]?.id) {
            // 已经记入的卡可能从今天的队列消失，仍保留本次打开的请求归属。
            merged = saved.done ? saved : { ...merged, reports: saved.reports };
          }
          next = merged;
          if (generation.current === observedDeletionWatermark()
            && (!merged.done || !merged.reports?.length || merged.interruption)) {
            await writeSnapshot(merged, generation.current, saved, true);
          }
          return 'done' as const;
        };
        let status = await withIdb(() => withClientLock(snapshotKey, mergeLocked), 'no-idb' as const);
        if (status === 'refetch') {
          try {
            value = await loadRemote(requestedRevisit);
          } catch (verifyError) {
            if (verifyError instanceof ApiError && [401, 403, 404, 410].includes(verifyError.status)) throw verifyError;
            const { revisitCards: _dropped, ...withoutRevisit } = value;
            value = withoutRevisit;
          }
          if (ctrl.signal.aborted) return;
          status = await withIdb(() => withClientLock(snapshotKey, mergeLocked), 'no-idb' as const);
        }
        if (ctrl.signal.aborted) return;
        if (status === 'no-idb') {
          next = {
            cards: value.cards,
            progress: new Map(),
            index: 0,
            done: !value.cards.length,
            day: value.day,
            source: value.source,
            ...(value.stoppingSignal ? { stoppingSignal: value.stoppingSignal } : {}),
            recentAttempts: [],
          };
        }
        if (!next) return;
        if (generation.current !== observedDeletionWatermark()) return expireSession();
        const page = pageRequests(snapshotKey, generation.current);
        if (page && page.day !== next.day) clearPageRequests();
        setCompressionReceipt(next.compressionReceipt);
        apply(next);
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
      const localFirst = prior?.pending ?? measureAnswer(outcome, shownAt.current);
      const localLock: FirstAnswer | undefined = prior?.requeued ? undefined : {
        outcome: localFirst.outcome, latencyMs: localFirst.latencyMs, hintUsed: prior?.hintUsed ?? false,
        taskMode: prior?.pending?.taskMode ?? resolveTask(current).mode, requestId: prior?.pendingId ?? requestId(),
        opportunity: opportunityOf(current) };
      const canReadIdb = typeof indexedDB !== 'undefined';
      let fastReport: EncounterReport | undefined;
      const firstMeta = localLock
        ? { requestId: localLock.requestId, firstOpportunity: localLock.opportunity }
        : undefined;
      let initial = advanceAttempt(cur, localFirst, firstMeta);
      if (localLock && (prior?.pending || !canReadIdb)) {
        fastReport = enqueueEncounter(payloadFor(current, cur.day, localLock), localLock.requestId);
        initial = { ...initial, reports: [...(cur.reports ?? []), fastReport] };
      }
      shownAt.current = performance.now();
      rememberPage(snapshotKey, generation.current, initial);
      setState(initial);
      if (!canReadIdb) return;
      const active = sessionId.current, watermark = generation.current;
      let submitted = fastReport;
      const finish = (next: DeserializedSession) => {
        if (active !== sessionId.current || watermark !== observedDeletionWatermark()) return;
        rememberPage(snapshotKey, watermark, next);
        setState(next);
      };
      const submitWithoutLock = () => {
        if (active !== sessionId.current || watermark !== observedDeletionWatermark()) return;
        if (!localLock || submitted) return;
        submitted = enqueueEncounter(payloadFor(current, cur.day, localLock), localLock.requestId);
        finish({ ...initial, reports: [...(cur.reports ?? []), submitted] });
      };
      void withClientLock(snapshotKey, async () => {
        if (active !== sessionId.current || watermark !== observedDeletionWatermark()) return;
        let saved: DeserializedSession | null = null;
        let idbReadable = false;
        try {
          saved = deserializeSessionSnapshot(await readGuardedValue(snapshotKey, watermark));
          idbReadable = true;
        } catch { /* 本机存储不可读时跳过覆盖写，仍提交当前作答避免静默丢答。 */ }
        if (active !== sessionId.current || watermark !== observedDeletionWatermark()) return;
        const existing = idbReadable && !prior?.requeued && saved ? savedLock(saved, current, cur.day) : undefined;
        if (existing?.state === 'settled') return finish(existing.saved);
        const pendingLock = existing?.state === 'pending' ? existing : undefined;
        const pending = pendingLock?.first;
        const lock: FirstAnswer | undefined = prior?.requeued ? undefined
          : pending ? { ...pending, taskMode: pending.taskMode ?? resolveTask(current).mode }
            : localLock && { ...localLock };
        const base = pendingLock ? pendingLock.saved : cur;
        const first = pending ? { outcome: pending.outcome, latencyMs: pending.latencyMs } : localFirst;
        const lockMeta = lock ? { requestId: lock.requestId, firstOpportunity: lock.opportunity } : undefined;
        let updated = advanceAttempt(base, first, lockMeta);
        if (lock) {
          const reports = updated.reports ?? [];
          if (!reports.some(report => report.id === lock.requestId)) {
            const report = submitted?.id === lock.requestId ? submitted
              : enqueueEncounter(payloadFor(current, base.day, lock), lock.requestId);
            submitted = report;
            updated = { ...updated, reports: [...reports, report] };
          }
        }
        if (idbReadable) await writeSnapshot(updated, watermark, saved).catch(() => {});
        finish(updated);
      }).catch(submitWithoutLock);
    },
    [currentTurn, enqueueEncounter, setState, snapshotKey, writeSnapshot],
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
      interruption: state.interruption,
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
