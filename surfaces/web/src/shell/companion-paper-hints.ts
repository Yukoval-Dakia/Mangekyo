import { useEffect, useRef } from 'react';
import { isCarePauseTurn, type Session } from '../api';
import { recordHintExposure } from '../workbook-v2/api';

export const PAPER_ROUTE = /^\/papers\/([0-9A-HJKMNP-TV-Z]{26})/;

export type PaperHintRef = { readonly paperId?: string | undefined; readonly itemId?: string | undefined };
export type PaperHintTarget = { readonly paperId: string; readonly paperRev: number; readonly itemId: string };
const pendingScratchHintTargets = new Map<string, PaperHintTarget>();

export function readPaperHintTarget(preferred?: PaperHintRef | null): PaperHintTarget | null {
  const paperId = PAPER_ROUTE.exec(location.pathname)?.[1];
  if (!paperId) return null;
  const question = document.querySelector<HTMLElement>('[data-wbv2-question-id]');
  const paperRev = Number(question?.dataset.wbv2PaperRev);
  if (question?.dataset.wbv2PaperId !== paperId || !Number.isSafeInteger(paperRev) || paperRev < 1) return null;
  if (preferred) {
    if (preferred.paperId && preferred.paperId !== paperId) return null;
    if (preferred.itemId) return { paperId, paperRev, itemId: preferred.itemId };
  }
  const itemId = question?.dataset.wbv2QuestionId;
  return itemId ? { paperId, paperRev, itemId } : null;
}

export function rememberScratchHintTarget(sessionId: string, target: PaperHintTarget) {
  pendingScratchHintTargets.set(sessionId, target);
}

export function usePaperHintExposure(session: Session | null | undefined, active: boolean, isTurnOnly: boolean) {
  const hintTargetRef = useRef<{ priorTurnId: string | null; target: PaperHintTarget } | null>(null);
  const recordedHintsRef = useRef<Set<string>>(new Set());
  const turns = session?.turns ?? [];
  useEffect(() => {
    if (!active || isTurnOnly || session?.status !== 'ready') return;
    const last = turns.at(-1);
    if (!last?.turnId) return;
    const fromScratch = session.id ? pendingScratchHintTargets.get(session.id) : undefined;
    const pendingTarget = hintTargetRef.current;
    const target = fromScratch ?? (pendingTarget && pendingTarget.priorTurnId !== last.turnId ? pendingTarget.target : null);
    if (!target) return;
    if (fromScratch && session.id) pendingScratchHintTargets.delete(session.id);
    if (pendingTarget && pendingTarget.priorTurnId !== last.turnId) hintTargetRef.current = null;
    if (last.action !== 'companion_reply' || isCarePauseTurn(last) || !last.message?.trim()) return;
    if (last.hintRung !== 1 && last.hintRung !== 2 && last.hintRung !== 3) return;
    const key = `${last.turnId}:${last.hintRung}`;
    if (recordedHintsRef.current.has(key)) return;
    recordedHintsRef.current.add(key);
    const level = last.hintRung === 1 ? 'hint_l1' : last.hintRung === 2 ? 'hint_l2' : 'solution';
    void recordHintExposure(target.paperId, {
      itemId: target.itemId, paperRev: target.paperRev, level, companionPrompt: true,
    }).catch(() => {});
  }, [active, isTurnOnly, session?.id, session?.status, turns]);

  return (paperTarget: PaperHintTarget | null) => {
    hintTargetRef.current = paperTarget ? { priorTurnId: session?.currentTurnId ?? null, target: paperTarget } : null;
  };
}
