import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { apiPost, ApiError, AUTH_REQUIRED_EVENT, sessionPath, type Session } from '../api';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import { companionReferenceInvalidated } from './desk-lens-events';
import './inline-gloss.css';

const StaticMarkdown = lazy(() => import('../math-text').then(m => ({ default: m.StaticMarkdown })));

type Anchor = { range: Range; turnId: string; term: string; occurrence: number; key: string; message: string };
type Page = { version: string; explanation: string; question: string };
type Props = { session: Session; thread: RefObject<HTMLElement | null> };

function selectionText(range: Range) {
  const fragment = range.cloneContents();
  for (const formula of fragment.querySelectorAll('.katex')) {
    const tex = formula.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    if (tex) formula.replaceWith(tex.trim());
  }
  return (fragment.textContent ?? '').replace(/\s+/g, ' ');
}

function readSelection(thread: HTMLElement | null, session: Session): Anchor | null {
  const selection = document.getSelection();
  if (!thread || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0).cloneRange();
  const body = range.startContainer.parentElement?.closest('.turn-message');
  const article = body?.closest<HTMLElement>('[data-gloss-turn]');
  const turnId = article?.dataset.glossTurn;
  if (!article || !turnId || !thread.contains(article) || !body?.contains(range.endContainer)) return null;
  const message = session.turns.find(t => t.turnId === turnId)?.message;
  if (!message) return null;
  const firstMath = range.startContainer.parentElement?.closest('.katex');
  const lastMath = range.endContainer.parentElement?.closest('.katex');
  if (firstMath) range.setStartBefore(firstMath);
  if (lastMath) range.setEndAfter(lastMath);
  const term = selectionText(range).trim();
  if (!term || term.length > 100 || !range.getBoundingClientRect().width) return null;
  const before = document.createRange();
  before.selectNodeContents(article);
  before.setEnd(range.startContainer, range.startOffset);
  const occurrence = selectionText(before).split(term).length - 1;
  return { range, turnId, term, occurrence, message, key: JSON.stringify([turnId, term, occurrence]) };
}

function position(node: HTMLElement, range: Range) {
  const rect = range.getBoundingClientRect();
  const viewport = window.visualViewport;
  const left = (viewport?.offsetLeft ?? 0) + 10, top = (viewport?.offsetTop ?? 0) + 10;
  const width = (viewport?.width ?? window.innerWidth) - 20, height = (viewport?.height ?? window.innerHeight) - 20;
  node.style.maxWidth = `${width}px`;
  node.style.maxHeight = `${height}px`;
  const x = rect.left + (rect.width - node.offsetWidth) / 2;
  const below = rect.bottom + 12;
  const y = below + node.offsetHeight <= top + height || top + height - rect.bottom > rect.top - top
    ? below : rect.top - node.offsetHeight - 12;
  node.style.left = `${Math.max(left, Math.min(x, left + width - node.offsetWidth))}px`;
  node.style.top = `${Math.max(top, Math.min(y, top + height - node.offsetHeight))}px`;
}

