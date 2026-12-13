import { useEffect, useMemo, useRef, useState } from 'react';
import katex from 'katex';
import katexCss from 'katex/dist/katex.min.css?raw';
import { mathOptions } from './math-options.ts';
import { MICRO_CANVAS_KIT_CSS } from '@mangekyo/presentation-runtime/micro-canvas-kit';
import type { MangekyoBridge, MicroCanvasNodeV2 } from '@mangekyo/contracts/presentation';
import { validateBridgeMessage } from '../../../shared/presentation/index.ts';
import { extractSymBridgePatch, usePageDocState } from './page-doc-state.ts';

const TOKEN_NAMES = [
  '--surface', '--surface-container-lowest', '--surface-container-low', '--surface-container', '--surface-container-high',
  '--on-surface', '--on-surface-variant', '--outline', '--outline-variant',
  '--primary', '--on-primary', '--primary-container', '--on-primary-container',
  '--secondary', '--secondary-container', '--on-secondary-container',
  '--tertiary', '--tertiary-container', '--on-tertiary-container',
  '--error', '--error-container', '--info-container', '--on-info-container',
  '--on-error', '--on-error-container', '--font-sans', '--font-mono',
  '--motion-expressive-spatial-fast', '--dur-expressive-spatial-fast',
  '--motion-standard-spatial-fast', '--dur-standard-spatial-fast',
  '--motion-standard-spatial-default', '--dur-standard-spatial-default',
  '--motion-effects-fast', '--dur-effects-fast',
] as const;

// The sandbox cannot load external fonts. Keep the layout rules so its accessible
// MathML and the visible HTML copy of a brushed expression do not both paint.
export const BASE_CANVAS_CSS = MICRO_CANVAS_KIT_CSS + '\n' + katexCss.replace(/@font-face\s*\{[^}]*\}/g, '');

const unescapeAttr = (raw: string) =>
  raw.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export function renderCanvasMath(tex: string, displayMode = false): string {
  const clean = tex.trim();
  if (!clean) return '';
  try {
    // KaTeX drops data attributes in MathML-only output. Keep native MathML for unmarked formulas.
    const output = clean.includes('\\htmlData') ? 'htmlAndMathml' : 'mathml';
    return katex.renderToString(clean, { ...mathOptions, output, displayMode });
  } catch {
    return clean.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  }
}

export function hydrateCanvasMarkupMath(markup: string): string {
  if (!markup || !markup.includes('data-tex')) return markup;
  return markup.replace(
    /(<([a-z][a-z0-9-]*)\b[^>]*\bdata-tex(-block)?=(?:"([^"]*)"|'([^']*)')[^>]*>)([\s\S]*?)(<\/\2>)/gi,
    (full, open: string, _tag: string, block: string | undefined, dq: string | undefined, sq: string | undefined, inner: string, close: string) => {
      if (inner.includes('<math')) return full;
      const tex = unescapeAttr(dq ?? sq ?? '');
      return tex.trim() ? `${open}${renderCanvasMath(tex, Boolean(block))}${close}` : full;
    },
  );
}

function readM3ETokens(): { theme: 'dark' | 'light'; tokens: Record<string, string> } {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return { theme: 'light', tokens: {} };
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const tokens: Record<string, string> = {};
  for (const name of TOKEN_NAMES) {
    const val = styles.getPropertyValue(name).trim();
    if (val) tokens[name] = val;
  }
  return { theme: root.dataset.theme === 'dark' ? 'dark' : 'light', tokens };
}

