import { useEffect, useState } from "react";
import { api, readReadingAids, sanitizeLearnerText, type ReadingAidAddress, type ReadingAidDetails, type ReadingAidSelection } from "../api";
import { subscribeDeletionWatermark } from "../deletion-watermark";
import { Icon } from "../icons";
import { postMemoryHold } from "../memory-overview/memory-overview-data";
import { DialogHost } from "../ui";
import { showUndoToast } from "../ui/UndoToast";
import type { ReferenceRequest } from "./AppShell";
import type { RecallCitation } from "./inline-citations";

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
const readingBlock = (id: string) => document.getElementById(`tb-${id}`);
const scrollContainer = (element: HTMLElement) => {
  for (let p = element.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
};
const relativeTop = (el: HTMLElement, container: HTMLElement | null) =>
  el.getBoundingClientRect().top - (container?.getBoundingClientRect().top ?? 0);

let returnGeneration = 0;

export function captureReadingReturn(address: ReadingAidAddress, triggerElement: HTMLElement): ReadingReturn | null {
  const block = readingBlock(address.blockId);
  if (!block) return null;
  const container = scrollContainer(block);
  const nearbyId = block.closest("main")?.querySelector("h1")?.id;
  ++returnGeneration;
  const page = new URLSearchParams({ textbook: address.sourceId, rev: String(address.rev), block: address.blockId });
  return {
    route: `${location.pathname}${location.search}#${page}`, routeAtOpen: routeNow(),
    ...address, relativeY: relativeTop(block, container), scrollTop: container?.scrollTop ?? window.scrollY,
    container, triggerElement, triggerId: triggerElement.id, ...(nearbyId ? { nearbyId } : {}),
  };
}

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
        (container ?? window).scrollTo({ top: (container?.scrollTop ?? window.scrollY) + delta, behavior: "instant" });
      }
      const trigger = anchor.triggerElement.isConnected ? anchor.triggerElement : document.getElementById(anchor.triggerId);
      if (!focusRestored && (trigger || now >= deadline)) {
        (trigger ?? block).focus({ preventScroll: true });
        focusRestored = true;
      }
      const loading = document.fonts?.status === "loading" ||
        [...(main?.querySelectorAll<HTMLImageElement>("img") ?? [])].some((img) => !img.complete && img.getBoundingClientRect().top < block.getBoundingClientRect().bottom);
      if (focusRestored && (now >= deadline || (now >= settledBy && !loading))) return;
    } else if (now >= deadline) {
      const nearby = anchor.nearbyId ? document.getElementById(anchor.nearbyId) : null;
      const heading = (nearby && main?.contains(nearby) && nearby) || main?.querySelector<HTMLElement>("h1") || document.querySelector<HTMLElement>("main h1");
      if (heading) {
        heading.tabIndex = -1;
        heading.scrollIntoView({ block: "start", behavior: "instant" });
        heading.focus({ preventScroll: true });
      } else {
        (anchor.container?.isConnected ? anchor.container : window).scrollTo({ top: anchor.scrollTop, behavior: "instant" });
      }
      showUndoToast({ phase: "error", message: "原段或固定版本已不可用，已返回邻近位置。" });
      return;
    }
    requestAnimationFrame(restore);
  };
  requestAnimationFrame(restore);
}

