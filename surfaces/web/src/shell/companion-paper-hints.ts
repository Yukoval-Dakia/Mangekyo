import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { ApiError, AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, isCarePauseTurn, type Session } from '../api';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { recordHintExposure } from '../workbook-v2/api';

export const PAPER_ROUTE = /^\/papers\/([0-9A-HJKMNP-TV-Z]{26})/;
const STORAGE_KEY = 'mangekyo:paper-hint-witnesses:v1';
const TERMINAL_STATUS = new Set([400, 401, 403, 404, 410]);
const TERMINAL_CONFLICT_CODES = new Set([
  'deletion_watermark_stale', 'paper_item_unavailable', 'hint_unavailable',
]);
const SETTLE_TIMEOUT_MS = 2000;
const WATERMARK_STALE_ERROR = '隐私或删除状态已更新，请刷新页面重新核对本题提示。';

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

type PendingSessionTarget = {
  readonly target: PaperHintTarget;
  readonly priorTurnId?: string | null | undefined;
  readonly boundTurnId?: string | null | undefined;
  readonly nextTarget?: PaperHintTarget | undefined;
};

type TrackedHintTarget = {
  readonly epoch: number;
  sessionId: string | null;
  priorTurnId: string | null;
  boundTurnId: string | null;
  target: PaperHintTarget;
  readonly hadPersisted?: boolean | undefined;
  readonly prevPersisted?: PendingSessionTarget | undefined;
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
  notReady?: boolean | undefined;
  notReadyToken?: string | undefined;
};