export function InlineGloss({ session, thread }: Props) {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [open, setOpen] = useState(false);
  const cache = useRef(new Map<string, Page>());
  const panel = useRef<HTMLDivElement>(null);
  const turn = anchor && session.turns.find(t => t.turnId === anchor.turnId);
  const message = turn?.action === 'companion_reply' && turn.message === anchor?.message ? turn.message : undefined;

  useEffect(() => {
    function reset() {
      cache.current.clear();
      setAnchor(null);
      setOpen(false);
    }
    function select() {
      if (!open && !panel.current?.contains(document.activeElement)) setAnchor(readSelection(thread.current, session));
    }
    const unsubscribe = subscribeDeletionWatermark(reset, true);
    document.addEventListener('selectionchange', select);
    window.addEventListener(AUTH_REQUIRED_EVENT, reset);
    window.addEventListener(companionReferenceInvalidated.name, reset);
    return () => {
      unsubscribe();
      document.removeEventListener('selectionchange', select);
      window.removeEventListener(AUTH_REQUIRED_EVENT, reset);
      window.removeEventListener(companionReferenceInvalidated.name, reset);
    };
  }, [open, thread, session]);

  function close() {
    setOpen(false);
    setAnchor(null);
  }
  useLayoutEffect(() => {
    const node = panel.current;
    if (!anchor) return;
    if (!node || !message) {
      cache.current.delete(anchor.key);
      close();
      return;
    }
    const { range } = anchor;
    const place = () => {
      const rect = range.getBoundingClientRect();
      const bounds = thread.current?.getBoundingClientRect();
      if (!bounds || !thread.current?.contains(range.startContainer) || !rect.width ||
        rect.bottom < Math.max(0, bounds.top) || rect.top > Math.min(window.innerHeight, bounds.bottom)) close();
      else position(node, range);
    };
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !node.contains(e.target)) close();
    };
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.stopPropagation();
      close();
    }
    place();
    const resize = new ResizeObserver(place);
    resize.observe(node);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', escape, true);
    };
  }, [anchor, open, message, thread]);

  if (!anchor || !message) return null;
  return createPortal(<div className="inline-gloss" ref={panel}>
    {open ? <GlossCard key={anchor.key} sessionId={session.id} anchor={anchor} cache={cache.current} close={close} /> :
      <button className="gloss-trigger" type="button" onPointerDown={e => e.preventDefault()}
        onClick={() => setOpen(true)}>解释</button>}
  </div>, document.body);
}

function GlossCard({ sessionId, anchor, cache, close }: {
  sessionId: string; anchor: Anchor; cache: Map<string, Page>; close: () => void;
}) {
  const [pages, setPages] = useState<Page[]>([]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const page = pages.at(-1);
  async function ask(question: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { turnId, term, occurrence, key } = anchor;
    const cached = cache.get(key);
    setBusy(true);
    setError('');
    try {
      const result = await apiPost<{ version: string; explanation?: string }>(`${sessionPath(sessionId)}/gloss`, {
        turnId, term, occurrence, version: page?.version ?? cached?.version,
        ...(question && { question, previous: page?.explanation }),
      }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const explanation = result.explanation ?? (result.version === cached?.version && cached.explanation);
      if (!explanation) throw Error('missing_gloss');
      const next = { question, explanation, version: result.version };
      if (!question) {
        cache.delete(key);
        if (cache.size >= 12) cache.delete(cache.keys().next().value!);
        cache.set(key, next);
      }
      setPages(prev => [...prev, next]);
      setDraft('');
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && reason.status < 500) {
        cache.delete(key);
        setPages([]);
        setDraft('');
      }
      setError(reason instanceof ApiError ? reason.message : '暂时没查到解释。');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    void ask('');
    return () => request.current?.abort();
  }, []);
  return <section role="dialog" aria-label="随文解释" className="gloss-card">
    <header>
      {pages.length > 1 && <button type="button" aria-label="返回上一条解释" disabled={busy}
        onClick={() => {
          setPages(p => p.slice(0, -1));
          setError('');
          setDraft('');
        }}>←</button>}
      <strong>{anchor.term}</strong>
      <button type="button" aria-label="关闭解释" onClick={close}>×</button>
    </header>
    <div role="status" key={pages.length}>
      {page && <Suspense fallback={<small>正在排版…</small>}>
        {page.question && <div className="gloss-question"><StaticMarkdown text={page.question} /></div>}
        <div className="gloss-answer"><StaticMarkdown text={page.explanation} /></div>
      </Suspense>}
      {busy && <small>正在查阅…</small>}
      {error && <small>{error} <button type="button" onClick={() => void ask(draft.trim())}>重试</button></small>}
    </div>
    {page && <form onSubmit={e => {
      e.preventDefault();
      if (draft.trim() && !busy) void ask(draft.trim());
    }}>
      <input placeholder="继续问…" aria-label="追问这段解释" maxLength={160} value={draft} readOnly={busy}
        onChange={e => setDraft(e.target.value)} />
      <button type="submit" aria-label="发送追问" disabled={busy || !draft.trim()}>↑</button>
    </form>}
  </section>;
}
