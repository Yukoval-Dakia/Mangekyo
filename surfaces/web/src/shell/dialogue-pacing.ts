import { useEffect, useState } from 'react';

/** Scalar-only micro signals sent alongside a turn; draft text and keystroke streams never leave the browser. */
export type PacingWire = { readonly draftRevisionCount: number; readonly thinkingPauseMs: number; readonly isScratching: boolean };
export type LeaveSpaceSignals = PacingWire;
export type LocalPacingState = 'leave_space' | 'active';

const DRAFT_REVISION_BURST = 3;
const THINKING_PAUSE_MS = 2500;
const THINKING_PAUSE_MAX_MS = 90_000;
export const LEAVE_SPACE_HINT = '等你写完，随时叫我';

/** Pure front-end gate for productive silence; mirrors `deriveDialoguePacingMode`'s leave_space branch. */
export function deriveLocalPacing(signals: LeaveSpaceSignals): LocalPacingState {
  const pausing = signals.thinkingPauseMs >= THINKING_PAUSE_MS && signals.thinkingPauseMs < THINKING_PAUSE_MAX_MS;
  return signals.isScratching || signals.draftRevisionCount >= DRAFT_REVISION_BURST || pausing ? 'leave_space' : 'active';
}

/** Only these three scalars ever go on the wire; anything else on the input is dropped. */
export function pacingWire(signals: LeaveSpaceSignals): PacingWire {
  const clamp = (value: number, max: number) => Math.max(0, Math.min(max, Math.trunc(value) || 0));
  return { draftRevisionCount: clamp(signals.draftRevisionCount, 10_000), thinkingPauseMs: clamp(signals.thinkingPauseMs, 3_600_000), isScratching: signals.isScratching === true };
}

/** Tracks revision bursts and thinking pauses; it only holds counts and timestamps, never the draft text. */
export function useLeaveSpaceGate(draftText: string, scratchOpen: boolean): LeaveSpaceSignals {
  const [signals, setSignals] = useState({ revisionCount: 0, pauseMs: 0 });
  useEffect(() => {
    setSignals(prev => ({ revisionCount: prev.revisionCount + 1, pauseMs: 0 }));
    const startedAt = Date.now();
    const timer = setInterval(() => setSignals(prev => ({ ...prev, pauseMs: Date.now() - startedAt })), 500);
    const calm = setTimeout(() => setSignals(prev => ({ ...prev, revisionCount: 0 })), 8000);
    return () => { clearInterval(timer); clearTimeout(calm); };
  }, [draftText]);
  return { isScratching: scratchOpen, draftRevisionCount: signals.revisionCount, thinkingPauseMs: signals.pauseMs };
}
