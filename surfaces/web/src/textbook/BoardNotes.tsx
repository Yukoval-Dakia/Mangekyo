import { proposalChanged, subscribeProposals } from '../proposal-events';
import { useState } from 'react';
import { apiPost } from '../api';
import { MathLabel } from '../math-text';
import { useLiveResource } from '../ui/useLiveResource';
import './board-notes.css';

export type BoardAnchor = { id: string; page: number; summary: string; emphasis?: string };
type BoardLink = {
  materialId: string; targetKind: 'chapter' | 'concept'; targetId: string; targetTitle: string; title: string;
  proposalId: string; edgeId?: string; undoToken?: string; anchors: readonly BoardAnchor[];
};

export function BoardAnchors({ materialId, anchors }: { materialId: string; anchors: readonly BoardAnchor[] }) {
  const [selected, select] = useState('');
  return <div className="board-anchors">
    {anchors.map(anchor => {
      const open = selected === anchor.id;
      const src = '/api/papers/blind-drop/' + encodeURIComponent(materialId) + '/diagram/' + encodeURIComponent(anchor.id);
      return <div key={anchor.id}>
        <button type="button" className="text-button" aria-expanded={open} onClick={() => select(open ? '' : anchor.id)}>
          第 {anchor.page} 页 · {anchor.emphasis && anchor.emphasis + ' · '}
          <MathLabel text={anchor.summary} />
        </button>
        {open && <a href={src} target="_blank" rel="noreferrer" aria-label="放大查看板书">
          <img alt={anchor.summary} src={src} />
        </a>}
      </div>;
    })}
  </div>;
}

export function BoardNotes({ id, mode }: { id: string; mode: 'rail' | 'material' | 'backtrace' | 'concept' }) {
  const resource = useLiveResource<BoardLink[]>({
    subscribe: subscribeProposals, path: '/board-notes/' + encodeURIComponent(id), keepStaleOnError: false, refreshOnFocus: true,
    watchDeletionWatermark: true, pollIntervalMs: 5000,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function decide(link: BoardLink, decision: 'accept' | 'reject' | 'undo') {
    setBusy(true);
    setError('');
    try {
      const result = decision === 'undo'
        ? await apiPost<{ status: string }>('/workspace/relations/' + link.edgeId + '/undo', { undo_token: link.undoToken })
        : await apiPost<{ status: string }>('/proposals/' + link.proposalId + '/' + decision, {});
      if (result.status === 'expired') setError('原件或教材已变化，请重新打开。');
    } catch { setError('关联已变化，请刷新后再试。'); }
    finally {
      proposalChanged.dispatch();
      setBusy(false);
    }
  }
  if (resource.error || !Array.isArray(resource.data)) return null;
  const links = resource.data.filter(link => link.edgeId || mode === 'rail' || mode === 'concept');
  if (!links.length && !error) return null;
  return <section className="board-notes" aria-label="课堂板书与笔记">
    {links.map(link => <div key={link.proposalId}>
      {!link.edgeId ? <>
        <strong>课堂板书 · 待确认</strong>
        <p>收到一张课堂笔记，是否将原图挂到「{link.targetTitle}」？</p>
        <button type="button" className="tonal-button" disabled={busy} onClick={() => decide(link, 'accept')}>采纳</button>
        <button type="button" className="text-button" disabled={busy} onClick={() => decide(link, 'reject')}>忽略</button>
      </> : mode === 'material' ? (
        <a href={(link.targetKind === 'chapter' ? '/textbooks/page#textbook=' : '/materials?tab=concepts&concept=') + link.targetId}>
          已关联 · {link.targetTitle}
        </a>
      ) : <a href={'/materials/saved/' + link.materialId}>查看原件 · {link.title}</a>}
      {mode !== 'material' && <BoardAnchors materialId={link.materialId} anchors={link.anchors} />}
      {link.edgeId && mode !== 'backtrace' &&
        <button type="button" className="text-button" disabled={busy} onClick={() => decide(link, 'undo')}>撤销关联</button>}
    </div>)}
    {error && <p role="status">{error}</p>}
  </section>;
}
