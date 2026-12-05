import { useEffect, useState } from "react";
import { api, readReadingAids, type ReadingAidAddress, type ReadingAidDetails, type ReadingAidSelection } from "../api";
import { Icon } from "../icons";
import { DialogHost } from "../ui";
import { showUndoToast } from "../ui/UndoToast";
import type { ReferenceRequest } from "./AppShell";

type Passage = {
  ref: string; granularity: "passage" | "block" | "page" | "document"; degraded: boolean; degradationReason?: string;
  blockId?: string; page?: number; start?: number; end?: number; occurrenceIndex?: number;
  quote: string; prefix?: string; suffix?: string; staleRevision?: boolean; latestRev?: number;
};
type ResolveResult =
  | { hidden: true; reason?: string }
  | { hidden: false; id: string; kind: string; rev: number; pinnedRev?: number; title: string; summary: string; href: string; spoilerProtected?: boolean; passage?: Passage };

type ReadingReturn = {
  route: string; routeAtOpen: string; sourceId: string; rev: number; blockId: string; relativeY: number;
  scrollTop: number; container: HTMLElement | null; triggerElement: HTMLElement; triggerId: string; nearbyId?: string;
};
export type ReadingAidRequest = ReadingAidSelection & { address: ReadingAidAddress; anchor: ReadingReturn };
const routeNow = () => location.pathname + location.search + location.hash;
const readingBlock = (id: string) => document.getElementById('tb-' + id);
const scrollContainer = (element: HTMLElement) => {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight) return parent;
  }
  return null;
};
const relativeTop = (element: HTMLElement, container: HTMLElement | null) =>
  element.getBoundingClientRect().top - (container?.getBoundingClientRect().top ?? 0);

export function captureReadingReturn(address: ReadingAidAddress, triggerElement: HTMLElement): ReadingReturn | null {
  const block = readingBlock(address.blockId);
  if (!block) return null;
  const container = scrollContainer(block);
  const nearbyId = block.closest('main')?.querySelector('h1')?.id;
  ++returnGeneration;
  const page = new URLSearchParams({ textbook: address.sourceId, rev: String(address.rev), block: address.blockId });
  return { route: location.pathname + location.search + '#' + page, routeAtOpen: routeNow(),
    ...address, relativeY: relativeTop(block, container), scrollTop: container?.scrollTop ?? window.scrollY,
    container, triggerElement, triggerId: triggerElement.id, ...(nearbyId ? { nearbyId } : {}) };
}

let returnGeneration = 0;
function restoreReadingReturn(anchor: ReadingReturn, navigate: (href: string) => void) {
  const generation = ++returnGeneration;
  const crossed = routeNow() !== anchor.routeAtOpen;
  if (crossed) navigate(anchor.route);
  const expectedRoute = crossed ? anchor.route : anchor.routeAtOpen;
  const deadline = performance.now() + 4500;
  let settledBy = 0;
  let lastBlockTop: number | undefined;
  let focusRestored = false;
  let arrived = !crossed;
  const restore = (now: number) => {
    if (generation !== returnGeneration) return;
    if (routeNow() !== expectedRoute) {
      if (!arrived && now < deadline) requestAnimationFrame(restore);
      return;
    }
    arrived = true;
    const main = document.querySelector<HTMLElement>(`[data-reading-source="${CSS.escape(anchor.sourceId)}"]`);
    const block = readingBlock(anchor.blockId);
    if (block && main?.contains(block) && Number(main.dataset.pageRev) === anchor.rev && block.getClientRects().length) {
      const container = anchor.container?.isConnected && anchor.container.contains(block) ? anchor.container : scrollContainer(block);
      const top = relativeTop(block, container);
      const delta = top - anchor.relativeY;
      if (lastBlockTop === undefined || Math.abs(top - lastBlockTop) > 1) settledBy = now + 350;
      lastBlockTop = top;
      if (Math.abs(delta) > 1) {
        const top = (container?.scrollTop ?? window.scrollY) + delta;
        (container ?? window).scrollTo({ top, behavior: 'instant' });
      }
      const trigger = anchor.triggerElement.isConnected ? anchor.triggerElement : document.getElementById(anchor.triggerId);
      if (!focusRestored && (trigger || now >= deadline)) {
        (trigger ?? block).focus({ preventScroll: true });
        focusRestored = true;
      }
      const loading = document.fonts?.status === 'loading' || [...(main?.querySelectorAll<HTMLImageElement>('img') ?? [])]
        .some(img => !img.complete && img.getBoundingClientRect().top < block.getBoundingClientRect().bottom);
      if (focusRestored && (now >= deadline || (now >= settledBy && !loading))) return;
    } else if (now >= deadline) {
      const nearby = anchor.nearbyId ? document.getElementById(anchor.nearbyId) : null;
      const heading = (nearby && main?.contains(nearby) && nearby) ||
        main?.querySelector<HTMLElement>('h1') || document.querySelector<HTMLElement>('main h1');
      if (heading) {
        heading.tabIndex = -1;
        heading.scrollIntoView({ block: 'start', behavior: 'instant' });
        heading.focus({ preventScroll: true });
      } else (anchor.container?.isConnected ? anchor.container : window).scrollTo({ top: anchor.scrollTop, behavior: 'instant' });
      showUndoToast({ phase: 'error', message: '原段或固定版本已不可用，已返回邻近位置。' });
      return;
    }
    requestAnimationFrame(restore);
  };
  requestAnimationFrame(restore);
}

