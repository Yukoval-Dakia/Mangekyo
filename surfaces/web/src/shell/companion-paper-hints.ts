import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { ApiError, AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, isCarePauseTurn, type Session } from '../api';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { recordHintExposure } from '../workbook-v2/api';

export const PAPER_ROUTE = /^\/papers\/([0-9A-HJKMNP-TV-Z]{26})/;
const STORAGE_KEY = 'mangekyo:paper-hint-witnesses:v1';
const TERMINAL_STATUS = new Set([400, 401, 403, 404, 409, 410]);
const SETTLE_TIMEOUT_MS = 2000;

export type PaperHintLevel = 'hint' | 'hint_l1' | 'hint_l2' | 'solution';
export type PaperHintRef = {
  readonly paperId?: string | undefined;
  readonly paperRev?: number | undefined;
  readonly itemId?: string | undefined;
};
export type PaperHintTarget = {
  readonly paperId: string;
  readonly paperRev: number;
  readonly itemId: string;
  readonly deletionWatermark?: string | undefined;
};
export type HintOpenGateState = {
  readonly turnId: string;
  readonly phase: 'opening' | 'open_failed';
  readonly error?: string | undefined;
  readonly retry: () => void;
};
export type PendingPaperHintSync = {
  readonly failed: boolean;
  readonly retry: () => void;
};

type WitnessEntry = {
  readonly key: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly level: PaperHintLevel;
  readonly target: PaperHintTarget;
  phase: 'opening' | 'open_failed' | 'opened' | 'displayed';
  displayRef?: string | undefined;
  shown?: boolean | undefined;
  ready?: boolean | undefined;
  syncing?: boolean | undefined;
  syncFailed?: boolean | undefined;
  openError?: string | undefined;
  terminal?: boolean | undefined;
};

type PersistedState = {
  readonly wm: string;
  readonly scratch: readonly [string, PaperHintTarget][];
  readonly witnesses: readonly {
    readonly key: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly level: PaperHintLevel;
    readonly target: PaperHintTarget;
    readonly phase: 'open_failed' | 'opened';
    readonly displayRef?: string | undefined;
    readonly shown?: boolean | undefined;
  }[];
};

const pendingScratchHintTargets = new Map<string, PaperHintTarget>();
const witnesses = new Map<string, WitnessEntry>();
const inFlightOpens = new Map<string, Promise<void>>();
const inFlightDisplays = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let storeVersion = 0;
let epoch = 0;
let hydrated = false;
let guardsInstalled = false;

const witnessKey = (turnId: string, level: PaperHintLevel) => `${turnId}:${level}`;
const isTerminalError = (error: unknown) => error instanceof ApiError && TERMINAL_STATUS.has(error.status);
const validRev = (rev: unknown): rev is number => typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 1;
const validLevel = (v: unknown): v is PaperHintLevel =>
  v === 'hint' || v === 'hint_l1' || v === 'hint_l2' || v === 'solution';
const validTarget = (v: unknown): v is PaperHintTarget =>
  typeof v === 'object' && v !== null && typeof (v as PaperHintTarget).paperId === 'string' &&
  validRev((v as PaperHintTarget).paperRev) && typeof (v as PaperHintTarget).itemId === 'string' &&
  (v as PaperHintTarget).itemId.length > 0;

function emit() {
  storeVersion += 1;
  for (const fn of listeners) fn();
}

