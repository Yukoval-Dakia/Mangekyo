import { useEffect, useState } from 'react';
import { PEN_SCRATCH_STATE_EVENT } from './desk-lens-events';

export type PacingWire = { readonly draftRevisionCount: number; readonly thinkingPauseMs: number; readonly isScratching: boolean };
export const LEAVE_SPACE_HINT = '等你写完，随时叫我';
const pauseStart = 2500;
const pauseEnd = 90_000;

export function deriveLocalPacing(signals: PacingWire) {
  const pausing = signals.thinkingPauseMs >= pauseStart && signals.thinkingPauseMs < pauseEnd;
  return signals.isScratching || signals.draftRevisionCount >= 3 || pausing ? 'leave_space' : 'active';
}

export function pacingWire(signals: PacingWire): PacingWire {
  const clamp = (value: number, max: number) => Math.max(0, Math.min(max, Math.trunc(value) || 0));
  return {
    draftRevisionCount: clamp(signals.draftRevisionCount, 10_000),
    thinkingPauseMs: clamp(signals.thinkingPauseMs, 3_600_000),
    isScratching: signals.isScratching === true,
  };
}

// A run of backspaces counts once. Ordinary typing can mute local hints without implying frustration.
const emptyEdit = { at: 0, revisions: 0, deleting: false, burst: 0 };
export function useLeaveSpaceGate(scope: string, hasDraft: boolean) {
  const [isScratching, setScratching] = useState(false);
  const [edit, setEdit] = useState(emptyEdit);
  const [pause, setPause] = useState(0);
  useEffect(() => {
    const onPen = (event: Event) => setScratching((event as CustomEvent).detail?.writing === true);
    window.addEventListener(PEN_SCRATCH_STATE_EVENT, onPen);
    return () => window.removeEventListener(PEN_SCRATCH_STATE_EVENT, onPen);
  }, []);
  useEffect(() => {
    setEdit(emptyEdit);
  }, [scope]);
  useEffect(() => {
    setPause(0);
    if (!edit.at || !hasDraft) return;
    const start = setTimeout(() => setPause(pauseStart), pauseStart);
    const end = setTimeout(() => setPause(pauseEnd), pauseEnd);
    return () => { clearTimeout(start); clearTimeout(end); };
  }, [edit, hasDraft]);
  function recordEdit(deleting: boolean) {
    const at = Date.now();
    setEdit(prev => ({
      at, deleting, revisions: prev.revisions + Number(deleting && !prev.deleting),
      burst: at - prev.at < pauseStart ? prev.burst + 1 : 1,
    }));
  }
  function metadata() {
    if (!edit.at && !isScratching) return undefined;
    return pacingWire({
      isScratching, draftRevisionCount: edit.revisions, thinkingPauseMs: edit.at ? Date.now() - edit.at : 0,
    });
  }
  function reset() {
    setEdit(emptyEdit);
  }
  const muted = deriveLocalPacing({
    isScratching, draftRevisionCount: hasDraft && pause < pauseEnd ? edit.burst : 0, thinkingPauseMs: hasDraft ? pause : 0,
  }) === 'leave_space';
  return { muted, metadata, recordEdit, reset };
}
