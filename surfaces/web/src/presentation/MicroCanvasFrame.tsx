import { useEffect, useMemo, useRef, useState } from 'react';
import { MICRO_CANVAS_CSP, type MangekyoBridge, type MicroCanvasNodeV2 } from '@mangekyo/contracts/presentation';
import { validateBridgeMessage } from '../../../shared/presentation/index.ts';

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

const safeInlineJson = (value: unknown) =>
  JSON.stringify(value ?? {})
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

const escapeClosingTag = (text: string, tag: 'style' | 'script') => text.replace(new RegExp(`<\\/${tag}`, 'gi'), `<\\/${tag}`);

function buildSrcdoc(
  node: MicroCanvasNodeV2,
  nonce: string,
  initialTheme: { theme: 'dark' | 'light'; tokens: Record<string, string> },
  initialState: Readonly<Record<string, unknown>>,
  calcSnapshots: Readonly<Record<string, unknown>>,
): string {
  const tokenCss = Object.entries(initialTheme.tokens)
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
  const bodyMarkup = node.markup ?? node.html ?? node.svg ?? '';
  const userStyle = escapeClosingTag(node.style ?? '', 'style');
  const userScript = escapeClosingTag(node.script ?? '', 'script');

  const bridgeBootstrap = `(function(){
  var NONCE=${safeInlineJson(nonce)},state=${safeInlineJson(initialState)};
  function post(p){try{window.parent.postMessage(Object.assign({nonce:NONCE},p),'*');}catch(_){}}
  window.MangekyoCalc=Object.freeze(${safeInlineJson(calcSnapshots)});
  window.MangekyoCanvas=Object.freeze({
    el:function(t,a,x){var n=document.createElement(t);if(a)Object.keys(a).forEach(function(k){n.setAttribute(k,String(a[k]));});if(x!==undefined)n.textContent=String(x);return n;},
    clamp:function(v,lo,hi){return Math.min(hi,Math.max(lo,v));},
    snap:function(v,d,e){if(!Array.isArray(d))return v;for(var i=0;i<d.length;i++)if(Math.abs(v-d[i])<=e)return d[i];return v;}
  });
  window.MangekyoBridge=Object.freeze({
    getState:function(){return Object.assign({},state);},
    setState:function(p){if(!p||typeof p!=='object')return;state=Object.assign({},state,p);post({type:'mangekyo:setState',patch:p});},
    submit:function(p){if(p&&typeof p==='object')post({type:'mangekyo:submit',capturePayload:p});},
    reportHeight:function(px){if(typeof px==='number'&&isFinite(px))post({type:'mangekyo:height',height:px});},
    reportError:function(m){post({type:'mangekyo:error',message:String(m||'runtime error')});}
  });
  window.addEventListener('error',function(ev){post({type:'mangekyo:error',message:ev&&ev.message?ev.message:'script error'});});
  window.addEventListener('unhandledrejection',function(ev){var r=ev&&ev.reason?(ev.reason.message||String(ev.reason)):'unhandled rejection';post({type:'mangekyo:error',message:r});});
  window.addEventListener('message',function(ev){
    var m=ev&&ev.data;
    if(!m||typeof m!=='object'||m.nonce!==NONCE)return;
    if(m.type==='mangekyo:theme'&&m.tokens&&typeof m.tokens==='object'){
      document.documentElement.dataset.theme=m.theme==='dark'?'dark':'light';
      Object.keys(m.tokens).forEach(function(k){document.documentElement.style.setProperty(k,String(m.tokens[k]));});
    }else if(m.type==='mangekyo:state'&&m.state&&typeof m.state==='object'){
      state=Object.assign({},state,m.state);
      window.dispatchEvent(new CustomEvent('mangekyo:state',{detail:state}));
    }
  });
  function measure(){var r=document.body;if(r)post({type:'mangekyo:height',height:Math.min(720,Math.max(r.scrollHeight,r.offsetHeight,120)+12)});}
  function onReady(){post({type:'mangekyo:ready'});measure();if(typeof requestAnimationFrame==='function')requestAnimationFrame(measure);}
  document.addEventListener('DOMContentLoaded',onReady);
  window.addEventListener('load',onReady);
  if(typeof ResizeObserver==='function')new ResizeObserver(measure).observe(document.documentElement);
})();`;

  const baseCss = `:root{${tokenCss}}*{box-sizing:border-box}html,body{margin:0;padding:0;background:transparent;color:var(--on-surface,#181c19);font-family:var(--font-sans,system-ui,-apple-system,sans-serif);font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased}body{padding:4px 2px}svg{max-width:100%;height:auto;display:block}button{font:inherit;color:var(--on-surface);background:var(--surface-container-high,rgba(127,127,127,.14));border:1px solid var(--outline-variant,rgba(127,127,127,.3));border-radius:999px;padding:6px 14px;cursor:pointer}button:hover{background:var(--primary-container,rgba(127,127,127,.22));color:var(--on-primary-container,inherit)}input[type="range"]{accent-color:var(--primary,#1b6342);cursor:pointer}code{font-family:var(--font-mono,ui-monospace,monospace);font-size:.9em}`;

  const csp = MICRO_CANVAS_CSP.replace(/"/g, '&quot;');
  const scriptTag = userScript ? `<script>${userScript}</script>` : '';
  return [
    `<!doctype html><html lang="zh-CN" data-theme="${initialTheme.theme}">`,
    `<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<style>${baseCss}${userStyle}</style></head>`,
    `<body><script>${bridgeBootstrap}</script>${bodyMarkup}${scriptTag}</body></html>`,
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
  const [height, setHeight] = useState(() => Math.min(720, Math.max(140, node.height ?? 280)));
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const initialState = useMemo(() => ({ ...(node.initialState ?? {}), ...bridge.getState() }), [node.id, node.initialState]);
  const filteredCalc = useMemo(() => {
    if (!calcSnapshots) return {};
    if (!node.calcHandles?.length) return calcSnapshots;
    return Object.fromEntries(node.calcHandles.filter(h => Object.hasOwn(calcSnapshots, h)).map(h => [h, calcSnapshots[h]]));
  }, [calcSnapshots, node.calcHandles]);

  const srcdoc = useMemo(
    () => buildSrcdoc(node, nonceRef.current, readM3ETokens(), initialState, filteredCalc),
    [node, initialState, filteredCalc],
  );
  const postTheme = (w: Window) => w.postMessage({ nonce: nonceRef.current, type: 'mangekyo:theme', ...readM3ETokens() }, '*');

  useEffect(() => {
    setFailed(null);
    setReady(false);
    const timer = window.setTimeout(() => {
      setReady(curr => {
        if (!curr) setFailed('微画布初始化超时，已切换为文字摘要。');
        return curr;
      });
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [srcdoc]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || event.source !== frameWin || event.origin !== 'null') return;
      const msg = validateBridgeMessage(event.data, nonceRef.current);
      if (!msg) return;
      if (msg.type === 'mangekyo:ready') {
        setReady(true);
        postTheme(frameWin);
      } else if (msg.type === 'mangekyo:height') setHeight(msg.height);
      else if (msg.type === 'mangekyo:setState') bridgeRef.current.setState({ [node.id]: msg.patch, ...msg.patch });
      else if (msg.type === 'mangekyo:submit') {
        if (!locked) bridgeRef.current.submit(msg.capturePayload);
      } else if (msg.type === 'mangekyo:error') setFailed(msg.message);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [node.id, locked]);

  useEffect(() => {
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
