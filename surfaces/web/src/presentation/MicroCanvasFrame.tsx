import { useEffect, useMemo, useRef, useState } from 'react';
import {
  MICRO_CANVAS_CSP,
  validateBridgeMessage,
  type MangekyoBridge,
  type MicroCanvasNodeV2,
} from '../../../shared/presentation/index.ts';

const TOKEN_NAMES = [
  '--surface',
  '--surface-container-low',
  '--surface-container',
  '--surface-container-high',
  '--on-surface',
  '--on-surface-variant',
  '--outline',
  '--outline-variant',
  '--primary',
  '--on-primary',
  '--primary-container',
  '--on-primary-container',
  '--secondary',
  '--secondary-container',
  '--on-secondary-container',
  '--tertiary',
  '--tertiary-container',
  '--on-tertiary-container',
  '--error',
  '--error-container',
  '--info-container',
  '--on-info-container',
  '--font-sans',
  '--font-mono',
] as const;

function readM3ETokens(): { theme: 'dark' | 'light'; tokens: Record<string, string> } {
  const root = document.documentElement;
  const theme = root.dataset.theme === 'dark' ? 'dark' : 'light';
  const styles = getComputedStyle(root);
  const tokens: Record<string, string> = {};
  for (const name of TOKEN_NAMES) {
    const val = styles.getPropertyValue(name).trim();
    if (val) tokens[name] = val;
  }
  return { theme, tokens };
}

function makeNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `mc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value ?? {}).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function escapeClosingTag(text: string, tag: 'style' | 'script'): string {
  return text.replace(new RegExp(`<\\/${tag}`, 'gi'), `<\\/${tag}`);
}

function buildSrcdoc(
  node: MicroCanvasNodeV2,
  nonce: string,
  initialTheme: { theme: 'dark' | 'light'; tokens: Record<string, string> },
  initialState: Readonly<Record<string, unknown>>,
  calcSnapshots: Readonly<Record<string, unknown>>,
): string {
  const csp = MICRO_CANVAS_CSP;
  const tokenCss = Object.entries(initialTheme.tokens)
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
  const bodyMarkup = node.markup ?? node.html ?? node.svg ?? '';
  const userStyle = escapeClosingTag(node.style ?? '', 'style');
  const userScript = escapeClosingTag(node.script ?? '', 'script');

  const bridgeBootstrap = `
(function(){
  const NONCE = ${safeInlineJson(nonce)};
  let state = ${safeInlineJson(initialState)};
  const calc = Object.freeze(${safeInlineJson(calcSnapshots)});
  function post(payload){
    try { window.parent.postMessage(Object.assign({ nonce: NONCE }, payload), '*'); } catch (_) {}
  }
  window.MangekyoCalc = calc;
  window.MangekyoCanvas = Object.freeze({
    el: function(tag, attrs, text){
      const node = document.createElement(tag);
      if (attrs) Object.keys(attrs).forEach(function(k){ node.setAttribute(k, String(attrs[k])); });
      if (text !== undefined) node.textContent = String(text);
      return node;
    },
    clamp: function(v, lo, hi){ return Math.min(hi, Math.max(lo, v)); },
    snap: function(v, detents, eps){
      if (!Array.isArray(detents)) return v;
      for (var i = 0; i < detents.length; i++){
        if (Math.abs(v - detents[i]) <= eps) return detents[i];
      }
      return v;
    }
  });
  window.MangekyoBridge = Object.freeze({
    getState: function(){ return Object.assign({}, state); },
    setState: function(patch){
      if (!patch || typeof patch !== 'object') return;
      state = Object.assign({}, state, patch);
      post({ type: 'mangekyo:setState', patch: patch });
    },
    submit: function(capturePayload){
      if (!capturePayload || typeof capturePayload !== 'object') return;
      post({ type: 'mangekyo:submit', capturePayload: capturePayload });
    },
    reportHeight: function(px){
      if (typeof px === 'number' && isFinite(px)) post({ type: 'mangekyo:height', height: px });
    },
    reportError: function(msg){
      post({ type: 'mangekyo:error', message: String(msg || 'runtime error') });
    }
  });
  window.addEventListener('error', function(ev){
    post({ type: 'mangekyo:error', message: ev && ev.message ? ev.message : 'script error' });
  });
  window.addEventListener('unhandledrejection', function(ev){
    var reason = ev && ev.reason ? (ev.reason.message || String(ev.reason)) : 'unhandled rejection';
    post({ type: 'mangekyo:error', message: reason });
  });
  window.addEventListener('message', function(ev){
    var msg = ev && ev.data;
    if (!msg || typeof msg !== 'object' || msg.nonce !== NONCE) return;
    if (msg.type === 'mangekyo:theme' && msg.tokens && typeof msg.tokens === 'object'){
      document.documentElement.dataset.theme = msg.theme === 'dark' ? 'dark' : 'light';
      Object.keys(msg.tokens).forEach(function(k){
        document.documentElement.style.setProperty(k, String(msg.tokens[k]));
      });
    } else if (msg.type === 'mangekyo:state' && msg.state && typeof msg.state === 'object'){
      state = Object.assign({}, state, msg.state);
      window.dispatchEvent(new CustomEvent('mangekyo:state', { detail: state }));
    }
  });
  var lastH = 0;
  function measure(){
    var root = document.getElementById('__mk_root') || document.body;
    if (!root) return;
    var rectH = root.getBoundingClientRect ? Math.ceil(root.getBoundingClientRect().height) : 0;
    var h = Math.max(rectH, 120);
    var next = Math.min(720, h + 12);
    if (Math.abs(next - lastH) < 2) return;
    lastH = next;
    post({ type: 'mangekyo:height', height: next });
  }
  function bindResize(){
    var target = document.getElementById('__mk_root') || document.body;
    if (target && typeof ResizeObserver === 'function'){
      new ResizeObserver(measure).observe(target);
    }
  }
  document.addEventListener('DOMContentLoaded', function(){
    post({ type: 'mangekyo:ready' });
    bindResize();
    measure();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(measure);
  });
  window.addEventListener('load', function(){
    post({ type: 'mangekyo:ready' });
    measure();
  });
})();
`;

  const baseCss = [
    `:root{${tokenCss}}`,
    '*{box-sizing:border-box}',
    'html,body{margin:0;padding:0;background:transparent;color:var(--on-surface,#181c19);font-family:var(--font-sans,system-ui,-apple-system,sans-serif);font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased}',
    '#__mk_root{display:flow-root;padding:4px 2px}',
    'svg{max-width:100%;height:auto;display:block}',
    'button{font:inherit;color:var(--on-surface);background:var(--surface-container-high,rgba(127,127,127,.14));border:1px solid var(--outline-variant,rgba(127,127,127,.3));border-radius:999px;padding:6px 14px;cursor:pointer}',
    'button:hover{background:var(--primary-container,rgba(127,127,127,.22));color:var(--on-primary-container,inherit)}',
    'input[type="range"]{accent-color:var(--primary,#1b6342);cursor:pointer}',
    'code{font-family:var(--font-mono,ui-monospace,monospace);font-size:.9em}',
  ].join('');

  return [
    '<!doctype html>',
    `<html lang="zh-CN" data-theme="${initialTheme.theme}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp.replace(/"/g, '&quot;')}">`,
    '<style>',
    baseCss,
    userStyle,
    '</style>',
    '</head>',
    '<body>',
    `<script>${bridgeBootstrap}</script>`,
    `<div id="__mk_root">${bodyMarkup}</div>`,
    userScript ? `<script>${userScript}</script>` : '',
    '</body>',
    '</html>',
  ].join('');
}