function ReadingAidBody({ aid, navigate }: { aid: ReadingAidRequest; navigate(href: string): void }) {
  const [result, setResult] = useState<ReadingAidDetails | null>(null);
  const [wide, setWide] = useState(() => matchMedia('(min-width: 960px)').matches);
  useEffect(() => {
    const viewport = matchMedia('(min-width: 960px)');
    const update = () => setWide(viewport.matches);
    viewport.addEventListener('change', update);
    return () => viewport.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    const empty: ReadingAidDetails = { comparison: null, prerequisites: [] };
    let request: AbortController | undefined;
    const refresh = async () => {
      if (request || document.hidden) return;
      const controller = new AbortController();
      request = controller;
      const timeout = window.setTimeout(() => {
        controller.abort();
        setResult(empty);
      }, 2000);
      try {
        const data = await readReadingAids(aid.address, controller.signal, aid);
        if (!controller.signal.aborted && !document.hidden) setResult(data);
      } catch {
        if (!controller.signal.aborted) setResult(empty);
      } finally {
        window.clearTimeout(timeout);
        request = undefined;
      }
    };
    const onVisibility = () => {
      setResult(null);
      if (!document.hidden) void refresh();
    };
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', refresh);
    return () => {
      request?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', refresh);
    };
  }, [aid]);

  if (!result) return <p role="status">正在核对固定出处…</p>;
  const comparison = result.comparison;
  const prerequisite = result.prerequisites[0];
  const passages = comparison?.passages ?? (prerequisite ? [prerequisite.explanation] : []);
  if (!passages.length) return <p role="status">出处或作答依据当前不可用。</p>;
  return <>
    {comparison && <p>{comparison.kind === 'material_conflict' ? '同一条件下结论冲突' : '适用范围不同'}</p>}
    <div style={comparison ? { display: 'grid', gap: 12,
      gridTemplateColumns: wide ? 'repeat(2, minmax(0, 1fr))' : '1fr' } : undefined}>
      {passages.map((item, index) => <article key={item.ref} className="reference-preview">
        <header className="reference-preview-head"><strong>{item.title}</strong>
          <span className="reference-rev">v{item.rev}{item.latestRev > item.rev ? ` · 最新 v${item.latestRev}` : ''}</span>
        </header>
        {comparison && <small>{comparison.conditions[index]}</small>}
        <blockquote className="reference-passage"><mark>{item.quote}</mark></blockquote>
        <button type="button" className="text-button" onClick={() => navigate(item.href)}>打开原件 ↗</button>
      </article>)}
    </div>
    {comparison && <p>{comparison.action}</p>}
    {prerequisite && <p className="field-help">
      {prerequisite.evidence.href
        ? <button type="button" className="text-button" onClick={() => navigate(prerequisite.evidence.href!)}>查看独立作答</button>
        : '独立作答依据'} · v{prerequisite.evidence.rev} · {prerequisite.evidence.itemId}
    </p>}
  </>;
}

/** Lightweight read-only reference preview that shares the one dockable side workslot with the
 *  Companion drawer. Resolves an opaque citation `ref` (or bare object `id`) through the knowledge
 *  bus without ever putting private quote text into the URL. */
