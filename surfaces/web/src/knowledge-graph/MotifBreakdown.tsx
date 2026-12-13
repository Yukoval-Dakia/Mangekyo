import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatLearnerError, type Turn } from '../api';
import { openDeskLens, type MotifAnchor } from '../shell/desk-lens-events';
import { Button, useLiveResource } from '../ui';
import { defineWindowEvent } from '../ui/event-bus';
import type { MotifCardView } from './MotifContrastWidgets';
import './motif-contrast.css';

type Pair = MotifCardView & { edgeId: string };
type Note = { id: string; edgeId: string; text: string };
type Shelf = { pairs: Pair[]; notes: Note[]; canOffer: boolean };
type Offer = MotifAnchor & { title: string; prompt: string; skeletonLine: string; inviteLine: string };
const saved = defineWindowEvent('mangekyo:motif-note-saved');
const base = '/knowledge/graph/motif-';
const subscribe = (reload: () => void) => {
  const refresh = () => reload();
  window.addEventListener(saved.name, refresh);
  return () => window.removeEventListener(saved.name, refresh);
};

export function useMotifBreakdown(enabled: boolean, pageId?: string) {
  const { data, error } = useLiveResource<Shelf>({
    path: base + 'notes' + (pageId ? '?pageId=' + encodeURIComponent(pageId) : ''),
    enabled, subscribe, watchDeletionWatermark: true, refreshOnFocus: true, keepStaleOnError: false,
  });
  const [offer, setOffer] = useState<Offer | null>();
  const [problem, setProblem] = useState('');
  const requesting = useRef(false);
  const invite = useCallback(async (edgeId: string) => {
    if (requesting.current) return;
    requesting.current = true;
    try {
      setProblem('');
      setOffer(await api<Offer | null>(base + 'prompt', { method: 'POST', body: { edgeId, pageId } }));
    } catch (err) {
      setProblem(formatLearnerError(err, '暂时无法读取边界提示。'));
    } finally {
      requesting.current = false;
    }
  }, [pageId]);
  const shelf = error || !enabled ? undefined : data;
  const pairs = shelf?.pairs ?? [];
  const notes = shelf?.notes ?? [];
  const canOffer = shelf?.canOffer && offer === undefined;
  const first = canOffer && pairs.find(pair => !notes.some(note => note.edgeId === pair.edgeId));
  useEffect(() => {
    if (pageId && first && !problem) void invite(first.edgeId);
  }, [first, pageId, invite, problem]);
  return { pairs, notes, offer, canOffer, invite, problem, dismiss: () => setOffer(null) };
}

export function MotifBoundary({ state, edgeIds }: {
  state: ReturnType<typeof useMotifBreakdown>; edgeIds?: readonly string[] | undefined;
}) {
  const { pairs, notes, offer, canOffer, invite, problem, dismiss } = state;
  return <>
    {pairs.filter(pair => !edgeIds || edgeIds.includes(pair.edgeId)).map(pair => {
      const label = pair.members.map(member => member.title).join(' ↔ ');
      const entries = notes.filter(note => note.edgeId === pair.edgeId);
      const target = offer?.edgeId === pair.edgeId && !entries.length ? offer : null;
      return <div key={pair.edgeId} className="mc-stack">
        {entries.map(note => <aside className="mc-box mc-box--break" key={note.id}>
          <h4>跨域边界笔记 · {label}</h4>
          <p className="mc-text">{note.text}</p>
        </aside>)}
        {edgeIds && canOffer && !entries.length && (
          <Button size="sm" variant="text" onClick={() => void invite(pair.edgeId)}>拆类比边界 · {label}</Button>
        )}
        {target && <aside className="mc-box" aria-label="跨域边界共创引子">
          <p className="mc-text">{target.skeletonLine}</p>
          <p className="mc-muted">{target.inviteLine}</p>
          <div className="mc-chip-row">
            <Button size="sm" variant="tonal" onClick={() => openDeskLens('companion', {
              title: target.title, prompt: target.prompt,
              motif: { edgeId: target.edgeId, day: target.day, pageId: target.pageId },
            })}>和同伴举反例</Button>
            <Button size="sm" variant="text" onClick={dismiss}>今天先收起</Button>
          </div>
        </aside>}
      </div>;
    })}
    {edgeIds && problem && <p role="alert" className="mc-muted">{problem}</p>}
  </>;
}

export async function checkMotifQuote(anchor: MotifAnchor, quote: string) {
  const view = await api<Offer>(base + 'probe', { method: 'POST', body: anchor });
  return !quote || quote === `【${view.title}】\n${view.prompt}`;
}

export function MotifNoteConfirmation({ anchor, turn }: { anchor: MotifAnchor; turn: Turn }) {
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'dismissed'>('idle');
  const [error, setError] = useState('');
  const { turnId, message, answer } = turn;
  if (turn.action !== 'companion_reply' || turn.carePause || !turnId || !answer || status === 'dismissed' ||
      !/(?:^|\n)「反例成立」$/.test(message.trim())) return null;
  const note = answer.startsWith('【拆类比边界】') ? answer.split('\n\n').slice(1).join('\n\n').trim() : answer.trim();
  if (!note) return null;
  async function confirm() {
    setStatus('saving');
    setError('');
    try {
      await api(base + 'evidence', { method: 'POST', body: { ...anchor, turnId, confirmed: true } });
      setStatus('saved');
      saved.dispatch();
    } catch (err) {
      setError(formatLearnerError(err, '笔记没有保存，请重新打开核对。'));
      setStatus('idle');
    }
  }
  if (status === 'saved') return <p role="status">已记入图谱，关联教材会同步显示。</p>;
  return <aside className="mc-box" aria-label="确认跨域边界笔记">
    <p className="mc-muted">确认后，这句原话会显示在图谱和两端教材中。</p>
    <p className="mc-text">{note}</p>
    <div className="mc-chip-row">
      <Button size="sm" variant="tonal" disabled={status === 'saving'} onClick={() => void confirm()}>记入这条跨域边界笔记</Button>
      <Button size="sm" variant="text" disabled={status === 'saving'} onClick={() => setStatus('dismissed')}>暂不记入</Button>
    </div>
    {error && <p role="alert">{error}</p>}
  </aside>;
}
