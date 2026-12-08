import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { api, apiPost } from '../api';
import {
  HIGHLIGHT_COLORS, applyHighlightSpan, eraseHighlightRange, hasHighlightOverlap,
  loadHighlightSpans, resolveSelectionOffsets, saveHighlightSpans,
  unwrapContainerMarks, wrapTextRangeInContainer, type HighlightSpan,
} from './highlighter';
import { isImeComposing, isTextEditingTarget } from './ime';
import './deep-work-kit.css';

type PreviewData =
  | { hidden: true }
  | { hidden: false; title: string; summary: string; spoilerProtected?: boolean; witnesses?: readonly { id: string }[] };
type SelectionInfo = {
  text: string; x: number; y: number; blockId?: string; rev?: number; sourceId?: string;
  start?: number; end?: number; domStart?: number; domEnd?: number; scopeKey?: string;
};
type IssuedCitation = { ref: string; href: string; id: string; rev: number; granularity: string; materialRev?: number };

export type TriageAction = 'keep' | 'defer' | 'archive';
export type TriageItem = { readonly id: string; readonly title: string; readonly detail?: string };
export const formatCalmBadgeCount = (n: number) => Math.min(1, Math.max(0, Math.trunc(n)));

const TRIAGE_KEYS: Record<string, TriageAction> = { a: 'keep', l: 'defer', z: 'archive' };
const TRIAGE_BUTTONS: readonly [TriageAction, string][] = [['keep', '保留 (A)'], ['defer', '延后 (L)'], ['archive', '归档 (Z)']];
const MISSING_OFFSET_MSG = '请切换到「按原文选段」后再试。';
const annotationRequestId = () => `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

const readMem = (k: string): { scrollY?: number; activeId?: string } => {
  try { return JSON.parse(sessionStorage.getItem(k) ?? '{}') as { scrollY?: number; activeId?: string }; } catch { return {}; }
};

export function HoverPreviewCard({
  kind, id, refHandle, editing, children,
}: { kind: string; id: string; refHandle?: string | undefined; editing?: boolean; children: ReactNode }) {
  const [data, setData] = useState<PreviewData | null>(null);
  const timer = useRef<number | null>(null);
  const cancel = (hide = false) => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    if (hide) setData(null);
  };
  useEffect(() => () => cancel(), []);
  const start = (e: MouseEvent<HTMLSpanElement> | null) => {
    const blocked = editing || isTextEditingTarget(document.activeElement) || e?.currentTarget.closest('[data-editing="true"]');
    if (blocked && !(e && (e.metaKey || e.ctrlKey))) return;
    cancel();
    const query = refHandle ? `ref=${encodeURIComponent(refHandle)}` : `kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`;
    timer.current = window.setTimeout(
      () => void api<PreviewData>(`/bus/resolve?${query}`).then(r => setData(r.hidden ? null : r)).catch(() => setData(null)),
      250,
    );
  };
  return (
    <span
      className="dw-hover-wrap"
      onMouseEnter={start} onMouseLeave={() => cancel(true)} onFocus={() => start(null)} onBlur={() => cancel(true)}
    >
      {children}
      {data && !data.hidden && (
        <span className="dw-hover-card" role="tooltip">
          <strong>{data.title}</strong>
          <span className="dw-hover-summary">{data.summary}</span>
          <span className="dw-hover-meta">
            {data.spoilerProtected && <em className="dw-pill">未作答·防剧透</em>}
            {data.witnesses?.length ? <span>依据 {data.witnesses.length} 条</span> : null}
          </span>
        </span>
      )}
    </span>
  );
}

function textBeforeSelection(scope: HTMLElement, range: Range): string {
  const prefix = scope.ownerDocument.createRange();
  prefix.selectNodeContents(scope);
  prefix.setEnd(range.startContainer, range.startOffset);
  return prefix.toString();
}

export async function copySourceLink(href: string) {
  const url = new URL(href, location.origin).href;
  if (await navigator.clipboard?.writeText(url).then(() => true, () => false)) return;
  const field = document.createElement('textarea');
  field.value = url;
  field.style.cssText = 'position:fixed;opacity:0';
  document.body.append(field);
  field.select();
  try {
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
  } finally {
    field.remove();
  }
}

export function SelectionAskBar({
  scopeSelector = '[data-ask-scope]', pageTitle = '当前阅读', defaultRev,
  materialPurpose, materialText, onEnableLearning, onAsk, onAnnotate,
}: {
  scopeSelector?: string; pageTitle?: string; defaultRev?: number;
  materialPurpose?: 'save_only' | 'learning' | 'turn_only' | 'private' | undefined;
  materialText?: string | undefined; onEnableLearning?: (() => void) | undefined;
  onAsk?: (cite: { text: string; blockId?: string; rev?: number; ref?: string }) => void;
  onAnnotate?: ((note: { ref: string; sourceId: string; quote: string }) => void) | undefined;
}) {
  const [sel, setSel] = useState<SelectionInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [confirmed, setConfirmed] = useState('');
  const [highlights, setHighlights] = useState<HighlightSpan[]>([]);
  const activeScopeRef = useRef<HTMLElement | null>(null);
  const activeStorageKeyRef = useRef('');

  const syncScopeHighlights = useCallback((scope: HTMLElement, spans: readonly HighlightSpan[]) => {
    unwrapContainerMarks(scope, 'mark[data-hl]');
    for (const span of [...spans].sort((a, b) => b.start - a.start)) {
      wrapTextRangeInContainer(scope, span.start, span.end, { hl: span.color, spanKey: `${span.start}:${span.end}` });
    }
  }, []);

  useEffect(() => {
    const scope = document.querySelector<HTMLElement>(scopeSelector);
    if (!scope) return;
    const key = `mangekyo:hl:ask:${scope.dataset.sourceId ?? pageTitle}`;
    activeScopeRef.current = scope;
    activeStorageKeyRef.current = key;
    const initial = loadHighlightSpans(key);
    setHighlights(initial);
    if (initial.length > 0) syncScopeHighlights(scope, initial);
  }, [scopeSelector, pageTitle, materialText, syncScopeHighlights]);

  useEffect(() => {
    const onChange = () => {
      if (document.activeElement?.closest('.dw-ask-note')) return;
      const s = window.getSelection();
      const raw = s?.toString() ?? '';
      const text = raw.trim().slice(0, 280);
      const node = s && s.rangeCount > 0 ? (s.anchorNode instanceof Element ? s.anchorNode : s.anchorNode?.parentElement) : null;
      const scope = node?.closest<HTMLElement>(scopeSelector) ?? null;
      if (text.length < 2 || !scope || !s || s.rangeCount === 0) return setSel(null);
      const range = s.getRangeAt(0);
      if (!scope.contains(range.startContainer) || !scope.contains(range.endContainer)) return setSel(null);
      const rect = range.getBoundingClientRect();
      const blockId = node!.closest<HTMLElement>('[data-block-id]')?.dataset.blockId;
      const revRaw = Number(node!.closest<HTMLElement>('[data-page-rev]')?.dataset.pageRev ?? scope.dataset.pageRev);
      const rev = Number.isInteger(revRaw) && revRaw > 0 ? revRaw : defaultRev;
      const sourceId = scope.dataset.sourceId;
      const domOffsets = resolveSelectionOffsets(scope, range);
      const scopeKey = `mangekyo:hl:ask:${sourceId ?? pageTitle}`;
      activeScopeRef.current = scope;
      activeStorageKeyRef.current = scopeKey;
      const prefix = textBeforeSelection(scope, range) + raw.slice(0, raw.length - raw.trimStart().length);
      const first = materialText?.indexOf(text) ?? -1;
      const start = materialText?.startsWith(prefix + text) ? prefix.length
        : first >= 0 && materialText?.lastIndexOf(text) === first ? first : undefined;
      const vw = typeof window !== 'undefined' ? window.innerWidth : 375;
      const x = vw <= 220 ? vw / 2 : Math.min(vw - 110, Math.max(110, rect.left + rect.width / 2));
      setNoteOpen(false);
      setConfirmed('');
      setSel({
        text, x, y: Math.max(12, rect.top - 46), scopeKey,
        ...(blockId ? { blockId } : {}),
        ...(rev ? { rev } : {}),
        ...(sourceId ? { sourceId } : {}),
        ...(start === undefined ? {} : { start, end: start + text.length }),
        ...(domOffsets ? { domStart: domOffsets.start, domEnd: domOffsets.end } : {}),
      });
    };
    document.addEventListener('selectionchange', onChange);
    return () => document.removeEventListener('selectionchange', onChange);
  }, [scopeSelector, defaultRev, materialText, pageTitle]);

  const commitHighlights = (updater: (cur: readonly HighlightSpan[], start: number, end: number) => HighlightSpan[]) => {
    const scope = activeScopeRef.current;
    const key = sel?.scopeKey ?? activeStorageKeyRef.current;
    if (!scope || !key || sel?.domStart === undefined || sel?.domEnd === undefined) return;
    const next = updater(highlights, sel.domStart, sel.domEnd);
    setHighlights(next);
    saveHighlightSpans(key, next);
    syncScopeHighlights(scope, next);
    window.getSelection()?.removeAllRanges();
    setSel(null);
  };

  if (!sel) return null;

  async function issueRef(own = false): Promise<IssuedCitation | null> {
    if (!sel?.sourceId || (materialPurpose && sel.start === undefined)) return null;
    try {
      return await apiPost<IssuedCitation>(own ? '/bus/own-anchors' : '/bus/citations/issue', {
        id: sel.sourceId, quote: sel.text, granularity: 'passage',
        ...(materialPurpose ? { intake: true } : {}),
        ...(sel.rev ? { rev: sel.rev } : {}),
        ...(sel.blockId ? { blockId: sel.blockId } : {}),
        ...(sel.start !== undefined && materialPurpose ? { start: sel.start, end: sel.end } : {}),
      });
    } catch { return null; }
  }

  const ask = async (limited = false) => {
    if (!sel || busy) return;
    if (materialPurpose && sel.start === undefined) return setConfirmed(MISSING_OFFSET_MSG);
    setBusy(true);
    const issued = await issueRef(limited);
    setBusy(false);
    if (!issued || issued.granularity !== 'passage' || (materialPurpose && !issued.materialRev)) {
      return setConfirmed('这段文字暂时无法用于提问。');
    }
    window.dispatchEvent(new CustomEvent('mangekyo:cite-to-companion', {
      detail: {
        title: `${pageTitle}${sel.blockId ? `（块 ${sel.blockId}${sel.rev ? ` · v${sel.rev}` : ''}）` : ''}`,
        text: materialPurpose ? '' : sel.text,
        ...(issued.materialRev
          ? {
              attachment: {
                id: issued.id, title: pageTitle, text: sel.text, mode: 'ask',
                selection: {
                  materialRev: issued.materialRev, intakeRev: issued.rev,
                  ...(limited && materialPurpose === 'save_only' ? { once: true } : {}),
                },
              },
            }
          : { ref: issued.ref }),
      },
    }));
    if (!materialPurpose) {
      onAsk?.({
        text: sel.text, ...(sel.blockId ? { blockId: sel.blockId } : {}),
        ...(sel.rev ? { rev: sel.rev } : {}), ...(issued.ref ? { ref: issued.ref } : {}),
      });
    }
    setSel(null);
  };

  const annotate = async (kind: 'highlight' | 'note', note?: string) => {
    if (!sel?.sourceId || busy) return;
    if (materialPurpose && sel.start === undefined) return setConfirmed(MISSING_OFFSET_MSG);
    setBusy(true);
    const issued = await issueRef(Boolean(materialPurpose));
    if (!issued) {
      setBusy(false);
      return setConfirmed('暂时无法保存批注，请重试。');
    }
    try {
      const result = await apiPost<{ ok?: boolean }>('/bus/annotations', {
        ref: issued.ref, sourceId: sel.sourceId,
        kind: kind === 'note' && !note ? 'highlight' : kind,
        ...(kind === 'note' && note ? { note } : {}),
        requestId: annotationRequestId(),
      });
      if (!result.ok) throw new Error('原件已不可用。');
      onAnnotate?.({ ref: issued.ref, sourceId: sel.sourceId, quote: sel.text });
      setConfirmed(kind === 'note' ? '批注已保存。' : '已标记为划重点。');
      setNoteOpen(false);
      setTimeout(() => setSel(null), 900);
    } catch {
      setConfirmed('批注没有保存，请重试。');
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (sel.start === undefined) return setConfirmed(MISSING_OFFSET_MSG);
    setBusy(true);
    try {
      const issued = await issueRef(true);
      if (!issued) throw new Error();
      await copySourceLink(issued.href);
      setConfirmed('已复制出处。');
    } catch {
      setConfirmed('出处暂时无法复制。');
    } finally {
      setBusy(false);
    }
  };

  const canAnnotate = Boolean(sel.sourceId);
  const canHighlight = sel.domStart !== undefined && sel.domEnd !== undefined;
  const canEraseHighlight = canHighlight && hasHighlightOverlap(highlights, sel.domStart!, sel.domEnd!);
  const barBtn = (label: string, onClick: () => void) => <button type="button" disabled={busy} onClick={onClick}>{label}</button>;

  return (
    <span
      className="dw-ask-bar" style={{ left: sel.x, top: sel.y }}
      onMouseDown={e => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); }}
    >
      {confirmed ? (
        <span className="dw-ask-confirm" role="status">{confirmed}</span>
      ) : noteOpen ? (
        <span className="dw-ask-note">
          <input
            type="text" value={noteText} maxLength={280} placeholder="写一句批注…" autoFocus
            onChange={e => setNoteText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !isImeComposing(e)) void annotate('note', noteText.trim()); }}
          />
          <button type="button" disabled={busy || !noteText.trim()} onClick={() => void annotate('note', noteText.trim())}>存</button>
        </span>
      ) : (
        <>
          {canHighlight && (
            <>
              <span className="dw-hl-dots" role="group" aria-label="荧光笔">
                {HIGHLIGHT_COLORS.map(({ color, label }) => (
                  <button
                    key={color} type="button" className="dw-hl-dot" data-hl-dot={color} aria-label={label} title={label} disabled={busy}
                    onClick={() => commitHighlights((cur, s, e) => applyHighlightSpan(cur, { start: s, end: e, color }))}
                  />
                ))}
              </span>
              {canEraseHighlight && barBtn('擦除', () => commitHighlights(eraseHighlightRange))}
              <span className="dw-ask-sep" aria-hidden="true" />
            </>
          )}
          {materialPurpose !== 'private' && barBtn(
            materialPurpose === 'save_only' ? '仅这次把选段带去问' : '问同伴',
            () => void ask(materialPurpose === 'save_only' || materialPurpose === 'turn_only'),
          )}
          {onEnableLearning && barBtn('设为学习用途', onEnableLearning)}
          {canAnnotate && materialPurpose && barBtn('复制出处', () => void copy())}
          {canAnnotate && barBtn('划重点', () => void annotate('highlight'))}
          {canAnnotate && barBtn('留批注', () => setNoteOpen(true))}
        </>
      )}
    </span>
  );
}

export function InlineDiffView({
  before, after, sticky, onAccept, onReject, onUndo,
}: { before: string; after: string; sticky?: boolean; onAccept?: () => void; onReject?: () => void; onUndo?: () => void }) {
  const hold = (e: MouseEvent<HTMLButtonElement>) => e.preventDefault();
  const actions: readonly [string, (() => void) | undefined][] = [['采纳', onAccept], ['拒绝', onReject], ['撤回', onUndo]];
  return (
    <aside className="dw-diff" aria-label="行内修订建议">
      <div className="dw-diff-head">
        <span>L2 修订建议</span>
        {sticky && <em className="dw-pill">手写保护·不覆盖</em>}
      </div>
      {before !== after && <div className="dw-diff-body"><del>{before}</del><ins>{after}</ins></div>}
      <div className="dw-diff-actions">
        {actions.map(([label, handler]) => handler && (
          <button key={label} type="button" onMouseDown={hold} onClick={handler}>{label}</button>
        ))}
      </div>
    </aside>
  );
}

export function TriageFlow({
  items, autoAdvance: initAuto = true, onDecision,
}: { items: readonly TriageItem[]; autoAdvance?: boolean; onDecision: (item: TriageItem, action: TriageAction) => void }) {
  const [idx, setIdx] = useState(0);
  const [autoAdvance, setAutoAdvance] = useState(initAuto);
  const current = items[Math.min(idx, Math.max(0, items.length - 1))];
  const decide = useCallback(
    (action: TriageAction) => {
      if (!current) return;
      onDecision(current, action);
      if (autoAdvance) setIdx(i => Math.min(i + 1, Math.max(0, items.length - 1)));
    },
    [current, onDecision, autoAdvance, items.length],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      const action = !isImeComposing(e) && !isTextEditingTarget(e.target) && !e.metaKey && !e.ctrlKey && !e.altKey
        ? TRIAGE_KEYS[e.key.toLowerCase()] : undefined;
      if (action) decide(action);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decide]);

  if (!current) return <p className="dw-triage-empty">当前队列已清空，无需挂心。</p>;
  return (
    <section className="dw-triage" aria-label="零压单键处理队列">
      <header className="dw-triage-head">
        <span>待看提示 · {formatCalmBadgeCount(items.length)}</span>
        <label>
          <input type="checkbox" checked={autoAdvance} onChange={e => setAutoAdvance(e.target.checked)} />
          自动下一条
        </label>
      </header>
      <div className="dw-triage-card">
        <strong>{current.title}</strong>
        {current.detail && <p>{current.detail}</p>}
      </div>
      <div className="dw-triage-actions">
        {TRIAGE_BUTTONS.map(([action, label]) => (
          <button key={action} type="button" onClick={() => decide(action)}>{label}</button>
        ))}
      </div>
    </section>
  );
}

export function useListNavigationMemory<T extends Record<string, string>>(key: string, initial: T) {
  const loc = typeof location === 'undefined' ? null : location;
  const storageKey = `mangekyo:nav:${key}:${loc?.pathname ?? ''}`;
  const [filters, setFilters] = useState<T>(() => {
    const params = new URLSearchParams(loc?.search ?? '');
    return Object.fromEntries(Object.keys(initial).map(k => [k, params.get(k) ?? initial[k] ?? ''])) as T;
  });
  const [activeId, setActiveId] = useState(() => readMem(storageKey).activeId ?? '');
  useEffect(() => {
    const y = readMem(storageKey).scrollY;
    if (typeof y === 'number') window.scrollTo(0, y);
    const save = () => {
      try { sessionStorage.setItem(storageKey, JSON.stringify({ scrollY: window.scrollY, activeId })); } catch { /* noop */ }
    };
    window.addEventListener('scroll', save, { passive: true });
    return () => {
      save();
      window.removeEventListener('scroll', save);
    };
  }, [storageKey, activeId]);

  const setFilter = useCallback(
    (name: keyof T, value: string) =>
      setFilters(prev => {
        const p = new URLSearchParams(location.search);
        if (value) p.set(String(name), value);
        else p.delete(String(name));
        history.replaceState(null, '', `${location.pathname}${p.size ? `?${p}` : ''}${location.hash}`);
        return { ...prev, [name]: value };
      }),
    [],
  );
  return { filters, setFilter, activeId, setActiveId };
}
