import { useEffect, useMemo, useRef, useState } from 'react';
import type { MangekyoBridge, MicroCanvasNodeV2 } from '@mangekyo/contracts/presentation';
import { validateBridgeMessage } from '../../../shared/presentation/index.ts';

const TOKEN_NAMES = [
  '--surface', '--surface-container-low', '--surface-container', '--surface-container-high',
  '--on-surface', '--on-surface-variant', '--outline', '--outline-variant',
  '--primary', '--on-primary', '--primary-container', '--on-primary-container',
  '--secondary', '--secondary-container', '--on-secondary-container',
  '--tertiary', '--tertiary-container', '--on-tertiary-container',
  '--error', '--error-container', '--info-container', '--on-info-container',
  '--font-sans', '--font-mono',
] as const;

export const BASE_CANVAS_CSS = [
  '*{box-sizing:border-box}',
  'html,body{margin:0;padding:0;background:transparent;color:var(--on-surface,#181c19);',
  'font-family:var(--font-sans,system-ui,-apple-system,sans-serif);font-size:14px;line-height:1.6;',
  '-webkit-font-smoothing:antialiased}body{padding:4px 2px}svg{max-width:100%;height:auto;display:block}',
  'button{font:inherit;color:var(--on-surface);background:var(--surface-container-high,rgba(127,127,127,.14));',
  'border:1px solid var(--outline-variant,rgba(127,127,127,.3));border-radius:999px;padding:6px 14px;cursor:pointer}',
  'button:hover{background:var(--primary-container,rgba(127,127,127,.22));color:var(--on-primary-container,inherit)}',
  'input[type="range"]{accent-color:var(--primary,#1b6342);cursor:pointer}',
  'code{font-family:var(--font-mono,ui-monospace,monospace);font-size:.9em}',
].join('');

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

export const buildMicroCanvasPatchMessage = (nonce: string, userStyle: string, bodyMarkup: string) => ({
  type: 'mangekyo:patch' as const, nonce, baseCss: BASE_CANVAS_CSS, userStyle, bodyMarkup,
});

export const buildMicroCanvasLockedMessage = (nonce: string, locked: boolean) => ({
  type: 'mangekyo:locked' as const, nonce, locked,
});

export function dispatchMicroCanvasPatch(
  frameWin: Pick<Window, 'postMessage'> | null | undefined,
  nonce: string,
  prev: { readonly bodyMarkup: string; readonly userStyle: string },
  next: { readonly bodyMarkup: string; readonly userStyle: string },
): boolean {
  if (!frameWin || (prev.bodyMarkup === next.bodyMarkup && prev.userStyle === next.userStyle)) return false;
  frameWin.postMessage(buildMicroCanvasPatchMessage(nonce, next.userStyle, next.bodyMarkup), '*');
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

export function MicroCanvasFrame({ node, bridge, calcSnapshots, bridgeState, locked, hideLabel }: {
  readonly node: MicroCanvasNodeV2;
  readonly bridge: MangekyoBridge;
  readonly calcSnapshots?: Readonly<Record<string, unknown>> | undefined;
  readonly bridgeState?: Readonly<Record<string, unknown>> | undefined;
  readonly locked?: boolean | undefined;
  readonly hideLabel?: boolean | undefined;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bodyMarkup = node.markup ?? node.html ?? node.svg ?? '';
  const userStyle = node.style ?? '';
  const userScript = node.script ?? '';

  // Stable identity per node.id: markup/style updates patch in-place without restarting the iframe.
  const nonce = useMemo(() => makeNonce(), [node.id]);
  const nonceRef = useRef(nonce);
  nonceRef.current = nonce;

  const mountSentRef = useRef(false);
  const readyRef = useRef(false);
  const knownStateJsonRef = useRef('');
  const lastPatchedRef = useRef({ bodyMarkup, userStyle });

  const [height, setHeight] = useState(() => Math.min(1600, Math.max(140, node.height ?? 280)));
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

  const postMountRef = useRef<(w: Window) => void>(() => {});
  postMountRef.current = (frameWin: Window) => {
    if (mountSentRef.current) return;
    mountSentRef.current = true;
    const initialState = { ...(node.initialState ?? {}), ...bridgeRef.current.getState(), ...(bridgeStateRef.current ?? {}) };
    knownStateJsonRef.current = safeJson(initialState);
    lastPatchedRef.current = { bodyMarkup, userStyle };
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
    const timer = window.setTimeout(() => {
      setReady(curr => {
        if (!curr) setFailed('微画布初始化超时，已切换为文字摘要。');
        return curr;
      });
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [node.id]);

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
        setReady(true);
        postTheme(frameWin);
      } else if (msg.type === 'mangekyo:height') {
        setHeight(msg.height);
      } else if (msg.type === 'mangekyo:setState') {
        const patch = { [node.id]: msg.patch, ...msg.patch };
        knownStateJsonRef.current = safeJson({ ...bridgeRef.current.getState(), ...(bridgeStateRef.current ?? {}), ...patch });
        bridgeRef.current.setState(patch);
      } else if (msg.type === 'mangekyo:submit') {
        if (!lockedRef.current) bridgeRef.current.submit(msg.capturePayload);
      } else if (msg.type === 'mangekyo:error') {
        setFailed(msg.message);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [node.id]);

  // In-place hot patch for markup/style updates while preserving learner sandbox state.
  useEffect(() => {
    if (!ready || !readyRef.current) return;
    const next = { bodyMarkup, userStyle };
    if (dispatchMicroCanvasPatch(iframeRef.current?.contentWindow, nonceRef.current, lastPatchedRef.current, next)) {
      lastPatchedRef.current = next;
    }
  }, [ready, bodyMarkup, userStyle]);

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

  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const observer = new MutationObserver(() => {
      const frameWin = iframeRef.current?.contentWindow;
      if (frameWin) postTheme(frameWin);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);

  if (failed) {
    return (
      <figure className="av-figure av-canvas-fallback" role="status">
        <figcaption>{node.label}（已降级文字版）</figcaption>
        <p>{node.fallback}</p>
        <small>{failed}</small>
      </figure>
    );
  }

  return (
    <figure className="av-figure av-micro-canvas" data-ready={ready ? 'true' : 'false'}>
      {!hideLabel && node.label && <figcaption className="av-mc-head"><span>{node.label}</span></figcaption>}
      <iframe
        key={microCanvasFrameKey(node)} ref={iframeRef} title={node.label} sandbox="allow-scripts"
        referrerPolicy="no-referrer" src="/sandbox/micro-canvas" className="av-mc-frame" style={{ height: `${height}px` }}
        onLoad={() => { const w = iframeRef.current?.contentWindow; if (w) postMountRef.current(w); }}
      />
    </figure>
  );
}
