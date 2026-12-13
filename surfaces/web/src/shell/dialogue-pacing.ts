import { DIALOGUE_PACING, isDialogueWritingActive, type DialogueWritingSignals } from '@mangekyo/contracts';
import { useEffect, useState } from 'react';
import { PEN_SCRATCH_STATE_EVENT } from './desk-lens-events';

export type PacingWire = DialogueWritingSignals;
const { pauseStartMs, pauseEndMs, maxDraftRevisions } = DIALOGUE_PACING;
export const LEAVE_SPACE_HINT = '等你写完，随时叫我';

export function deriveLocalPacing(signals: PacingWire) {
  return isDialogueWritingActive(signals) ? 'leave_space' : 'active';
}

export function pacingWire(signals: PacingWire): PacingWire {
  const clamp = (value: number, max: number) => Math.max(0, Math.min(max, Math.trunc(value) || 0));
  return {
    draftRevisionCount: clamp(signals.draftRevisionCount, maxDraftRevisions),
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
    const start = setTimeout(() => setPause(pauseStartMs), pauseStartMs);
    const end = setTimeout(() => setPause(pauseEndMs), pauseEndMs);
    return () => {
      clearTimeout(start);
      clearTimeout(end);
    };
  }, [edit, hasDraft]);
  function recordEdit(deleting: boolean) {
    const at = Date.now();
    setEdit(prev => ({
      at, deleting, revisions: prev.revisions + Number(deleting && !prev.deleting),
      burst: at - prev.at < pauseStartMs ? prev.burst + 1 : 1,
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
    isScratching,
    draftRevisionCount: hasDraft && pause < pauseEndMs ? edit.burst : 0,
    thinkingPauseMs: hasDraft ? pause : 0,
  }) === 'leave_space';
  return { muted, metadata, recordEdit, reset };
}