function persistStore() {
  if (typeof sessionStorage === 'undefined') return;
  try {
    const wm = observedDeletionWatermark();
    const pendingWitnesses: PersistedState['witnesses'][number][] = [];
    for (const entry of witnesses.values()) {
      if (entry.phase === 'displayed' || entry.terminal) continue;
      if (entry.target.deletionWatermark && entry.target.deletionWatermark !== wm) continue;
      pendingWitnesses.push({
        key: entry.key, sessionId: entry.sessionId, turnId: entry.turnId, level: entry.level,
        target: entry.target,
        phase: entry.phase === 'opened' ? 'opened' : 'open_failed',
        ...(entry.displayRef ? { displayRef: entry.displayRef } : {}),
        ...(entry.shown ? { shown: true } : {}),
      });
    }
    const scratch = [...pendingScratchHintTargets.entries()].filter(
      ([, t]) => !t.deletionWatermark || t.deletionWatermark === wm,
    );
    if (!pendingWitnesses.length && !scratch.length) {
      sessionStorage.removeItem(STORAGE_KEY);
      return;
    }
    const payload: PersistedState = { wm, scratch, witnesses: pendingWitnesses };
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch { /* ignore storage quota or private-mode errors */ }
}

function clearStore(clearStorage: boolean) {
  epoch += 1;
  pendingScratchHintTargets.clear();
  witnesses.clear();
  inFlightOpens.clear();
  inFlightDisplays.clear();
  if (clearStorage && typeof sessionStorage !== 'undefined') {
    try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }
  emit();
}

function ensureHydrated() {
  if (typeof window !== 'undefined' && !guardsInstalled) {
    guardsInstalled = true;
    subscribeDeletionWatermark(() => clearStore(true), true);
    const clear = () => clearStore(true);
    window.addEventListener(AUTH_REQUIRED_EVENT, clear);
    window.addEventListener(AUTH_RESTORED_EVENT, clear);
    const retryAll = () => {
      for (const entry of witnesses.values()) {
        if (entry.phase === 'opened' && entry.shown && entry.syncFailed && !entry.terminal) {
          void confirmDisplayWitness(entry.key);
        }
      }
    };
    window.addEventListener('online', retryAll);
    window.addEventListener('focus', retryAll);
  }
  if (hydrated) return;
  hydrated = true;
  if (typeof sessionStorage === 'undefined') return;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    const wm = observedDeletionWatermark();
    if (!parsed || parsed.wm !== wm) {
      sessionStorage.removeItem(STORAGE_KEY);
      return;
    }
    if (Array.isArray(parsed.scratch)) {
      for (const pair of parsed.scratch) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && validTarget(pair[1])) {
          pendingScratchHintTargets.set(pair[0], pair[1]);
        }
      }
    }
    if (Array.isArray(parsed.witnesses)) {
      for (const item of parsed.witnesses) {
        if (!item || typeof item.turnId !== 'string' || typeof item.sessionId !== 'string' ||
            !validLevel(item.level) || !validTarget(item.target)) continue;
        const key = witnessKey(item.turnId, item.level);
        if (item.phase === 'opened' && typeof item.displayRef === 'string' && item.displayRef) {
          witnesses.set(key, {
            key, sessionId: item.sessionId, turnId: item.turnId, level: item.level, target: item.target,
            phase: 'opened', displayRef: item.displayRef, shown: item.shown === true,
            syncing: false, syncFailed: true,
          });
        } else {
          witnesses.set(key, {
            key, sessionId: item.sessionId, turnId: item.turnId, level: item.level, target: item.target,
            phase: 'open_failed', openError: '提示记录暂未确认，请重试（不影响正常交卷）。',
          });
        }
      }
    }
  } catch {
    try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }
}

export function resetPaperHintWitnesses(options?: { readonly keepStorage?: boolean }) {
  hydrated = false;
  clearStore(!options?.keepStorage);
  if (options?.keepStorage) ensureHydrated();
}

export function companionTurnHintLevel(hintRung?: 1 | 2 | 3): PaperHintLevel {
  if (hintRung === 3) return 'solution';
  if (hintRung === 2) return 'hint_l2';
  if (hintRung === 1) return 'hint_l1';
  return 'hint';
}

