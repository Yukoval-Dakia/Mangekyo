import { useEffect, useState } from "react";
import { api } from "../api";
import { Icon } from "../icons";
import { DialogHost } from "../ui";
import type { ReferenceRequest } from "./AppShell";

type Passage = {
  ref: string; granularity: "passage" | "block" | "page" | "document"; degraded: boolean; degradationReason?: string;
  blockId?: string; page?: number; start?: number; end?: number; occurrenceIndex?: number;
  quote: string; prefix?: string; suffix?: string; staleRevision?: boolean; latestRev?: number;
};
type ResolveResult =
  | { hidden: true; reason?: string }
  | { hidden: false; id: string; kind: string; rev: number; pinnedRev?: number; title: string; summary: string; href: string; spoilerProtected?: boolean; passage?: Passage };

/** Lightweight read-only reference preview that shares the one dockable side workslot with the
 *  Companion drawer. Resolves an opaque citation `ref` (or bare object `id`) through the knowledge
 *  bus without ever putting private quote text into the URL. */
export function ReferenceWorkslot({ open, request, onClose, onNavigate }: {
  open: boolean;
  request: ReferenceRequest | undefined;
  onClose: () => void;
  onNavigate: (href: string) => void;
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