export function MicroCanvasFrame({
  node,
  bridge,
  calcSnapshots,
  locked,
  hideLabel,
}: {
  readonly node: MicroCanvasNodeV2;
  readonly bridge: MangekyoBridge;
  readonly calcSnapshots?: Readonly<Record<string, unknown>> | undefined;
  readonly locked?: boolean | undefined;
  readonly hideLabel?: boolean | undefined;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const nonceRef = useRef<string>(makeNonce());
  const [height, setHeight] = useState<number>(() => Math.min(720, Math.max(140, node.height ?? 280)));
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const initialState = useMemo(
    () => ({ ...(node.initialState ?? {}), ...bridge.getState() }),
    [node.id, node.initialState],
  );
  const filteredCalc = useMemo(() => {
    if (!calcSnapshots) return {};
    if (!node.calcHandles?.length) return calcSnapshots;
    const out: Record<string, unknown> = {};
    for (const h of node.calcHandles) {
      if (Object.hasOwn(calcSnapshots, h)) out[h] = calcSnapshots[h];
    }
    return out;
  }, [calcSnapshots, node.calcHandles]);

  const srcdoc = useMemo(
    () => buildSrcdoc(node, nonceRef.current, readM3ETokens(), initialState, filteredCalc),
    [node, initialState, filteredCalc],
  );

  useEffect(() => {
    setFailed(null);
    setReady(false);
    const timer = window.setTimeout(() => {
      setReady((curr) => {
        if (!curr) setFailed('微画布初始化超时，已切换为文字摘要。');
        return curr;
      });
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [srcdoc]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || event.source !== frameWin) return;
      // Sandboxed iframe without allow-same-origin always has opaque 'null' origin
      if (event.origin !== 'null') return;
      const msg = validateBridgeMessage(event.data, nonceRef.current);
      if (!msg) return;
      if (msg.type === 'mangekyo:ready') {
        setReady(true);
        const current = readM3ETokens();
        frameWin.postMessage({ nonce: nonceRef.current, type: 'mangekyo:theme', ...current }, '*');
      } else if (msg.type === 'mangekyo:height') {
        setHeight(msg.height);
      } else if (msg.type === 'mangekyo:setState') {
        bridgeRef.current.setState({ [node.id]: msg.patch, ...msg.patch });
      } else if (msg.type === 'mangekyo:submit') {
        if (!locked) bridgeRef.current.submit(msg.capturePayload);
      } else if (msg.type === 'mangekyo:error') {
        setFailed(msg.message);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [node.id, locked]);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin) return;
      const next = readM3ETokens();
      frameWin.postMessage({ nonce: nonceRef.current, type: 'mangekyo:theme', ...next }, '*');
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
      {!hideLabel && node.label && (
        <figcaption className="av-mc-head">
          <span>{node.label}</span>
        </figcaption>
      )}
      <iframe
        ref={iframeRef}
        title={node.label}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={srcdoc}
        className="av-mc-frame"
        style={{ height: `${height}px` }}
      />
    </figure>
  );
}