function ReadingAidBody({ aid, navigate }: { aid: ReadingAidRequest; navigate(href: string): void }) {
  const [result, setResult] = useState<ReadingAidDetails | null>(null);
  const [ambientRef, setAmbientRef] = useState<string>();
  const [wide, setWide] = useState(() => matchMedia("(min-width: 840px)").matches);

  useEffect(() => {
    const vp = matchMedia("(min-width: 840px)");
    const update = () => setWide(vp.matches);
    vp.addEventListener("change", update);
    return () => vp.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const empty: ReadingAidDetails = { comparison: null, prerequisites: [] };
    let request: AbortController | undefined;
    const refresh = async () => {
      if (request || document.hidden) return;
      const ctrl = new AbortController();
      request = ctrl;
      const timeout = window.setTimeout(() => {
        if (request !== ctrl) return;
        ctrl.abort();
        setResult(empty);
      }, 2000);
      try {
        const selection = ambientRef ? { mode: "ambient" as const, refs: [ambientRef] } : aid;
        const data = await readReadingAids(aid.address, ctrl.signal, selection);
        if (!ctrl.signal.aborted && !document.hidden) setResult(data);
      } catch {
        if (!ctrl.signal.aborted) setResult(empty);
      } finally {
        window.clearTimeout(timeout);
        if (request === ctrl) request = undefined;
      }
    };
    const onVisibility = () => {
      request?.abort();
      request = undefined;
      setResult(null);
      if (!document.hidden) void refresh();
    };
    const unsubscribe = subscribeDeletionWatermark(onVisibility);
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", refresh);
    return () => {
      unsubscribe();
      request?.abort();
      request = undefined;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", refresh);
    };
  }, [aid, ambientRef]);

  if (!result) return <p role="status">正在核对固定出处…</p>;
  const { comparison } = result;
  const prerequisite = result.prerequisites[0];
  const selected = ambientRef ?? (aid.mode === "ambient" ? aid.refs[0] : undefined);
  const echoes = (result.ambientBacklinks ?? []).filter(item =>
    item.ageDays >= 21 && item.relationLabel.trim() && item.excerpt.trim() && (!selected || item.ref === selected),
  ).slice(0, 2);
  const preview = selected && echoes.length ? result.ambientPassage : undefined;
  const passages = preview ? [preview] : comparison?.passages ?? (prerequisite ? [prerequisite.explanation] : []);
  if (!passages.length && (selected || !echoes.length)) return <p role="status">出处或作答依据当前不可用。</p>;
  return (
    <>
      {comparison && <p>{comparison.kind === "material_conflict" ? "同一条件下结论冲突" : "适用范围不同"}</p>}
      <div style={comparison ? { display: "grid", gap: 12, gridTemplateColumns: wide ? "repeat(2, minmax(0, 1fr))" : "1fr" } : undefined}>
        {passages.map((item, idx) => (
          <article key={item.ref} className="reference-preview">
            <header className="reference-preview-head">
              <strong>{item.title}</strong>
              <span className="reference-rev">{item.latestRev > item.rev ? `版本 ${item.rev} · 已有更新（版本 ${item.latestRev}）` : `版本 ${item.rev}`}</span>
            </header>
            {comparison && <small>{comparison.conditions[idx]}</small>}
            <blockquote className="reference-passage"><mark>{item.quote}</mark></blockquote>
            <button type="button" className="text-button" onClick={() => navigate(item.href)}>打开原件 ↗</button>
          </article>
        ))}
      </div>
      {comparison && <p>{comparison.action}</p>}
      {prerequisite && (
        <p className="field-help">
          {prerequisite.evidence.href
            ? <button type="button" className="text-button" onClick={() => navigate(prerequisite.evidence.href!)}>查看独立作答</button>
            : "独立作答依据"} · 第 {prerequisite.evidence.rev} 版
        </p>
      )}
      {echoes.length > 0 && (
        <section aria-label="历史回响">
          <h3>历史回响</h3>
          {echoes.map(item => (
            <article key={item.ref}>
              <strong>{sanitizeLearnerText(item.relationLabel)}</strong>
              <p>{sanitizeLearnerText(item.excerpt)}</p>
              {!preview && (
                <button type="button" className="text-button" onClick={() => {
                  setResult(null);
                  setAmbientRef(item.ref);
                }}>预览当时那段</button>
              )}
            </article>
          ))}
        </section>
      )}
    </>
  );
}

/** Lightweight read-only reference preview sharing the dockable side workslot with Companion drawer. */
type RecallPreview = { hidden: true } | { hidden: false; excerpt: string };

