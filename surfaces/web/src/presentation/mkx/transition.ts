import { useLayoutEffect, useRef } from 'react';
import type { Values } from './bindings.ts';

export function reducedMotion() {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

// Invert x(t) for cubic-bezier(0.2, 0, 0, 1), then evaluate y(t).
function ease(progress: number) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 20; i++) {
    const t = (lo + hi) / 2;
    if (0.6 * t * (1 - t) ** 2 + t ** 3 < progress) lo = t;
    else hi = t;
  }
  return lo * lo * (3 - 2 * lo);
}

export function usePresetTransition(commit: (patch: Values) => void, source: unknown) {
  const latest = useRef(commit);
  useLayoutEffect(() => { latest.current = commit; });
  const pending = useRef<(() => void) | undefined>(undefined);
  function cancel() {
    pending.current?.();
    pending.current = undefined;
  }
  useLayoutEffect(() => cancel, [source]);

  function apply(from: Values, target: Values, ms = 0) {
    cancel();
    const duration = Math.min(1200, ms);
    const keys = Object.keys(target).filter(key => Number.isFinite(from[key]) && from[key] !== target[key]);
    if (!keys.length || !(duration > 0) || document.hidden || reducedMotion()) return commit(target);

    const start = performance.now();
    function finish() {
      cancel();
      latest.current(target);
    }
    function visibility() {
      if (document.hidden) finish();
    }
    function tick(now: number) {
      const progress = Math.max(0, now - start) / duration;
      if (progress >= 1 || document.hidden || reducedMotion()) return finish();
      const t = ease(progress);
      const patch = { ...target };
      for (const key of keys) patch[key] = (1 - t) * from[key]! + t * target[key]!;
      frame = requestAnimationFrame(tick);
      latest.current(patch);
    }
    let frame = requestAnimationFrame(tick);
    document.addEventListener('visibilitychange', visibility);
    pending.current = () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', visibility);
    };
  }
  return { apply, cancel };
}
