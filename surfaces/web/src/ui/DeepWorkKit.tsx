import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { api } from '../api';
import { isImeComposing, isTextEditingTarget } from './ime';
import { runOptimisticUndoAction } from './UndoToast';
import './deep-work-kit.css';

type PreviewData = { hidden: true } | { hidden: false; title: string; summary: string; spoilerProtected?: boolean; witnesses?: readonly { id: string }[] };
export type TriageAction = 'keep' | 'defer' | 'archive';
export type TriageItem = { readonly id: string; readonly title: string; readonly detail?: string };
export const formatCalmBadgeCount = (n: number) => Math.min(1, Math.max(0, Math.trunc(n)));
const TRIAGE_KEYS: Record<string, TriageAction> = { a: 'keep', l: 'defer', z: 'archive' };
const readMem = (k: string): { scrollY?: number; activeId?: string } => { try { return JSON.parse(sessionStorage.getItem(k) ?? '{}') as { scrollY?: number; activeId?: string }; } catch { return {}; } };
export function HoverPreviewCard({ kind, id, editing, children }: { kind: string; id: string; editing?: boolean; children: ReactNode }) {
  const [data, setData] = useState<PreviewData | null>(null);
  const timer = useRef<number | null>(null);
  const cancel = (hide = false) => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    if (hide) setData(null);
  };
  useEffect(() => () => cancel(), []);
  const start = (e: MouseEvent<HTMLSpanElement> | null) => {
    if ((editing || isTextEditingTarget(document.activeElement) || e?.currentTarget.closest('[data-editing="true"]')) && !(e && (e.metaKey || e.ctrlKey))) return;
    cancel();
    timer.current = window.setTimeout(() => void api<PreviewData>(`/bus/resolve?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`).then(r => setData(r.hidden ? null : r)).catch(() => setData(null)), 250);
  };
  return <span className="dw-hover-wrap" onMouseEnter={start} onMouseLeave={() => cancel(true)} onFocus={() => start(null)} onBlur={() => cancel(true)}>{children}{data && !data.hidden && <span className="dw-hover-card" role="tooltip"><strong>{data.title}</strong><span className="dw-hover-summary">{data.summary}</span><span className="dw-hover-meta">{data.spoilerProtected && <em className="dw-pill">未作答·防剧透</em>}{data.witnesses?.length ? <span>依据 {data.witnesses.length} 条</span> : null}</span></span>}</span>;
}
export function SelectionAskBar({ scopeSelector = '[data-ask-scope]', pageTitle = '当前阅读', defaultRev, onAsk }: { scopeSelector?: string; pageTitle?: string; defaultRev?: number; onAsk?: (cite: { text: string; blockId?: string; rev?: number }) => void }) {
  const [sel, setSel] = useState<{ text: string; x: number; y: number; blockId?: string; rev?: number } | null>(null);
  useEffect(() => {
    const onChange = () => {
      const s = window.getSelection();
      const text = s?.toString().trim() ?? '';
      const node = s && s.rangeCount > 0 ? (s.anchorNode instanceof Element ? s.anchorNode : s.anchorNode?.parentElement) : null;
      if (text.length < 2 || !node?.closest(scopeSelector)) return setSel(null);
      const rect = s!.getRangeAt(0).getBoundingClientRect();
      const blockId = node.closest<HTMLElement>('[data-block-id]')?.dataset.blockId;
      const revRaw = Number(node.closest<HTMLElement>('[data-page-rev]')?.dataset.pageRev);
      const rev = Number.isInteger(revRaw) && revRaw > 0 ? revRaw : defaultRev;
      const vw = typeof window !== 'undefined' ? window.innerWidth : 375;
      const x = vw <= 176 ? vw / 2 : Math.min(vw - 88, Math.max(88, rect.left + rect.width / 2));
      setSel({ text: text.slice(0, 280), x, y: Math.max(12, rect.top - 42), ...(blockId ? { blockId } : {}), ...(rev ? { rev } : {}) });
    };
    document.addEventListener('selectionchange', onChange);
    return () => document.removeEventListener('selectionchange', onChange);
  }, [scopeSelector, defaultRev]);
  if (!sel) return null;
  const ask = () => {
    window.dispatchEvent(new CustomEvent('mangekyo:cite-to-companion', { detail: { title: `${pageTitle}${sel.blockId ? `（块 ${sel.blockId}${sel.rev ? ` · v${sel.rev}` : ''}）` : ''}`, text: sel.text } }));
    onAsk?.({ text: sel.text, ...(sel.blockId ? { blockId: sel.blockId } : {}), ...(sel.rev ? { rev: sel.rev } : {}) });
    setSel(null);
  };
  return <button type="button" className="dw-ask-bar" style={{ left: sel.x, top: sel.y }} onMouseDown={e => e.preventDefault()} onClick={ask}>带版本锚点问同伴</button>;
}
export function InlineDiffView({ before, after, sticky, onAccept, onReject, onUndo }: { before: string; after: string; sticky?: boolean; onAccept?: () => void; onReject?: () => void; onUndo?: () => void }) {
  const hold = (e: MouseEvent<HTMLButtonElement>) => e.preventDefault();
  return <aside className="dw-diff" aria-label="行内修订建议"><div className="dw-diff-head"><span>L2 修订建议</span>{sticky && <em className="dw-pill">手写保护·不覆盖</em>}</div>{before !== after && <div className="dw-diff-body"><del>{before}</del><ins>{after}</ins></div>}<div className="dw-diff-actions">{onAccept && <button type="button" onMouseDown={hold} onClick={onAccept}>采纳</button>}{onReject && <button type="button" onMouseDown={hold} onClick={onReject}>拒绝</button>}{onUndo && <button type="button" onMouseDown={hold} onClick={onUndo}>撤回</button>}</div></aside>;
}