export function ReferenceWorkslot({ open, request, onClose, onNavigate, onNavigateOriginal, onReturnNavigate }: {
  open: boolean;
  request: ReferenceRequest | undefined;
  onClose: () => void;
  onNavigate: (href: string) => void;
  onNavigateOriginal: (href: string, returnToReading: () => void) => void;
  onReturnNavigate: (href: string) => void;
}) {
  const [result, setResult] = useState<ResolveResult | null>(null);
  const [error, setError] = useState(false);
  const key = request?.ref ?? request?.id ?? "";

  useEffect(() => {
    if (!open || !key) return;
    let cancelled = false;
    setResult(null);
    setError(false);
    const query = request?.ref ? `ref=${encodeURIComponent(key)}` : `id=${encodeURIComponent(key)}`;
    api<ResolveResult>(`/bus/resolve?${query}`)
      .then(r => { if (!cancelled) setResult(r); })
      .catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [open, key, request?.ref]);

  const aid = request?.readingAid;
  if (aid) {
    const back = () => { onClose(); restoreReadingReturn(aid.anchor, onReturnNavigate); };
    return <DialogHost open={open} variant="side" dockable onClose={back} showScrim={false}
      className="reference-workslot" title={aid.mode === 'comparison' ? '固定版本对读' : '先修补读'} ariaLabel="出处查阅工作位"
      headerActions={<button type="button" className="m3-btn m3-btn--text" onClick={back}>回到原句</button>}>
      <ReadingAidBody key={JSON.stringify([aid.address, aid.refs])} aid={aid} navigate={href => onNavigateOriginal(href, back)} />
    </DialogHost>;
  }
  const passage = result && !result.hidden ? result.passage : undefined;
  const anchor = request?.returnAnchor;

  const backToAnchor = () => {
    if (!anchor) return;
    onClose();
    onNavigate(anchor.route);
    requestAnimationFrame(() => {
      if (anchor.blockId) {
        const el = document.querySelector(`[data-block-id="${CSS.escape(anchor.blockId)}"]`);
        if (el) { el.scrollIntoView({ block: "center" }); return; }
      }
      window.scrollTo(0, anchor.scrollY);
    });
  };

  const openOriginal = () => {
    if (!result || result.hidden) return;
    const href = request?.ref
      ? `${result.href}${result.href.includes("?") ? "&" : "?"}ref=${encodeURIComponent(request.ref)}`
      : result.href;
    onClose();
    onNavigate(href);
  };

  return (
    <DialogHost
      open={open} variant="side" dockable onClose={onClose} showScrim={false}
      className="reference-workslot" title={request?.title?.trim() || "出处查阅"} ariaLabel="出处查阅工作位"
      headerActions={
        anchor ? <button type="button" className="m3-btn m3-btn--text" onClick={backToAnchor}>回到原处</button> : undefined
      }
    >
      {!result && !error && <p className="muted" role="status">正在读取出处…</p>}
      {error && <p className="error-text" role="alert">暂时无法读取这条出处，请稍后重试。</p>}
      {result?.hidden === true && (
        <div className="reference-hidden" role="status">
          <Icon name="lock" />
          <p>{result.reason === "revoked" ? "这条出处已被撤回，内容不再可见。" : "没有找到这条出处，它可能已被移除。"}</p>
        </div>
      )}
      {result && !result.hidden && (
        <article className="reference-preview">
          <header className="reference-preview-head">
            <strong>{result.title}</strong>
            <span className="reference-rev">v{result.pinnedRev ?? result.rev}</span>
            {result.spoilerProtected && <em className="dw-pill">未作答·防剧透</em>}
            {passage?.degraded && <em className="dw-pill">定位已降级</em>}
          </header>
          {passage ? (
            <blockquote className="reference-passage">
              {passage.prefix && <span className="reference-context">{passage.prefix}</span>}
              <mark>{passage.quote}</mark>
              {passage.suffix && <span className="reference-context">{passage.suffix}</span>}
            </blockquote>
          ) : (
            result.summary && <p className="reference-summary">{result.summary}</p>
          )}
          {passage?.degraded && passage.degradationReason && (
            <p className="field-help">原文精确定位不可用：{passage.degradationReason}</p>
          )}
          {passage?.staleRevision && (
            <p className="field-help">此引文锚定在旧版本{passage.latestRev ? `，最新为 v${passage.latestRev}` : ""}，文字可能已有修订。</p>
          )}
          <div className="reference-actions">
            <button type="button" className="tonal-button" onClick={openOriginal}>打开原件定位 ↗</button>
            {anchor && <button type="button" className="text-button" onClick={backToAnchor}>回到原处</button>}
          </div>
        </article>
      )}
    </DialogHost>
  );
}