export function readPaperHintTarget(preferred?: PaperHintRef | null): PaperHintTarget | null {
  const paperId = PAPER_ROUTE.exec(location.pathname)?.[1];
  if (!paperId) return null;
  const question = document.querySelector<HTMLElement>('[data-wbv2-question-id]');
  if (!question || question.dataset.wbv2Submitted === 'true' || question.dataset.wbv2Sealed === 'true') return null;
  const paperRev = Number(question.dataset.wbv2PaperRev);
  if (question.dataset.wbv2PaperId !== paperId || !validRev(paperRev)) return null;
  const deletionWatermark = observedDeletionWatermark();
  if (preferred) {
    if (preferred.paperId && preferred.paperId !== paperId) return null;
    if (preferred.paperRev !== undefined && preferred.paperRev !== paperRev) return null;
    if (preferred.itemId) return { paperId, paperRev, itemId: preferred.itemId, deletionWatermark };
  }
  const itemId = question.dataset.wbv2QuestionId;
  return itemId ? { paperId, paperRev, itemId, deletionWatermark } : null;
}

export function rememberScratchHintTarget(sessionId: string, target: PaperHintTarget) {
  ensureHydrated();
  pendingScratchHintTargets.set(sessionId, target);
  persistStore();
  emit();
}

function sameTarget(a: PaperHintTarget, b: PaperHintTarget) {
  return a.paperId === b.paperId && a.paperRev === b.paperRev && a.itemId === b.itemId;
}

function openWitness(sessionId: string, turnId: string, level: PaperHintLevel, target: PaperHintTarget) {
  ensureHydrated();
  const key = witnessKey(turnId, level);
  if (inFlightOpens.has(key)) return;
  const existing = witnesses.get(key);
  if (existing && (existing.phase === 'opened' || existing.phase === 'displayed')) return;
  const wm = target.deletionWatermark ?? observedDeletionWatermark();
  if (wm !== observedDeletionWatermark()) return;
  const boundTarget: PaperHintTarget = { ...target, deletionWatermark: wm };
  const myEpoch = epoch;
  const entry: WitnessEntry = {
    key, sessionId, turnId, level, target: boundTarget, phase: 'opening',
  };
  witnesses.set(key, entry);
  persistStore();
  emit();
  const run = recordHintExposure(boundTarget.paperId, {
    paperRev: boundTarget.paperRev, itemId: boundTarget.itemId, level,
    companionPrompt: true, phase: 'opened', turnId, deletionWatermark: wm,
  }).then(result => {
    if (myEpoch !== epoch || observedDeletionWatermark() !== wm) return;
    if (
      !result.recorded || result.phase !== 'opened' || typeof result.displayRef !== 'string' || !result.displayRef ||
      result.paperRev !== boundTarget.paperRev || result.itemId !== boundTarget.itemId || result.level !== level
    ) {
      throw new Error('提示回执不完整。');
    }
    const current = witnesses.get(key);
    if (!current || current.phase === 'displayed') return;
    current.phase = 'opened';
    current.displayRef = result.displayRef;
    current.openError = undefined;
    current.syncing = false;
    current.syncFailed = false;
    persistStore();
    emit();
  }).catch(error => {
    if (myEpoch !== epoch || observedDeletionWatermark() !== wm) return;
    const current = witnesses.get(key);
    if (!current || current.phase === 'opened' || current.phase === 'displayed') return;
    current.phase = 'open_failed';
    current.terminal = isTerminalError(error);
    current.openError = current.terminal
      ? '本题或会话状态已变化，暂不显示这条提示（不影响交卷）。'
      : '提示记录暂未确认，请重试（不影响正常交卷）。';
    if (current.terminal) {
      const scratch = pendingScratchHintTargets.get(sessionId);
      if (scratch && sameTarget(scratch, boundTarget)) pendingScratchHintTargets.delete(sessionId);
    }
    persistStore();
    emit();
  }).finally(() => {
    if (inFlightOpens.get(key) === run) inFlightOpens.delete(key);
  });
  inFlightOpens.set(key, run);
}

