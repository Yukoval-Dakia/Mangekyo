import { useEffect, useRef, useState } from 'react';
import MathText from '../math-text.tsx';
import { Button } from '../ui';
import { bypassStuck, recordHintExposure } from './api.ts';
import type { StuckReorientation } from './types.ts';

export function StuckReorientationRow({
  offer, paperId, paperRev, itemId, attemptRef, hasHint, onStep,
}: {
  offer: StuckReorientation; paperId: string; paperRev: number; itemId: string;
  attemptRef: { id: string; rev: number }; hasHint: boolean; onStep: () => void;
}) {
  const [state, setState] = useState<'ready' | 'busy' | 'failed' | 'saved' | 'hidden'>('ready');
  const [hint, setHint] = useState('');
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    const hide = () => { active.current = false; setState('hidden'); };
    window.addEventListener('mangekyo:care-pause-changed', hide);
    const night = new Date();
    const timer = window.setTimeout(hide, Math.max(0, night.setHours(21, 30, 0, 0) - Date.now()));
    return () => {
      active.current = false;
      window.clearTimeout(timer);
      window.removeEventListener('mangekyo:care-pause-changed', hide);
    };
  }, []);
  async function choose(bypass: boolean) {
    if (!active.current || state === 'busy') return;
    setState('busy');
    try {
      if (bypass) {
        const saved = await bypassStuck(paperId, {
          itemId, paperRev, attemptRef, token: offer.token, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
        if (!saved.recorded || !saved.undo_token) throw new Error();
        if (active.current) setState('saved');
        return;
      }
      if (!hasHint) {
        onStep();
        setState('hidden');
        return;
      }
      const result = await recordHintExposure(paperId, { paperRev, itemId, level: 'hint_l1' });
      if (!active.current) return;
      if (
        !result.recorded || result.paperRev !== paperRev ||
        result.itemId !== itemId || result.level !== 'hint_l1' || !result.text
      ) {
        throw new Error();
      }
      setHint(result.text);
      setState('hidden');
    } catch {
      if (active.current) setState('failed');
    }
  }
  if (hint) return <MathText text={hint} />;
  if (state === 'hidden') return null;
  if (state === 'saved') return <small role="status">已记下，可在<a href="/me/memory">我的记忆</a>撤销。</small>;
  return (
    <div className="wbv2-reorientation">
      <span>{state === 'failed' ? '暂未完成，请重试。' : offer.line}</span>
      <Button variant="text" size="sm" disabled={state === 'busy'} onClick={() => choose(true)}>{offer.exits.bypass}</Button>
      <Button variant="text" size="sm" disabled={state === 'busy'} onClick={() => choose(false)}>{offer.exits.push}</Button>
    </div>
  );
}
