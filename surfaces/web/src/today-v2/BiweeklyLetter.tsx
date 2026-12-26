import { useEffect, useState } from 'react';
import { api } from '../api';
import { Button } from '../ui';

type Letter = { first: string; second: string; past: string; present: string; undo_token?: string };

export function BiweeklyLetter({ timeZone }: { timeZone: string }) {
  const [letter, setLetter] = useState<Letter | null>(null);
  const [undo, setUndo] = useState<'idle' | 'pending' | 'done' | 'failed'>('idle');
  useEffect(() => {
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      void api<Letter | null>('/memory/continuity', {
        method: 'POST', body: { timeZone }, signal: ac.signal,
      }).then(value => { if (!ac.signal.aborted) setLetter(value); }).catch(() => {});
    }, 0);
    return () => { window.clearTimeout(timer); ac.abort(); };
  }, [timeZone]);
  if (!letter) return null;
  const keep = async (undo_token: string) => {
    setUndo('pending');
    try {
      await api('/memory/continuity/undo', { method: 'POST', body: { undo_token } });
      setUndo('done');
    } catch {
      setUndo('failed');
    }
  };
  return <details className="tv2-muted">
    <summary>这两周的一点变化</summary>
    <p>{letter.first} <a href={letter.past}>当时的题</a> · <a href={letter.present}>这次的题</a></p>
    <p>{undo === 'done' ? '已保留这条假设。' : letter.second}
      {letter.undo_token && undo !== 'done' && (
        <Button size="sm" variant="text" disabled={undo === 'pending'}
          onClick={() => void keep(letter.undo_token!)}>先保留这条</Button>
      )}
      {undo === 'failed' && <span role="alert">未能还原，请重试。</span>}
    </p>
  </details>;
}
