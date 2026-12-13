import { createContext, Fragment, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, apiFetch, requestId } from './api';
import { numberParagraphs } from './workbook-v2/reading-passage';
import { splitMarkdownBlocks } from './math-blocks';
import './reading-position.css';

type Position = { paragraphAnchor: string };
type Bookmark = Position & { updatedAt: string };
type ReadingAccess = { position: Position | null; canSave: boolean };
type Jump = Position | { offset: number };
type Resume = { position: Position | null; jump: Jump | null; resume: () => void; locate: (offset: number) => void };
const ReadingResume = createContext<Resume | null>(null);
const paragraphSelector = '[data-reading-paragraph]';
const dwellMs = 8000;

export const readingScope = (sourceId: string) => `${sourceId}-`;
export const useReadingResume = () => useContext(ReadingResume);

export function ReadingResumeHint() {
  const reading = useContext(ReadingResume);
  const number = reading?.position?.paragraphAnchor.match(/p(\d+)$/u)?.[1];
  if (!reading || !number) return null;
  return (
    <button className="text-button reading-resume" type="button" onClick={reading.resume}>
      上次读到第 {Number(number)} 段 · 从那里继续
    </button>
  );
}

export function ReadingText({ text, scope, render, plain }: {
  text: string; scope: string; render: (block: string) => ReactNode; plain?: boolean;
}) {
  const blocks = useMemo(() => {
    let start = 1;
    let end = 0;
    return splitMarkdownBlocks(text, true).map(block => {
      const paragraphs = numberParagraphs(block, { start, scope });
      start += paragraphs.length;
      const offset = text.indexOf(block, end);
      const before = text.slice(end, offset);
      end = offset + block.length;
      return { block, offset, anchor: paragraphs[0]!.anchor, before, end };
    });
  }, [text, scope]);
  if (plain) return (
    <div style={{ whiteSpace: 'pre-wrap' }}>
      {blocks.map(({ before, block, anchor, offset }) => (
        <Fragment key={anchor}>
          {before}<span id={anchor} data-reading-start={offset} data-reading-paragraph tabIndex={-1}>{block}</span>
        </Fragment>
      ))}
      {text.slice(blocks.at(-1)?.end ?? 0)}
    </div>
  );
  return blocks.map(({ block, anchor, offset }) => (
    <div key={anchor} id={anchor} data-reading-start={offset} data-reading-paragraph tabIndex={-1}>{render(block)}</div>
  ));
}

function nearestVisible(visible: Set<HTMLElement>) {
  let closest: HTMLElement | null = null;
  let best = Infinity;
  for (const paragraph of visible) {
    if (!paragraph.isConnected || paragraph.closest('[inert]')) continue;
    const pane = paragraph.closest('.intake-fulltext')?.getBoundingClientRect();
    const center = pane ? (Math.max(0, pane.top) + Math.min(innerHeight, pane.bottom)) / 2 : innerHeight / 2;
    const { top, bottom } = paragraph.getBoundingClientRect();
    const distance = Math.max(top - center, center - bottom, 0);
    if (distance < best) {
      closest = paragraph;
      best = distance;
    }
  }
  return closest;
}