const makeNonce = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `mc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const safeJson = (value: unknown): string => {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '';
  }
};

export const microCanvasFrameKey = (node: Pick<MicroCanvasNodeV2, 'id'>): string => node.id;

export const buildMicroCanvasPatchMessage = (nonce: string, userStyle: string, bodyMarkup: string, userScript?: string) => ({
  type: 'mangekyo:patch' as const, nonce, baseCss: BASE_CANVAS_CSS, userStyle, bodyMarkup,
  ...(userScript ? { userScript } : {}),
});

export const buildMicroCanvasLockedMessage = (nonce: string, locked: boolean) => ({
  type: 'mangekyo:locked' as const, nonce, locked,
});

export function dispatchMicroCanvasPatch(
  frameWin: Pick<Window, 'postMessage'> | null | undefined,
  nonce: string,
  prev: { readonly bodyMarkup: string; readonly userStyle: string; readonly userScript?: string | undefined },
  next: { readonly bodyMarkup: string; readonly userStyle: string; readonly userScript?: string | undefined },
): boolean {
  const prevScript = prev.userScript ?? '';
  const nextScript = next.userScript ?? '';
  if (!frameWin || (prev.bodyMarkup === next.bodyMarkup && prev.userStyle === next.userStyle && prevScript === nextScript)) return false;
  frameWin.postMessage(buildMicroCanvasPatchMessage(nonce, next.userStyle, next.bodyMarkup, nextScript || undefined), '*');
  return true;
}

export function dispatchMicroCanvasLocked(
  frameWin: Pick<Window, 'postMessage'> | null | undefined,
  nonce: string,
  locked: boolean,
): boolean {
  if (!frameWin) return false;
  frameWin.postMessage(buildMicroCanvasLockedMessage(nonce, locked), '*');
  return true;
}

export function MicroCanvasFrame({ node, bridge, calcSnapshots, bridgeState, locked, hideLabel, streaming, scopeId }: {
  readonly node: MicroCanvasNodeV2; readonly bridge: MangekyoBridge;
  readonly calcSnapshots?: Readonly<Record<string, unknown>> | undefined;
  readonly bridgeState?: Readonly<Record<string, unknown>> | undefined;
  readonly locked?: boolean | undefined; readonly hideLabel?: boolean | undefined;
  readonly streaming?: boolean | undefined; readonly scopeId?: string | undefined;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const rawMarkup = node.markup ?? node.html ?? node.svg ?? '';
  const bodyMarkup = useMemo(() => hydrateCanvasMarkupMath(rawMarkup), [rawMarkup]);
  const userStyle = node.style ?? '';
  const userScript = node.script ?? '';
  const [retrySeq, setRetrySeq] = useState(0);
  const { scopeId: symScopeId, store: symStore, activeSym, values: symValues } = usePageDocState(scopeId);
  const symScopeRef = useRef({ scopeId: symScopeId, store: symStore });
  symScopeRef.current = { scopeId: symScopeId, store: symStore };
  const lastSymJsonRef = useRef(safeJson([activeSym, symValues]));

  // Stable identity per node.id: markup/style/script updates patch in-place without restarting the iframe.
  const nonce = useMemo(() => makeNonce(), [node.id, retrySeq]);
  const nonceRef = useRef(nonce);
  nonceRef.current = nonce;

  const mountSentRef = useRef(false);
  const readyRef = useRef(false);
  const knownStateJsonRef = useRef('');
  const lastPatchedRef = useRef({ bodyMarkup, userStyle, userScript });

  const [height, setHeight] = useState(() => Math.min(6000, Math.max(140, node.height ?? 280)));
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const bridgeStateRef = useRef(bridgeState);
  bridgeStateRef.current = bridgeState;
  const lockedRef = useRef(Boolean(locked));
  lockedRef.current = Boolean(locked);

  const filteredCalc = useMemo(() => {
    if (!calcSnapshots) return {};
    if (!node.calcHandles?.length) return calcSnapshots;
    return Object.fromEntries(node.calcHandles.filter(h => Object.hasOwn(calcSnapshots, h)).map(h => [h, calcSnapshots[h]]));
  }, [calcSnapshots, node.calcHandles]);

  const postTheme = (w: Window) => w.postMessage({ nonce: nonceRef.current, type: 'mangekyo:theme', ...readM3ETokens() }, '*');

  const postMountRef = useRef<(w: Window, force?: boolean) => void>(() => {});
  postMountRef.current = (frameWin: Window, force = false) => {
    if (mountSentRef.current && !force) return;
    mountSentRef.current = true;
    const symSnap = symScopeRef.current.scopeId ? symScopeRef.current.store.getSnapshot(symScopeRef.current.scopeId) : null;
    const initialState = {
      ...(node.initialState ?? {}), ...bridgeRef.current.getState(), ...(bridgeStateRef.current ?? {}),
      ...(symSnap ? { __symActive: symSnap.activeSym, __symValues: symSnap.values } : {}),
    };
    knownStateJsonRef.current = safeJson(initialState);
    if (symSnap) lastSymJsonRef.current = safeJson([symSnap.activeSym, symSnap.values]);
    lastPatchedRef.current = { bodyMarkup, userStyle, userScript };
    const { theme, tokens } = readM3ETokens();
    frameWin.postMessage(
      {
        type: 'mangekyo:mount', nonce: nonceRef.current, theme, tokens, baseCss: BASE_CANVAS_CSS,
        userStyle, bodyMarkup, userScript, initialState, calcSnapshots: filteredCalc, locked: lockedRef.current,
      },
      '*',
    );
  };

  useEffect(() => {
    mountSentRef.current = false;
    readyRef.current = false;
    setFailed(null);
    setReady(false);
    const retryHandshake = () => {
      if (readyRef.current) return;
      const w = iframeRef.current?.contentWindow;
      if (w) postMountRef.current(w, true);
    };
    const p1 = window.setTimeout(retryHandshake, 1200);
    const p2 = window.setTimeout(retryHandshake, 3200);
    const timer = window.setTimeout(() => {
      if (!readyRef.current) setFailed('微画布初始化超时，已切换为文字摘要。');
    }, 8000);
    return () => {
      for (const id of [p1, p2, timer]) window.clearTimeout(id);
    };
  }, [node.id, retrySeq]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || event.source !== frameWin || event.origin !== 'null') return;
      const raw = event.data as { type?: unknown } | null;
      if (raw && typeof raw === 'object' && raw.type === 'mangekyo:shell-ready') {
        postMountRef.current(frameWin);
        return;
      }
      const msg = validateBridgeMessage(event.data, nonceRef.current);
      if (!msg) return;
      if (msg.type === 'mangekyo:ready') {
        readyRef.current = true;
        setFailed(null);
        setReady(true);
        postTheme(frameWin);
      } else if (msg.type === 'mangekyo:height') {
        setHeight(msg.height);
      } else if (msg.type === 'mangekyo:setState') {
        const { hasSymActive, activeSym: nextSym, symValues: nextVals, restPatch } = extractSymBridgePatch(msg.patch);
        const { scopeId: curScope, store: curStore } = symScopeRef.current;
        if (curScope && (hasSymActive || nextVals)) {
          if (hasSymActive) curStore.setActiveSym(curScope, nextSym);
          if (nextVals) curStore.setSymValues(curScope, nextVals);
          const after = curStore.getSnapshot(curScope);
          lastSymJsonRef.current = safeJson([after.activeSym, after.values]);
        }
        if (Object.keys(restPatch).length > 0) {
          const patch = { [node.id]: restPatch, ...restPatch };
          knownStateJsonRef.current = safeJson({ ...bridgeRef.current.getState(), ...(bridgeStateRef.current ?? {}), ...patch });
          bridgeRef.current.setState(patch);
        }
      } else if (msg.type === 'mangekyo:submit') {
        if (!lockedRef.current) bridgeRef.current.submit(msg.capturePayload);
      } else if (msg.type === 'mangekyo:math') {
        frameWin.postMessage({
          nonce: nonceRef.current, type: 'mangekyo:mathResult', id: msg.id, html: renderCanvasMath(msg.tex, Boolean(msg.display)),
        }, '*');
      } else if (msg.type === 'mangekyo:error') {
        setFailed(msg.message);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [node.id, retrySeq]);

  // In-place hot patch for markup/style/script updates while preserving learner sandbox state.
  useEffect(() => {
    if (!ready || !readyRef.current) return;
    const next = { bodyMarkup, userStyle, userScript };
    if (dispatchMicroCanvasPatch(iframeRef.current?.contentWindow, nonceRef.current, lastPatchedRef.current, next)) {
      lastPatchedRef.current = next;
    }
  }, [ready, bodyMarkup, userStyle, userScript]);

  // Pass through read-only lock status to sandboxed canvas controls.
  useEffect(() => {
    if (ready) dispatchMicroCanvasLocked(iframeRef.current?.contentWindow, nonceRef.current, Boolean(locked));
  }, [ready, locked]);

  // Low-latency, echo-free incremental state sync from document store to iframe.
  useEffect(() => {
    const frameWin = ready && readyRef.current ? iframeRef.current?.contentWindow : null;
    if (!frameWin) return;
    const latest = { ...bridgeRef.current.getState(), ...(bridgeStateRef.current ?? {}) };
    const serialized = safeJson(latest);
    if (serialized === knownStateJsonRef.current) return;
    knownStateJsonRef.current = serialized;
    frameWin.postMessage({ nonce: nonceRef.current, type: 'mangekyo:state', state: latest }, '*');
  }, [ready, bridgeState]);

  // View-only scoped data-sym brushing sync (prose/formula -> micro-canvas). Echo-free, zero PG writes.
  useEffect(() => {
    const frameWin = ready && readyRef.current && symScopeId ? iframeRef.current?.contentWindow : null;
    if (!frameWin) return;
    const serialized = safeJson([activeSym, symValues]);
    if (serialized === lastSymJsonRef.current) return;
    lastSymJsonRef.current = serialized;
    frameWin.postMessage({ nonce: nonceRef.current, type: 'mangekyo:state', state: { __symActive: activeSym, __symValues: symValues } }, '*');
  }, [ready, symScopeId, activeSym, symValues]);

  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const refresh = () => {
      const frameWin = iframeRef.current?.contentWindow;
      if (frameWin) postTheme(frameWin);
    };
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    motion?.addEventListener('change', refresh);
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      observer.disconnect();
      motion?.removeEventListener('change', refresh);
    };
  }, []);

  const frameKey = retrySeq > 0 ? `${microCanvasFrameKey(node)}:${retrySeq}` : microCanvasFrameKey(node);
  return (
    <figure className={`av-figure ${failed ? 'av-canvas-fallback' : 'av-micro-canvas'}`} data-ready={ready ? 'true' : 'false'}>
      {failed ? (
        <div role="status">
          <figcaption>{node.label}（已切换到文字版）</figcaption>
          <p>{node.fallback}</p>
          <div className="av-mc-fallback-foot">
            <small>{failed}</small>
            <button type="button" className="tonal-button" onClick={() => setRetrySeq(s => s + 1)}>重试加载画布</button>
          </div>
        </div>
      ) : (
        !hideLabel && node.label && <figcaption className="av-mc-head"><span>{node.label}</span></figcaption>
      )}
      <iframe
        key={frameKey} ref={iframeRef} title={node.label} sandbox="allow-scripts"
        referrerPolicy="no-referrer" src="/sandbox/micro-canvas" className="av-mc-frame"
        hidden={Boolean(failed)} style={{ height: `${height}px` }}
        onLoad={() => { const w = iframeRef.current?.contentWindow; if (w) postMountRef.current(w); }}
      />
      {streaming && !failed && (
        <div className="av-mc-stream-pill" role="status" aria-label="正在流式生成交互画布"><span /><span /><span /></div>
      )}
    </figure>
  );
}
