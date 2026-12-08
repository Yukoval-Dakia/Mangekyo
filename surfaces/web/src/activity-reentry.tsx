import { useLayoutEffect, useState } from 'react';
import { remember, remembered } from './api';
import { isRecord, safeParseJson } from './shared/safe-values';

const ACTIVITY_EVENTS = ['input', 'focusin', 'pointerdown'] as const;

type CardProps = {
  slot: string; binding: string; itemId: string; label: string;
  onContinue: () => void; onCover?: () => void;
};

// Store departure metadata separately from editable text so pagehide cannot overwrite another tab's edits.
export function ActivityReentry({ slot, binding, itemId, label, onContinue, onCover }: CardProps) {
  const key = 'reentry:' + slot;
  const [offer, setOffer] = useState(false);
  useLayoutEffect(() => {
    let away = false;
    let lastActionAt = Date.now();
    const active = (event: Event) => {
      if (away) return;
      lastActionAt = Date.now();
      if (event.type === 'input') setOffer(false);
    };
    const arrive = () => {
      if (document.visibilityState !== 'visible') return;
      away = false;
      lastActionAt = Date.now();
      const prev = safeParseJson(remembered(key));
      setOffer(Boolean(isRecord(prev) && prev.binding === binding && prev.itemId === itemId &&
        Number.isSafeInteger(prev.lastActionAt) && (prev.lastActionAt as number) > 0 && Date.now() - (prev.lastActionAt as number) > 20 * 60_000));
    };
    const leave = () => {
      if (away) return;
      away = true;
      remember(key, JSON.stringify({ binding, itemId, lastActionAt }));
    };
    const visibility = () => { if (document.visibilityState === 'visible') arrive(); else leave(); };
    arrive();
    for (const type of ACTIVITY_EVENTS) document.addEventListener(type, active, true);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', arrive);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      leave();
      for (const type of ACTIVITY_EVENTS) document.removeEventListener(type, active, true);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', arrive);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [key, binding, itemId]);

  function dismiss(action?: () => void) {
    setOffer(false);
    remember(key, null);
    action?.();
  }
  if (!offer) return null;
  return (
    <div className="activity-reentry" aria-label="续场卡">
      <span {...{ elementtiming: 'activity-reentry' }}>{label}</span>
      <button type="button" className="text-button" onClick={() => dismiss(onContinue)}>继续这步</button>
      {onCover && <button type="button" className="text-button" onClick={() => dismiss(onCover)}>盖住重做</button>}
      <button type="button" className="text-button" onClick={() => dismiss()}>收起</button>
    </div>
  );
}