function trackReading(root: HTMLElement, record: (anchor: string) => void) {
  const seen = new Set<HTMLElement>();
  const visible = new Set<HTMLElement>();
  let timer: ReturnType<typeof setTimeout>;
  const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
    for (const entry of entries) {
      const node = entry.target as HTMLElement;
      if (entry.isIntersecting) visible.add(node);
      else visible.delete(node);
    }
  });
  function observeParagraphs() {
    const rendered = new Set(root.querySelectorAll<HTMLElement>(paragraphSelector));
    for (const node of seen) {
      if (rendered.has(node)) continue;
      seen.delete(node);
      visible.delete(node);
      observer?.unobserve(node);
    }
    for (const node of rendered) {
      if (seen.has(node)) continue;
      seen.add(node);
      observer?.observe(node);
    }
  }
  function onScroll(event: Event) {
    if (event.target instanceof Element && !root.contains(event.target) && !event.target.contains(root)) return;
    clearTimeout(timer);
    if (document.visibilityState === 'hidden') return;
    timer = setTimeout(() => {
      const paragraph = nearestVisible(visible);
      if (paragraph && document.visibilityState !== 'hidden') record(paragraph.id);
    }, dwellMs);
  }
  function onSelection() {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !selection.toString().trim()) return;
    const paragraphOf = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)?.closest(paragraphSelector);
    const paragraph = paragraphOf(selection.anchorNode);
    if (paragraph && root.contains(paragraph) && paragraph === paragraphOf(selection.focusNode)) {
      clearTimeout(timer);
      record(paragraph.id);
    }
  }
  const changes = new MutationObserver(observeParagraphs);
  if (observer) {
    observeParagraphs();
    changes.observe(root, { childList: true, subtree: true });
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
  }
  function visibilityChanged() { clearTimeout(timer); }
  document.addEventListener('visibilitychange', visibilityChanged);
  document.addEventListener('selectionchange', onSelection);
  return () => {
    clearTimeout(timer);
    changes.disconnect();
    observer?.disconnect();
    window.removeEventListener('scroll', onScroll, true);
    document.removeEventListener('visibilitychange', visibilityChanged);
    document.removeEventListener('selectionchange', onSelection);
  };
}

async function savePosition(path: string, bookmark: Bookmark) {
  const response = await apiFetch('/api' + path, {
    method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...bookmark, requestId: requestId() }),
  });
  return response.ok && (await response.json())?.saved === true;
}

export function MaterialReadingPosition({ sourceId, children, onSaved }: {
  sourceId: string; children: ReactNode; onSaved?: () => void;
}) {
  const savedCallback = useRef(onSaved);
  useEffect(() => { savedCallback.current = onSaved; }, [onSaved]);
  const [access, setAccess] = useState<ReadingAccess>();
  const [jump, setJump] = useState<Jump | null>(null);
  const article = useRef<HTMLElement>(null);
  const path = `/materials/${encodeURIComponent(sourceId)}/reading-position`;

  useEffect(() => {
    const abort = new AbortController();
    void api<ReadingAccess>(path, { signal: abort.signal }).then(value => {
      if (!abort.signal.aborted) setAccess(value);
    }).catch(() => undefined);
    return () => abort.abort();
  }, [path]);

  useEffect(() => {
    const root = article.current;
    if (!access?.canSave || !root) return;
    let saved = access.position?.paragraphAnchor;
    let pending: Bookmark | undefined;
    const stop = trackReading(root, paragraphAnchor => {
      pending = paragraphAnchor === saved ? undefined : { paragraphAnchor, updatedAt: new Date().toISOString() };
    });
    const flush = () => {
      if (!pending) return;
      const bookmark = pending;
      pending = undefined;
      void savePosition(path, bookmark).then(done => {
        if (done) {
          saved = bookmark.paragraphAnchor;
          savedCallback.current?.();
        }
      }).catch(() => undefined);
    };
    window.addEventListener('pagehide', flush);
    return () => {
      stop();
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [access, path]);

  useEffect(() => {
    const root = article.current;
    if (!jump || !root) return;
    const locate = () => {
      const node = 'offset' in jump
        ? [...root.querySelectorAll<HTMLElement>('[data-reading-start]')].findLast(p => Number(p.dataset.readingStart) <= jump.offset)
        : document.getElementById(jump.paragraphAnchor);
      if (!node || !root.contains(node) || node.closest('[inert]')) return false;
      node.scrollIntoView?.({ block: 'center' });
      node.focus({ preventScroll: true });
      return true;
    };
    if (locate()) return;
    const changes = new MutationObserver(() => { if (locate()) changes.disconnect(); });
    changes.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['inert'] });
    return () => changes.disconnect();
  }, [jump]);

  const position = access?.position ?? null;
  const resume = () => { if (position) setJump({ ...position }); };
  return (
    <article ref={article} className="reading-paper">
      <ReadingResume.Provider value={{ position, jump, resume, locate: offset => setJump({ offset }) }}>{children}</ReadingResume.Provider>
    </article>
  );
}