export interface InlineDiffAnchorProps {
  before: string; after: string; sticky?: boolean; pendingLabel?: string; acceptedLabel?: string; rejectedLabel?: string;
  onApplyAccept: () => Promise<string | void>; onUndoAccept?: (undoToken?: string) => Promise<void> | void;
  onApplyReject?: () => Promise<void> | void; onSettled?: (decision: 'accepted' | 'rejected') => void;
}

export function InlineDiffAnchor({
  before, after, sticky, pendingLabel = '正在应用修订…', acceptedLabel = '已采纳行内修订',
  rejectedLabel = '已保留原文', onApplyAccept, onUndoAccept, onApplyReject, onSettled,
}: InlineDiffAnchorProps) {
  const [settled, setSettled] = useState<'accepted' | 'rejected' | null>(null);
  if (settled) return null;
  const runDecision = (decision: 'accepted' | 'rejected') => {
    const isAccept = decision === 'accepted';
    void runOptimisticUndoAction({
      pendingMessage: isAccept ? pendingLabel : '正在忽略修订…',
      successMessage: isAccept ? acceptedLabel : rejectedLabel,
      applyOptimistic: () => setSettled(decision),
      rollback: () => setSettled(null),
      execute: isAccept ? onApplyAccept : async () => { await onApplyReject?.(); },
      ...(isAccept && onUndoAccept ? {
        getUndoToken: (res: string | void) => (typeof res === 'string' ? res : undefined),
        onUndo: async (token?: string) => { await onUndoAccept(token); setSettled(null); },
      } : {}),
    }).then(r => { if (r.ok) onSettled?.(decision); });
  };
  return (
    <InlineDiffView
      before={before} after={after} {...(sticky ? { sticky } : {})}
      onAccept={() => runDecision('accepted')}
      {...(onApplyReject ? { onReject: () => runDecision('rejected') } : {})}
    />
  );
}
export function TriageFlow({ items, autoAdvance: initAuto = true, onDecision }: { items: readonly TriageItem[]; autoAdvance?: boolean; onDecision: (item: TriageItem, action: TriageAction) => void }) {
  const [idx, setIdx] = useState(0);
  const [autoAdvance, setAutoAdvance] = useState(initAuto);
  const current = items[Math.min(idx, Math.max(0, items.length - 1))];
  const decide = useCallback((action: TriageAction) => {
    if (!current) return;
    onDecision(current, action);
    if (autoAdvance) setIdx(i => Math.min(i + 1, Math.max(0, items.length - 1)));
  }, [current, onDecision, autoAdvance, items.length]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      const action = !isImeComposing(e) && !isTextEditingTarget(e.target) && !e.metaKey && !e.ctrlKey && !e.altKey ? TRIAGE_KEYS[e.key.toLowerCase()] : undefined;
      if (action) decide(action);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decide]);
  if (!current) return <p className="dw-triage-empty">当前队列已清空，无需挂心。</p>;
  return <section className="dw-triage" aria-label="零压单键处理队列"><header className="dw-triage-head"><span>待看提示 · {formatCalmBadgeCount(items.length)}</span><label><input type="checkbox" checked={autoAdvance} onChange={e => setAutoAdvance(e.target.checked)} />自动下一条</label></header><div className="dw-triage-card"><strong>{current.title}</strong>{current.detail && <p>{current.detail}</p>}</div><div className="dw-triage-actions"><button type="button" onClick={() => decide('keep')}>保留 (A)</button><button type="button" onClick={() => decide('defer')}>延后 (L)</button><button type="button" onClick={() => decide('archive')}>归档 (Z)</button></div></section>;
}
export function useListNavigationMemory<T extends Record<string, string>>(key: string, initial: T) {
  const storageKey = `mangekyo:nav:${key}:${typeof location === 'undefined' ? '' : location.pathname}`;
  const [filters, setFilters] = useState<T>(() => Object.fromEntries(Object.keys(initial).map(k => [k, new URLSearchParams(typeof location === 'undefined' ? '' : location.search).get(k) ?? initial[k] ?? ''])) as T);
  const [activeId, setActiveId] = useState(() => readMem(storageKey).activeId ?? '');
  useEffect(() => {
    const y = readMem(storageKey).scrollY;
    if (typeof y === 'number') window.scrollTo(0, y);
    const save = () => { try { sessionStorage.setItem(storageKey, JSON.stringify({ scrollY: window.scrollY, activeId })); } catch { /* noop */ } };
    window.addEventListener('scroll', save, { passive: true });
    return () => {
      save();
      window.removeEventListener('scroll', save);
    };
  }, [storageKey, activeId]);
  const setFilter = useCallback((name: keyof T, value: string) => setFilters(prev => {
    const p = new URLSearchParams(location.search);
    void (value ? p.set(String(name), value) : p.delete(String(name)));
    history.replaceState(null, '', `${location.pathname}${p.size ? `?${p}` : ''}${location.hash}`);
    return { ...prev, [name]: value };
  }), []);
  return { filters, setFilter, activeId, setActiveId };
}