function confirmDisplayWitness(key: string): Promise<void> {
  ensureHydrated();
  const existingPromise = inFlightDisplays.get(key);
  if (existingPromise) return existingPromise;
  const entry = witnesses.get(key);
  if (!entry || entry.phase !== 'opened' || !entry.displayRef || entry.terminal) return Promise.resolve();
  const wm = entry.target.deletionWatermark ?? observedDeletionWatermark();
  if (wm !== observedDeletionWatermark()) return Promise.resolve();
  const myEpoch = epoch;
  entry.syncing = true;
  emit();
  const run = recordHintExposure(entry.target.paperId, {
    paperRev: entry.target.paperRev, itemId: entry.target.itemId, level: entry.level,
    companionPrompt: true, phase: 'displayed', turnId: entry.turnId, displayRef: entry.displayRef,
    deletionWatermark: wm,
  }).then(result => {
    if (myEpoch !== epoch || observedDeletionWatermark() !== wm) return;
    if (
      !result.recorded || result.phase !== 'displayed' || result.paperRev !== entry.target.paperRev ||
      result.itemId !== entry.target.itemId || result.level !== entry.level
    ) {
      throw new Error('展示回执不完整。');
    }
    const current = witnesses.get(key);
    if (!current) return;
    current.phase = 'displayed';
    current.syncing = false;
    current.syncFailed = false;
    if (current.ready) {
      const scratch = pendingScratchHintTargets.get(current.sessionId);
      if (scratch && sameTarget(scratch, current.target)) pendingScratchHintTargets.delete(current.sessionId);
    }
    persistStore();
    emit();
  }).catch(error => {
    if (myEpoch !== epoch || observedDeletionWatermark() !== wm) return;
    const current = witnesses.get(key);
    if (!current || current.phase === 'displayed') return;
    current.syncing = false;
    if (isTerminalError(error)) {
      current.terminal = true;
      current.syncFailed = false;
      const scratch = pendingScratchHintTargets.get(current.sessionId);
      if (scratch && sameTarget(scratch, current.target)) pendingScratchHintTargets.delete(current.sessionId);
    } else {
      current.syncFailed = true;
    }
    persistStore();
    emit();
  }).finally(() => {
    if (inFlightDisplays.get(key) === run) inFlightDisplays.delete(key);
  });
  inFlightDisplays.set(key, run);
  return run;
}