function RecallPreviewBody({ citation }: { citation: RecallCitation }) {
  const [result, setResult] = useState<RecallPreview>();
  const [readError, setReadError] = useState(false);
  const [hold, setHold] = useState<'idle' | 'pending' | 'held' | 'failed'>('idle');
  const { id, rev, epoch } = citation;
  useEffect(() => {
    let active = true;
    const query = new URLSearchParams({ view: 'recall', id, rev: String(rev), epoch });
    api<RecallPreview>(`/bus/resolve?${query}`)
      .then(value => { if (active) setResult(value); })
      .catch(() => { if (active) setReadError(true); });
    return () => { active = false; };
  }, [id, rev, epoch]);

  async function holdRecall() {
    setHold('pending');
    try {
      await postMemoryHold(id, true);
      setHold('held');
    } catch {
      setHold('failed');
    }
  }

  if (hold === 'held') return <p role="status">已收起这条记忆。之后的同伴对话会跳过它。</p>;
  if (readError) return <p role="alert">暂时无法读取这条出处，请稍后重试。</p>;
  if (!result) return <p role="status">正在读取出处…</p>;
  if (result.hidden) return <p role="status">这条出处已不可用。</p>;
  const excerpt = sanitizeLearnerText(result.excerpt);
  return (
    <article className="reference-preview">
      {excerpt && <blockquote className="reference-passage">{excerpt}</blockquote>}
      <div className="reference-actions">
        <button type="button" className="text-button" disabled={hold === 'pending'} onClick={() => void holdRecall()}>
          别再提这条
        </button>
      </div>
      {hold === 'failed' && <p role="alert">暂时无法收起这条记忆，请重试。</p>}
    </article>
  );
}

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
  const key = request?.recall || request?.readingAid ? "" : request?.ref ?? request?.id ?? "";

  useEffect(() => {
    if (!open || !key) return;
    let cancelled = false;
    setResult(null);
    setError(false);
    const query = request?.ref ? `ref=${encodeURIComponent(key)}` : `id=${encodeURIComponent(key)}`;
    api<ResolveResult>(`/bus/resolve?${query}`)
      .then((r) => { if (!cancelled) setResult(r); })
      .catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [open, key, request?.ref]);

  const recall = request?.recall;
  if (recall) return (
    <DialogHost
      open={open} variant="side" dockable onClose={onClose} showScrim={false} className="reference-workslot"
      title="过往学习" ariaLabel="出处查阅面板"
    >
      {open && <RecallPreviewBody key={`${recall.id}:${recall.rev}:${recall.epoch}`} citation={recall} />}
    </DialogHost>
  );

  const aid = request?.readingAid;
  if (aid) {
    const back = () => { onClose(); restoreReadingReturn(aid.anchor, onReturnNavigate); };
    return (
      <DialogHost
        open={open} variant="side" dockable onClose={back} showScrim={false} className="reference-workslot"
        title={aid.mode === "ambient" ? "原句出处" : aid.mode === "comparison" ? "固定版本对读" : "先修补读"} ariaLabel="出处查阅面板"
        headerActions={<button type="button" className="m3-btn m3-btn--text" onClick={back}>回到原句</button>}
      >
        <ReadingAidBody key={JSON.stringify([aid.address, aid.mode, aid.refs])} aid={aid}
          navigate={(href) => onNavigateOriginal(href, back)} />
      </DialogHost>
    );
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
      open={open} variant="side" dockable onClose={onClose} showScrim={false} className="reference-workslot"
      title={request?.title?.trim() || "出处查阅"} ariaLabel="出处查阅面板"
      headerActions={anchor ? <button type="button" className="m3-btn m3-btn--text" onClick={backToAnchor}>回到原处</button> : undefined}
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
            <span className="reference-rev">版本 {result.pinnedRev ?? result.rev}</span>
            {result.spoilerProtected && <em className="dw-pill">预览已隐藏答案</em>}
            {passage?.degraded && <em className="dw-pill">已跳到附近位置</em>}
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
          {passage?.degraded && passage.degradationReason && <p className="field-help">原文精确定位不可用：{sanitizeLearnerText(passage.degradationReason) || '已改在最近的段落处定位'}</p>}
          {passage?.staleRevision && <p className="field-help">此引文来自较早的版本，原文可能已有修订。</p>}
          <div className="reference-actions">
            <button type="button" className="tonal-button" onClick={openOriginal}>打开原件定位 ↗</button>
            {anchor && <button type="button" className="text-button" onClick={backToAnchor}>回到原处</button>}
          </div>
        </article>
      )}
    </DialogHost>
  );
}
