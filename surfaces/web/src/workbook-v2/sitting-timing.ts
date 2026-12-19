import { useCallback, useEffect, useRef } from 'react';
import { cloneTiming, type ItemTiming } from './sitting-draft.ts';

function listen(target: EventTarget, event: string, handler: EventListener) {
  target.addEventListener(event, handler);
  return () => target.removeEventListener(event, handler);
}

export function useSittingTiming(activeItemId: string | undefined, paused: boolean, onPersist: () => boolean) {
  const timingRef = useRef<Record<string, ItemTiming>>({});
  const activeRef = useRef<{ itemId: string; startedAt: number } | null>(null);
  const submitHoldRef = useRef(false);
  const persistRef = useRef(onPersist);
  persistRef.current = onPersist;

  const flush = useCallback((restart = false) => {
    const running = activeRef.current;
    if (!running) return;
    const now = Date.now();
    const prev = timingRef.current[running.itemId] ?? { ms: 0 };
    timingRef.current[running.itemId] = { ...prev, ms: prev.ms + Math.max(0, now - running.startedAt) };
    activeRef.current = restart && !submitHoldRef.current ? { itemId: running.itemId, startedAt: now } : null;
  }, []);

  const pause = useCallback(() => { flush(false); return persistRef.current(); }, [flush]);
  const holdForSubmit = useCallback(() => { submitHoldRef.current = true; return pause(); }, [pause]);
  const releaseSubmitHold = useCallback(() => { submitHoldRef.current = false; }, []);
  const seed = useCallback((timing?: Readonly<Record<string, ItemTiming>>) => {
    timingRef.current = cloneTiming(timing ?? {});
  }, []);
  const reset = useCallback(() => {
    timingRef.current = {};
    activeRef.current = null;
    submitHoldRef.current = false;
  }, []);
  const snapshot = useCallback(() => cloneTiming(timingRef.current), []);
  const switchItem = useCallback((fromId: string, toId: string, fromAnswered: boolean) => {
    flush(false);
    const prev = timingRef.current[fromId] ?? { ms: 0 };
    if (!fromAnswered) timingRef.current[fromId] = { ...prev, skipped: true };
    const next = timingRef.current[toId] ?? { ms: 0 };
    if (next.skipped) timingRef.current[toId] = { ...next, returned: true };
    return cloneTiming(timingRef.current);
  }, [flush]);

  useEffect(() => {
    if (paused || !activeItemId) { pause(); return; }
    const start = () => {
      if (document.visibilityState === 'visible' && !submitHoldRef.current && !activeRef.current) {
        activeRef.current = { itemId: activeItemId, startedAt: Date.now() };
      }
    };
    const onVisibility = () => (document.visibilityState === 'visible' ? start() : pause());
    start();
    const offs = [
      listen(document, 'visibilitychange', onVisibility), listen(window, 'blur', pause),
      listen(window, 'focus', start), listen(window, 'pagehide', pause),
    ];
    return () => { pause(); offs.forEach(off => off()); };
  }, [activeItemId, paused, pause]);

  return { timingRef, flush, pause, holdForSubmit, releaseSubmitHold, seed, reset, snapshot, switchItem };
}