type PersistedState = {
  readonly wm: string;
  readonly sessions?: readonly [string, PendingSessionTarget][];
  readonly scratch?: readonly [string, PaperHintTarget][];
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

const pendingSessionTargets = new Map<string, PendingSessionTarget>();
const witnesses = new Map<string, WitnessEntry>();
const inFlightOpens = new Map<string, Promise<void>>();
const inFlightDisplays = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let storeVersion = 0;
let epoch = 0;
let hydrated = false;
let guardsInstalled = false;

const witnessKey = (turnId: string, level: PaperHintLevel) => `${turnId}:${level}`;
const isTerminalError = (error: unknown) =>
  error instanceof ApiError && (
    TERMINAL_STATUS.has(error.status) ||
    (error.status === 409 && Boolean(error.code && TERMINAL_CONFLICT_CODES.has(error.code)))
  );
const isTransientConflict = (error: unknown) =>
  error instanceof ApiError && error.status === 409 && !isTerminalError(error);
const validRev = (rev: unknown): rev is number => typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 1;
const validLevel = (v: unknown): v is PaperHintLevel =>
  v === 'hint' || v === 'hint_l1' || v === 'hint_l2' || v === 'solution';
const validTarget = (v: unknown): v is PaperHintTarget =>
  typeof v === 'object' && v !== null && typeof (v as PaperHintTarget).paperId === 'string' &&
  validRev((v as PaperHintTarget).paperRev) && typeof (v as PaperHintTarget).itemId === 'string' &&
  (v as PaperHintTarget).itemId.length > 0;
const isFreshTarget = (target: PaperHintTarget | null | undefined, wm: string): target is PaperHintTarget =>
  Boolean(target && (!target.deletionWatermark || target.deletionWatermark === wm));
const optTurnId = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function emit() {
  storeVersion += 1;
  for (const fn of listeners) fn();
}

function sameTarget(a: PaperHintTarget, b: PaperHintTarget) {
  return a.paperId === b.paperId && a.paperRev === b.paperRev && a.itemId === b.itemId;
}

function promotedSessionTarget(persisted: PendingSessionTarget, wm: string): PaperHintTarget {
  return persisted.nextTarget && isFreshTarget(persisted.nextTarget, wm)
    ? persisted.nextTarget : persisted.target;
}

function clearMatchingSessionTarget(sessionId: string, target: PaperHintTarget) {
  const existing = pendingSessionTargets.get(sessionId);
  if (!existing || !sameTarget(existing.target, target)) return;
  const wm = observedDeletionWatermark();
  if (existing.nextTarget && isFreshTarget(existing.nextTarget, wm) && !sameTarget(existing.nextTarget, target)) {
    pendingSessionTargets.set(sessionId, {
      target: existing.nextTarget,
      priorTurnId: existing.boundTurnId ?? existing.priorTurnId ?? null,
      boundTurnId: null,
    });
    return;
  }
  pendingSessionTargets.delete(sessionId);
}

function persistStore() {
  if (typeof sessionStorage === 'undefined') return;
  try {
    const wm = observedDeletionWatermark();
    const pendingWitnesses: PersistedState['witnesses'][number][] = [];
    for (const entry of witnesses.values()) {
      if (entry.phase === 'displayed' || entry.terminal) continue;
      if (!isFreshTarget(entry.target, wm)) continue;
      pendingWitnesses.push({
        key: entry.key, sessionId: entry.sessionId, turnId: entry.turnId, level: entry.level,
        target: entry.target,
        phase: entry.phase === 'opened' ? 'opened' : 'open_failed',
        ...(entry.displayRef ? { displayRef: entry.displayRef } : {}),
        ...(entry.shown ? { shown: true } : {}),
      });
    }
    const sessions = [...pendingSessionTargets.entries()]
      .filter(([, item]) => isFreshTarget(item.target, wm))
      .map(([sid, item]): [string, PendingSessionTarget] => [sid, {
        target: item.target,
        priorTurnId: item.priorTurnId ?? null,
        boundTurnId: item.boundTurnId ?? null,
        ...(item.nextTarget && isFreshTarget(item.nextTarget, wm) ? { nextTarget: item.nextTarget } : {}),
      }]);
    if (!pendingWitnesses.length && !sessions.length) {
      sessionStorage.removeItem(STORAGE_KEY);
      return;
    }
    const payload: PersistedState = { wm, sessions, witnesses: pendingWitnesses };
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch { /* ignore storage quota or private-mode errors */ }
}

function clearStore(clearStorage: boolean) {
  epoch += 1;
  pendingSessionTargets.clear();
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
    if (Array.isArray(parsed.sessions)) {
      for (const pair of parsed.sessions) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[1] || typeof pair[1] !== 'object') {
          continue;
        }
        const rawItem = pair[1] as Partial<PendingSessionTarget>;
        if (!validTarget(rawItem.target) || !isFreshTarget(rawItem.target, wm)) continue;
        const nextTarget = validTarget(rawItem.nextTarget) && isFreshTarget(rawItem.nextTarget, wm)
          ? { ...rawItem.nextTarget, deletionWatermark: wm } : undefined;
        pendingSessionTargets.set(pair[0], {
          target: { ...rawItem.target, deletionWatermark: wm },
          priorTurnId: optTurnId(rawItem.priorTurnId),
          boundTurnId: optTurnId(rawItem.boundTurnId),
          ...(nextTarget ? { nextTarget } : {}),
        });
      }
    }
    if (Array.isArray(parsed.scratch)) {
      for (const pair of parsed.scratch) {
        if (
          Array.isArray(pair) && typeof pair[0] === 'string' &&
          validTarget(pair[1]) && isFreshTarget(pair[1], wm) && !pendingSessionTargets.has(pair[0])
        ) {
          pendingSessionTargets.set(pair[0], {
            target: { ...pair[1], deletionWatermark: wm }, priorTurnId: null, boundTurnId: null,
          });
        }
      }
    }
    if (Array.isArray(parsed.witnesses)) {
      for (const item of parsed.witnesses) {
        if (
          !item || typeof item.turnId !== 'string' || typeof item.sessionId !== 'string' ||
          !validLevel(item.level) || !validTarget(item.target) || !isFreshTarget(item.target, wm)
        ) continue;
        const key = witnessKey(item.turnId, item.level);
        const target = { ...item.target, deletionWatermark: wm };
        if (item.phase === 'opened' && typeof item.displayRef === 'string' && item.displayRef) {
          witnesses.set(key, {
            key, sessionId: item.sessionId, turnId: item.turnId, level: item.level, target,
            phase: 'opened', displayRef: item.displayRef, shown: item.shown === true,
            syncing: false, syncFailed: true,
          });
        } else {
          witnesses.set(key, {
            key, sessionId: item.sessionId, turnId: item.turnId, level: item.level, target,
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

export function rememberSessionHintTarget(
  sessionId: string,
  target: PaperHintTarget,
  options?: {
    readonly priorTurnId?: string | null;
    readonly boundTurnId?: string | null;
    readonly nextTarget?: PaperHintTarget | undefined;
  },
) {
  ensureHydrated();
  const wm = observedDeletionWatermark();
  if (target.deletionWatermark && target.deletionWatermark !== wm) return;
  const nextTarget = options?.nextTarget && isFreshTarget(options.nextTarget, wm) &&
    !sameTarget(options.nextTarget, target)
    ? { ...options.nextTarget, deletionWatermark: wm } : undefined;
  pendingSessionTargets.set(sessionId, {
    target: { ...target, deletionWatermark: wm },
    priorTurnId: options?.priorTurnId ?? null,
    boundTurnId: options?.boundTurnId ?? null,
    ...(nextTarget ? { nextTarget } : {}),
  });
  persistStore();
  emit();
}

export function rememberScratchHintTarget(
  sessionId: string, target: PaperHintTarget, boundTurnId?: string | null,
) {
  rememberSessionHintTarget(sessionId, target, { priorTurnId: null, boundTurnId: boundTurnId ?? null });
}

function hasActiveTurnBinding(
  sessionId: string,
  existing: PendingSessionTarget,
  wm: string,
  sessionPending?: boolean,
): boolean {
  if (!existing.boundTurnId) return false;
  let sawBoundWitness = false;
  for (const entry of witnesses.values()) {
    if (entry.sessionId !== sessionId || entry.turnId !== existing.boundTurnId) continue;
    if (!isFreshTarget(entry.target, wm) || entry.terminal) continue;
    sawBoundWitness = true;
    if (entry.phase !== 'displayed') return true;
  }
  return !sawBoundWitness || Boolean(sessionPending);
}

export function ensureSessionHintTarget(
  sessionId: string,
  target: PaperHintTarget,
  options?: { readonly priorTurnId?: string | null; readonly pending?: boolean },
) {
  ensureHydrated();
  const wm = observedDeletionWatermark();
  if (target.deletionWatermark && target.deletionWatermark !== wm) return;
  const freshTarget: PaperHintTarget = { ...target, deletionWatermark: wm };
  const priorTurnId = options?.priorTurnId ?? null;
  const existing = pendingSessionTargets.get(sessionId);
  if (!existing || !isFreshTarget(existing.target, wm)) {
    rememberSessionHintTarget(sessionId, freshTarget, { priorTurnId });
    return;
  }
  if (sameTarget(existing.target, freshTarget)) {
    if (existing.nextTarget) {
      rememberSessionHintTarget(sessionId, existing.target, {
        priorTurnId: existing.priorTurnId ?? priorTurnId,
        boundTurnId: existing.boundTurnId ?? null,
      });
    }
    return;
  }
  if (hasActiveTurnBinding(sessionId, existing, wm, options?.pending)) {
    rememberSessionHintTarget(sessionId, existing.target, {
      priorTurnId: existing.priorTurnId ?? null,
      boundTurnId: existing.boundTurnId ?? null,
      nextTarget: freshTarget,
    });
    return;
  }
  rememberSessionHintTarget(sessionId, freshTarget, {
    priorTurnId: priorTurnId ?? existing.boundTurnId ?? existing.priorTurnId ?? null,
    boundTurnId: null,
  });
}

export function readSessionHintTarget(sessionId: string): PaperHintTarget | null {
  ensureHydrated();
  const wm = observedDeletionWatermark();
  const existing = pendingSessionTargets.get(sessionId);
  if (existing && isFreshTarget(existing.target, wm)) {
    return promotedSessionTarget(existing, wm);
  }
  for (const entry of witnesses.values()) {
    if (entry.sessionId === sessionId && isFreshTarget(entry.target, wm)) return entry.target;
  }
  return null;
}

export function resolveSubmitPaperHintTarget(
  sessionId: string | null, preferred?: PaperHintRef | null,
): PaperHintTarget | null {
  if (PAPER_ROUTE.test(location.pathname)) return readPaperHintTarget(preferred);
  return sessionId ? readSessionHintTarget(sessionId) : null;
}

function openWitness(
  sessionId: string, turnId: string, level: PaperHintLevel, target: PaperHintTarget, retryToken?: string,
) {
  ensureHydrated();
  const key = witnessKey(turnId, level);
  if (inFlightOpens.has(key)) return;
  const existing = witnesses.get(key);
  const liveWm = observedDeletionWatermark();
  if (
    existing && (existing.phase === 'opened' || existing.phase === 'displayed') &&
    isFreshTarget(existing.target, liveWm)
  ) return;
  let effectiveTarget = target;
  if (effectiveTarget.deletionWatermark && effectiveTarget.deletionWatermark !== liveWm) {
    const refreshed = PAPER_ROUTE.test(location.pathname) ? readPaperHintTarget() : null;
    if (refreshed && refreshed.deletionWatermark === liveWm) {
      effectiveTarget = refreshed;
    } else {
      witnesses.set(key, {
        key, sessionId, turnId, level, target: effectiveTarget, phase: 'open_failed',
        openError: WATERMARK_STALE_ERROR,
      });
      emit();
      return;
    }
  }
  const wm = effectiveTarget.deletionWatermark ?? liveWm;
  const boundTarget: PaperHintTarget = { ...effectiveTarget, deletionWatermark: wm };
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
    if (myEpoch !== epoch) return;
    if (observedDeletionWatermark() !== wm) {
      const stale = witnesses.get(key);
      if (stale && stale.phase !== 'displayed') {
        stale.phase = 'open_failed';
        stale.openError = WATERMARK_STALE_ERROR;
        emit();
      }
      return;
    }
    if (
      !result.recorded || result.phase !== 'opened' ||
      typeof result.displayRef !== 'string' || !result.displayRef ||
      result.paperRev !== boundTarget.paperRev || result.itemId !== boundTarget.itemId ||
      result.level !== level
    ) {
      throw new Error('提示回执不完整。');
    }
    const current = witnesses.get(key);
    if (!current || current.phase === 'displayed') return;
    current.phase = 'opened';
    current.displayRef = result.displayRef;
    current.openError = undefined;
    current.notReady = false;
    current.notReadyToken = undefined;
    current.syncing = false;
    current.syncFailed = false;
    for (const [otherKey, other] of witnesses) {
      if (otherKey !== key && other.turnId === turnId && other.phase === 'open_failed') {
        witnesses.delete(otherKey);
      }
    }
    persistStore();
    emit();
  }).catch(error => {
    if (myEpoch !== epoch) return;
    const current = witnesses.get(key);
    if (!current || current.phase === 'opened' || current.phase === 'displayed') return;
    if (observedDeletionWatermark() !== wm) {
      current.phase = 'open_failed';
      current.openError = WATERMARK_STALE_ERROR;
      emit();
      return;
    }
    const terminal = isTerminalError(error);
    const transientConflict = isTransientConflict(error);
    current.phase = 'open_failed';
    current.terminal = terminal;
    current.notReady = transientConflict;
    current.notReadyToken = transientConflict ? retryToken : undefined;
    current.openError = terminal
      ? '本题或会话状态已变化，暂不显示这条提示（不影响交卷）。'
      : transientConflict
        ? '同伴提示正在准备中，稍后将自动重试（不影响正常交卷）。'
        : '提示记录暂未确认，请重试（不影响正常交卷）。';
    if (terminal) clearMatchingSessionTarget(sessionId, boundTarget);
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
      const persisted = pendingSessionTargets.get(current.sessionId);
      if (
        persisted && sameTarget(persisted.target, current.target) &&
        (!persisted.boundTurnId || persisted.boundTurnId === current.turnId)
      ) {
        pendingSessionTargets.set(current.sessionId, {
          target: promotedSessionTarget(persisted, wm), priorTurnId: current.turnId, boundTurnId: null,
        });
      }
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
      clearMatchingSessionTarget(current.sessionId, current.target);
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
      if (
        entry.target.paperId !== paperId ||
        entry.target.paperRev !== paperRev ||
        entry.target.itemId !== itemId
      ) continue;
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
  const hintTargetRef = useRef<TrackedHintTarget | null>(null);
  const turns = session?.turns ?? [];
  const last = turns.at(-1);
  const sessionId = session?.id ?? '';
  const suppressed = isTurnOnly || Boolean(curiosity);
  const currentWm = observedDeletionWatermark();

  if (
    hintTargetRef.current &&
    (hintTargetRef.current.epoch !== epoch || !isFreshTarget(hintTargetRef.current.target, currentWm))
  ) {
    hintTargetRef.current = null;
  }

  useEffect(() => subscribeDeletionWatermark(() => { hintTargetRef.current = null; }, true), []);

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
    if (
      (session?.status === 'failed' || session?.status === 'unknown') &&
      session.currentTurnId && interruptedReply?.trim()
    ) {
      return { sessionId, turnId: session.currentTurnId, level: 'hint', kind: 'interrupted' };
    }
    return null;
  }, [suppressed, sessionId, session?.status, session?.currentTurnId, streamingReply, interruptedReply, last]);

  const retryToken = !candidate ? undefined
    : candidate.kind === 'ready' ? 'ready'
    : candidate.kind === 'streaming' ? `streaming:${streamingReply?.trim().length ?? 0}`
    : `interrupted:${interruptedReply?.trim().length ?? 0}`;

  const resolvedTarget: PaperHintTarget | null = useMemo(() => {
    if (!candidate) return null;
    const exact = witnesses.get(witnessKey(candidate.turnId, candidate.level));
    if (exact && isFreshTarget(exact.target, currentWm)) return exact.target;
    const sameTurn = findWitnessForTurn(candidate.turnId);
    if (sameTurn && isFreshTarget(sameTurn.target, currentWm)) return sameTurn.target;
    const persisted = pendingSessionTargets.get(candidate.sessionId);
    if (persisted && isFreshTarget(persisted.target, currentWm)) {
      if (persisted.priorTurnId === candidate.turnId) return null;
      if (!persisted.boundTurnId || persisted.boundTurnId === candidate.turnId) {
        return persisted.target;
      }
      if (session?.currentTurnId === candidate.turnId) {
        return (PAPER_ROUTE.test(location.pathname) ? readPaperHintTarget() : null) ??
          promotedSessionTarget(persisted, currentWm);
      }
    }
    const pending = hintTargetRef.current;
    if (
      pending &&
      pending.epoch === epoch &&
      isFreshTarget(pending.target, currentWm) &&
      pending.priorTurnId !== candidate.turnId &&
      (!pending.sessionId || pending.sessionId === candidate.sessionId) &&
      (!pending.boundTurnId || pending.boundTurnId === candidate.turnId)
    ) {
      return pending.target;
    }
    if (PAPER_ROUTE.test(location.pathname)) {
      return readPaperHintTarget();
    }
    return null;
  }, [candidate, session?.currentTurnId, version, currentWm]);

  const entryKey = candidate && resolvedTarget ? witnessKey(candidate.turnId, candidate.level) : null;
  const entry = entryKey ? witnesses.get(entryKey) : undefined;
  const freshEntry = entry && isFreshTarget(entry.target, currentWm) ? entry : undefined;

  const blockedTurn: HintOpenGateState | null = useMemo(() => {
    if (!active || suppressed || !candidate || !resolvedTarget) return null;
    if (freshEntry?.phase === 'opened' || freshEntry?.phase === 'displayed') return null;
    const target = resolvedTarget;
    return {
      turnId: candidate.turnId,
      phase: freshEntry?.phase === 'open_failed' ? 'open_failed' : 'opening',
      error: freshEntry?.openError,
      retry: () => {
        const retryTarget = PAPER_ROUTE.test(location.pathname) ? (readPaperHintTarget() ?? target) : target;
        openWitness(candidate.sessionId, candidate.turnId, candidate.level, retryTarget, retryToken);
      },
    };
  }, [active, suppressed, candidate, resolvedTarget, freshEntry?.phase, freshEntry?.openError, retryToken]);

  const gateForTurn = (turnId: string | undefined): HintOpenGateState | undefined => {
    if (!active || suppressed || !turnId) return undefined;
    if (candidate?.turnId === turnId) return blockedTurn ?? undefined;
    let stuck: WitnessEntry | undefined;
    for (const item of witnesses.values()) {
      if (item.turnId !== turnId) continue;
      if (item.phase === 'opened' || item.phase === 'displayed') return undefined;
      if (item.phase === 'opening' || item.phase === 'open_failed') stuck = item;
    }
    if (!stuck) return undefined;
    const entryRef = stuck;
    return {
      turnId,
      phase: entryRef.phase === 'open_failed' ? 'open_failed' : 'opening',
      error: entryRef.openError,
      retry: () => {
        const retryTarget = PAPER_ROUTE.test(location.pathname)
          ? (readPaperHintTarget() ?? entryRef.target) : entryRef.target;
        openWitness(entryRef.sessionId, entryRef.turnId, entryRef.level, retryTarget);
      },
    };
  };

  useEffect(() => {
    if (suppressed || !sessionId) return;
    const pending = hintTargetRef.current;
    if (pending && (pending.epoch !== epoch || !isFreshTarget(pending.target, currentWm))) {
      hintTargetRef.current = null;
    } else if (pending && !pending.sessionId) {
      pending.sessionId = sessionId;
      const boundTurnId = session?.currentTurnId && session.currentTurnId !== pending.priorTurnId
        ? session.currentTurnId : null;
      if (boundTurnId) pending.boundTurnId = boundTurnId;
      rememberSessionHintTarget(sessionId, pending.target, {
        priorTurnId: pending.priorTurnId, boundTurnId,
      });
    } else if (
      pending && pending.sessionId === sessionId && !pending.boundTurnId &&
      session?.currentTurnId && session.currentTurnId !== pending.priorTurnId
    ) {
      pending.boundTurnId = session.currentTurnId;
      rememberSessionHintTarget(sessionId, pending.target, {
        priorTurnId: pending.priorTurnId, boundTurnId: session.currentTurnId,
      });
    }
    const persistedTarget = pendingSessionTargets.get(sessionId);
    if (
      persistedTarget && isFreshTarget(persistedTarget.target, currentWm) &&
      persistedTarget.boundTurnId && session?.currentTurnId &&
      session.currentTurnId !== persistedTarget.boundTurnId &&
      session.currentTurnId !== persistedTarget.priorTurnId
    ) {
      const turnWitness = findWitnessForTurn(session.currentTurnId);
      const nextTarget =
        (turnWitness && isFreshTarget(turnWitness.target, currentWm) ? turnWitness.target : null) ??
        (PAPER_ROUTE.test(location.pathname) ? readPaperHintTarget() : null) ??
        promotedSessionTarget(persistedTarget, currentWm);
      if (pending && pending.sessionId === sessionId && pending.boundTurnId === persistedTarget.boundTurnId) {
        pending.priorTurnId = persistedTarget.boundTurnId;
        pending.boundTurnId = session.currentTurnId;
        pending.target = nextTarget;
      }
      rememberSessionHintTarget(sessionId, nextTarget, {
        priorTurnId: persistedTarget.boundTurnId,
        boundTurnId: session.currentTurnId,
      });
    }
    if (session?.status === 'ready' && last?.turnId) {
      const displayable = last.action === 'companion_reply' && !isCarePauseTurn(last) &&
        Boolean(last.message?.trim() || last.recall);
      if (!displayable) {
        const livePending = hintTargetRef.current;
        if (livePending && livePending.priorTurnId !== last.turnId) hintTargetRef.current = null;
        const persisted = pendingSessionTargets.get(sessionId);
        if (persisted && persisted.priorTurnId !== last.turnId) {
          if (PAPER_ROUTE.test(location.pathname)) {
            pendingSessionTargets.delete(sessionId);
          } else {
            pendingSessionTargets.set(sessionId, {
              target: promotedSessionTarget(persisted, currentWm), priorTurnId: last.turnId, boundTurnId: null,
            });
          }
          persistStore();
          emit();
        }
        return;
      }
    }
    if ((session?.status === 'failed' || session?.status === 'unknown') && !interruptedReply?.trim()) {
      const turnId = session.currentTurnId;
      if (turnId && !findWitnessForTurn(turnId)) {
        const livePending = hintTargetRef.current;
        if (livePending && livePending.priorTurnId !== turnId) hintTargetRef.current = null;
        const persisted = pendingSessionTargets.get(sessionId);
        if (persisted && persisted.priorTurnId !== turnId) {
          if (PAPER_ROUTE.test(location.pathname)) {
            pendingSessionTargets.delete(sessionId);
          } else {
            pendingSessionTargets.set(sessionId, {
              target: promotedSessionTarget(persisted, currentWm), priorTurnId: turnId, boundTurnId: null,
            });
          }
          persistStore();
          emit();
        }
      }
      return;
    }
    if (!active || !candidate || !resolvedTarget) return;
    const livePending = hintTargetRef.current;
    if (
      livePending && livePending.priorTurnId !== candidate.turnId &&
      sameTarget(livePending.target, resolvedTarget)
    ) {
      livePending.sessionId = candidate.sessionId;
      livePending.boundTurnId = candidate.turnId;
    }
    const existingPersisted = pendingSessionTargets.get(candidate.sessionId);
    if (
      existingPersisted?.priorTurnId !== candidate.turnId && (
        !existingPersisted || !isFreshTarget(existingPersisted.target, currentWm) ||
        !sameTarget(existingPersisted.target, resolvedTarget) ||
        existingPersisted.boundTurnId !== candidate.turnId
      )
    ) {
      const keepNext = existingPersisted && sameTarget(existingPersisted.target, resolvedTarget) &&
        existingPersisted.nextTarget && isFreshTarget(existingPersisted.nextTarget, currentWm)
        ? existingPersisted.nextTarget : undefined;
      rememberSessionHintTarget(candidate.sessionId, resolvedTarget, {
        priorTurnId: existingPersisted?.priorTurnId ?? livePending?.priorTurnId ?? null,
        boundTurnId: candidate.turnId,
        nextTarget: keepNext,
      });
    }
    const key = witnessKey(candidate.turnId, candidate.level);
    const current = witnesses.get(key);
    if (current && !isFreshTarget(current.target, currentWm)) {
      witnesses.delete(key);
      openWitness(candidate.sessionId, candidate.turnId, candidate.level, resolvedTarget, retryToken);
      if (candidate.kind === 'ready') {
        const created = witnesses.get(key);
        if (created) created.ready = true;
      }
      return;
    }
    if (!current) {
      openWitness(candidate.sessionId, candidate.turnId, candidate.level, resolvedTarget, retryToken);
      if (candidate.kind === 'ready') {
        const created = witnesses.get(key);
        if (created) created.ready = true;
      }
      return;
    }
    if (candidate.kind === 'ready') current.ready = true;
    if (
      current.phase === 'open_failed' && current.notReady && !current.terminal &&
      current.notReadyToken !== retryToken
    ) {
      openWitness(candidate.sessionId, candidate.turnId, candidate.level, resolvedTarget, retryToken);
      if (candidate.kind === 'ready') {
        const updated = witnesses.get(key);
        if (updated) updated.ready = true;
      }
      return;
    }
    if (current.phase === 'displayed' && candidate.kind === 'ready') {
      if (livePending && livePending.boundTurnId === candidate.turnId) hintTargetRef.current = null;
      const persisted = pendingSessionTargets.get(candidate.sessionId);
      if (
        persisted && sameTarget(persisted.target, resolvedTarget) &&
        persisted.priorTurnId !== candidate.turnId &&
        (!persisted.boundTurnId || persisted.boundTurnId === candidate.turnId)
      ) {
        pendingSessionTargets.set(candidate.sessionId, {
          target: promotedSessionTarget(persisted, currentWm), priorTurnId: candidate.turnId, boundTurnId: null,
        });
        persistStore();
        emit();
      }
    }
  }, [
    active, suppressed, sessionId, session?.status, session?.currentTurnId,
    last, interruptedReply, candidate, resolvedTarget, version, currentWm, retryToken,
  ]);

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
          if (
            !latest || latest.phase !== 'opened' || latest.terminal ||
            latest.syncing || latest.syncFailed
          ) return;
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
  }, [active, suppressed, entryKey, freshEntry?.phase, freshEntry?.terminal]);

  return {
    blockedTurn,
    gateForTurn,
    track: (paperTarget: PaperHintTarget | null) => {
      ensureHydrated();
      const sid = session?.id ?? null;
      const prevPersisted = sid ? pendingSessionTargets.get(sid) : undefined;
      hintTargetRef.current = paperTarget
        ? {
            epoch,
            sessionId: sid,
            priorTurnId: session?.currentTurnId ?? null,
            boundTurnId: null,
            target: paperTarget,
            hadPersisted: Boolean(prevPersisted),
            prevPersisted,
          }
        : null;
      if (sid && paperTarget) {
        rememberSessionHintTarget(sid, paperTarget, {
          priorTurnId: session?.currentTurnId ?? null, boundTurnId: null,
        });
      }
    },
    clearUnbound: () => {
      const pending = hintTargetRef.current;
      if (pending && !pending.boundTurnId) {
        if (pending.sessionId) {
          if (pending.prevPersisted) pendingSessionTargets.set(pending.sessionId, pending.prevPersisted);
          else if (!pending.hadPersisted) pendingSessionTargets.delete(pending.sessionId);
          persistStore();
          emit();
        }
        hintTargetRef.current = null;
      }
    },
  };
}