export async function settlePaperHintDisplays(paperId: string, paperRev?: number): Promise<void> {
  ensureHydrated();
  const tasks: Promise<void>[] = [];
  for (const entry of witnesses.values()) {
    if (entry.phase !== 'opened' || entry.terminal || entry.target.paperId !== paperId) continue;
    if (paperRev !== undefined && entry.target.paperRev !== paperRev) continue;
    const inFlight = inFlightDisplays.get(entry.key);
    if (inFlight) tasks.push(inFlight);
    else if (entry.shown && entry.displayRef) tasks.push(confirmDisplayWitness(entry.key));
  }
  if (!tasks.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, SETTLE_TIMEOUT_MS); });
  try {
    await Promise.race([Promise.allSettled(tasks), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function subscribeWitnessStore(listener: () => void) {
  ensureHydrated();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const getWitnessStoreVersion = () => {
  ensureHydrated();
  return storeVersion;
};

export function usePendingPaperHintSync(
  paperId: string, paperRev: number, itemId: string, enabled: boolean,
): PendingPaperHintSync | null {
  const version = useSyncExternalStore(subscribeWitnessStore, getWitnessStoreVersion);
  return useMemo(() => {
    if (!enabled) return null;
    let pending: WitnessEntry | undefined;
    for (const entry of witnesses.values()) {
      if (entry.phase !== 'opened' || !entry.shown || entry.terminal) continue;
      if (entry.target.paperId !== paperId || entry.target.paperRev !== paperRev || entry.target.itemId !== itemId) continue;
      pending = entry;
      if (entry.syncFailed) break;
    }
    if (!pending) return null;
    const key = pending.key;
    return { failed: Boolean(pending.syncFailed), retry: () => { void confirmDisplayWitness(key); } };
  }, [version, paperId, paperRev, itemId, enabled]);
}

type CandidateTurn = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly level: PaperHintLevel;
  readonly kind: 'streaming' | 'ready' | 'interrupted';
};

function findWitnessForTurn(turnId: string): WitnessEntry | undefined {
  for (const entry of witnesses.values()) {
    if (entry.turnId === turnId) return entry;
  }
  return undefined;
}

export function usePaperHintExposure(
  session: Session | null | undefined,
  active: boolean,
  isTurnOnly: boolean,
  streamingReply?: string,
  interruptedReply?: string,
  curiosity?: boolean,
) {
  const version = useSyncExternalStore(subscribeWitnessStore, getWitnessStoreVersion);
  const hintTargetRef = useRef<{
    sessionId: string | null; priorTurnId: string | null; boundTurnId: string | null; target: PaperHintTarget;
  } | null>(null);
  const turns = session?.turns ?? [];
  const last = turns.at(-1);
  const sessionId = session?.id ?? '';
  const suppressed = isTurnOnly || Boolean(curiosity);

  const candidate: CandidateTurn | null = useMemo(() => {
    if (suppressed || !sessionId) return null;
    if (session?.status === 'pending' && session.currentTurnId && streamingReply?.trim()) {
      return { sessionId, turnId: session.currentTurnId, level: 'hint', kind: 'streaming' };
    }
    if (session?.status === 'ready' && last?.turnId) {
      const displayable = last.action === 'companion_reply' && !isCarePauseTurn(last) &&
        Boolean(last.message?.trim() || last.recall);
      if (displayable) {
        return { sessionId, turnId: last.turnId, level: companionTurnHintLevel(last.hintRung), kind: 'ready' };
      }
    }
    if ((session?.status === 'failed' || session?.status === 'unknown') && session.currentTurnId && interruptedReply?.trim()) {
      return { sessionId, turnId: session.currentTurnId, level: 'hint', kind: 'interrupted' };
    }
    return null;
  }, [suppressed, sessionId, session?.status, session?.currentTurnId, streamingReply, interruptedReply, last]);

  const resolvedTarget: PaperHintTarget | null = useMemo(() => {
    if (!candidate) return null;
    const exact = witnesses.get(witnessKey(candidate.turnId, candidate.level));
    if (exact) return exact.target;
    const sameTurn = findWitnessForTurn(candidate.turnId);
    if (sameTurn) return sameTurn.target;
    const fromScratch = pendingScratchHintTargets.get(candidate.sessionId);
    if (fromScratch) return fromScratch;
    const pending = hintTargetRef.current;
    if (
      pending &&
      pending.priorTurnId !== candidate.turnId &&
      (!pending.sessionId || pending.sessionId === candidate.sessionId) &&
      (!pending.boundTurnId || pending.boundTurnId === candidate.turnId)
    ) {
      return pending.target;
    }
    return null;
  }, [candidate, version]);

  const entryKey = candidate && resolvedTarget ? witnessKey(candidate.turnId, candidate.level) : null;
  const entry = entryKey ? witnesses.get(entryKey) : undefined;

  const blockedTurn: HintOpenGateState | null = useMemo(() => {
    if (!active || suppressed || !candidate || !resolvedTarget) return null;
    if (entry?.phase === 'opened' || entry?.phase === 'displayed') return null;
    const target = resolvedTarget;
    return {
      turnId: candidate.turnId,
      phase: entry?.phase === 'open_failed' ? 'open_failed' : 'opening',
      error: entry?.openError,
      retry: () => openWitness(candidate.sessionId, candidate.turnId, candidate.level, target),
    };
  }, [active, suppressed, candidate, resolvedTarget, entry?.phase, entry?.openError]);

  useEffect(() => {
    if (suppressed || !sessionId) return;
    if (session?.status === 'ready' && last?.turnId) {
      const displayable = last.action === 'companion_reply' && !isCarePauseTurn(last) &&
        Boolean(last.message?.trim() || last.recall);
      if (!displayable) {
        const pending = hintTargetRef.current;
        if (pending && pending.priorTurnId !== last.turnId) hintTargetRef.current = null;
        if (pendingScratchHintTargets.has(sessionId)) {
          pendingScratchHintTargets.delete(sessionId);
          persistStore();
          emit();
        }
        return;
      }
    }
    if ((session?.status === 'failed' || session?.status === 'unknown') && !interruptedReply?.trim()) {
      const turnId = session.currentTurnId;
      if (turnId && !findWitnessForTurn(turnId)) {
        const pending = hintTargetRef.current;
        if (pending && pending.priorTurnId !== turnId) hintTargetRef.current = null;
        if (pendingScratchHintTargets.has(sessionId)) {
          pendingScratchHintTargets.delete(sessionId);
          persistStore();
          emit();
        }
      }
      return;
    }
    if (!active || !candidate || !resolvedTarget) return;
    const pending = hintTargetRef.current;
    if (pending && pending.priorTurnId !== candidate.turnId && sameTarget(pending.target, resolvedTarget)) {
      pending.sessionId = candidate.sessionId;
      pending.boundTurnId = candidate.turnId;
    }
    const key = witnessKey(candidate.turnId, candidate.level);
    const current = witnesses.get(key);
    if (!current) {
      openWitness(candidate.sessionId, candidate.turnId, candidate.level, resolvedTarget);
      if (candidate.kind === 'ready') {
        const created = witnesses.get(key);
        if (created) created.ready = true;
      }
      return;
    }
    if (candidate.kind === 'ready') current.ready = true;
    if (current.phase === 'displayed' && candidate.kind === 'ready') {
      if (pending && pending.boundTurnId === candidate.turnId) hintTargetRef.current = null;
      const scratch = pendingScratchHintTargets.get(candidate.sessionId);
      if (scratch && sameTarget(scratch, resolvedTarget)) {
        pendingScratchHintTargets.delete(candidate.sessionId);
        persistStore();
        emit();
      }
    }
  }, [active, suppressed, sessionId, session?.status, session?.currentTurnId, last, interruptedReply, candidate, resolvedTarget, version]);

  useEffect(() => {
    if (!active || suppressed || !entryKey) return;
    const current = witnesses.get(entryKey);
    if (!current || current.phase !== 'opened' || current.terminal) return;
    let cancelled = false;
    let frame1 = 0;
    let frame2 = 0;
    const schedule = () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      const live = witnesses.get(entryKey);
      if (!live || live.phase !== 'opened' || live.terminal) return;
      if (!live.shown) {
        live.shown = true;
        persistStore();
        emit();
      }
      if (live.syncing || live.syncFailed) return;
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
      frame1 = requestAnimationFrame(() => {
        frame2 = requestAnimationFrame(() => {
          if (cancelled || document.visibilityState !== 'visible') return;
          const latest = witnesses.get(entryKey);
          if (!latest || latest.phase !== 'opened' || latest.terminal || latest.syncing || latest.syncFailed) return;
          void confirmDisplayWitness(entryKey);
        });
      });
    };
    const onVis = () => { if (document.visibilityState === 'visible') schedule(); };
    if (document.visibilityState === 'visible') schedule();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVis);
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
    };
  }, [active, suppressed, entryKey, entry?.phase, entry?.terminal]);

  return {
    blockedTurn,
    track: (paperTarget: PaperHintTarget | null) => {
      hintTargetRef.current = paperTarget
        ? { sessionId: session?.id ?? null, priorTurnId: session?.currentTurnId ?? null, boundTurnId: null, target: paperTarget }
        : null;
    },
    clearUnbound: () => {
      if (hintTargetRef.current && !hintTargetRef.current.boundTurnId) hintTargetRef.current = null;
    },
  };
}
