import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SIM_CHANNEL, simBindings, simPatch, type SimState } from '@mangekyo/presentation-runtime/mkx';
import { makeNonce, readM3ETokens } from '../canvas-theme.ts';
import { usePageDocState } from '../page-doc-state.ts';
import { brush, numeric, raw, type NodeProps } from './bindings.ts';

function simTheme() {
  const { theme, tokens } = readM3ETokens();
  const roles = Object.fromEntries(Object.entries(tokens).map(([name, value]) => [
    name.slice(2).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()), value,
  ]));
  return {
    ...roles, mode: theme, accent: roles.onInfoContainer, warn: roles.tertiary,
    positive: roles.pulse, negative: roles.error, muted: roles.onSurfaceVariant,
  };
}

type Status = 'loading' | 'playing' | 'paused' | 'slow' | 'error';

function Session({ node, scene }: NodeProps) {
  const { attrs, raw: script } = node;
  const width = Number(raw(attrs.width)) || 640;
  const height = Number(raw(attrs.height)) || 360;
  const fps = Number(raw(attrs.fps)) || 60;
  const controls = !!numeric(attrs.controls, scene.vars);
  const bind = useMemo(() => simBindings(attrs.bind), [attrs.bind]);
  const { values, setSymValues } = usePageDocState(scene.scopeId);
  const iframe = useRef<HTMLIFrameElement>(null);
  const known = useRef<SimState | null>(null);
  const [nonce, setNonce] = useState(makeNonce);
  const [status, setStatus] = useState<Status>('loading');
  const live = !!(node.closed && script?.trim());
  const loading = status === 'loading';
  const failed = status === 'error';
  const slow = status === 'slow';

  const post = useCallback((action: string, data?: object) => {
    iframe.current?.contentWindow?.postMessage({ type: SIM_CHANNEL, nonce, action, ...data }, '*');
  }, [nonce]);

  function init() {
    known.current = simPatch(values, bind);
    post('init', { width, height, fps, bind, script, state: known.current, theme: simTheme() });
  }

  useLayoutEffect(() => {
    if (!live || failed) return;
    function receive(event: MessageEvent) {
      const win = iframe.current?.contentWindow;
      const msg = event.data;
      if (!win || event.source !== win || event.origin !== 'null' || !known.current) return;
      if (msg?.type !== SIM_CHANNEL || msg.nonce !== nonce) return;
      if (msg.action === 'ready') setStatus('playing');
      if (msg.action === 'error') setStatus('error');
      if (msg.action === 'slow') setStatus('slow');
      if (msg.action === 'state') {
        const clean = simPatch(msg.patch, bind);
        Object.assign(known.current, clean);
        setSymValues(clean);
      }
    }
    window.addEventListener('message', receive);
    const observer = new MutationObserver(() => post('theme', { theme: simTheme() }));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] });
    return () => {
      observer.disconnect();
      window.removeEventListener('message', receive);
    };
  }, [live, failed, bind, nonce, post, setSymValues]);

  useLayoutEffect(() => {
    if (!live || !loading) return;
    const id = window.setTimeout(() => setStatus('error'), 8000);
    return () => window.clearTimeout(id);
  }, [live, loading, nonce]);

  useLayoutEffect(() => {
    if (!known.current) return;
    const delta = simPatch(values, bind);
    for (const key of Object.keys(delta)) {
      if (Object.is(known.current[key], delta[key])) delete delta[key];
    }
    if (!Object.keys(delta).length) return;
    Object.assign(known.current, delta);
    post('state', { patch: delta });
  }, [values, bind, post]);

  function control(action: 'play' | 'pause' | 'step' | 'reset') {
    post(action);
    if (action === 'play') setStatus('playing');
    else if (action !== 'reset' || status !== 'playing') setStatus('paused');
  }

  function retry() {
    known.current = null;
    setNonce(makeNonce());
    setStatus('loading');
  }

  return (
    <div className="mkx-node mkx-Sim" {...brush(node, scene)}>
      <div className="mkx-sim-surface" style={{ aspectRatio: width + ' / ' + height }}>
        {live && !failed && (
          <iframe ref={iframe} src="/sandbox/micro-canvas" sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={init}
            title={raw(attrs.title ?? attrs.label) || '互动仿真'} />
        )}
        {loading && <span role="status">{scene.fallback} · 正在准备演示</span>}
        {failed && <span role="status">{scene.fallback} · 演示暂时无法运行</span>}
      </div>
      {slow && <small role="status">这段演示运行较慢，已自动暂停。可以重试或重置演示。</small>}
      {loading && controls && <div aria-hidden="true" className="mkx-sim-reserve" />}
      {failed && <button type="button" onClick={retry}>重试</button>}
      {!loading && !failed && (controls || slow || status === 'paused') && (
        <div className="mkx-choices" role="group" aria-label="仿真控制">
          {status === 'playing'
            ? <button type="button" onClick={() => control('pause')}>暂停</button>
            : <button type="button" onClick={() => control('play')}>{slow ? '重试' : '播放'}</button>}
          <button type="button" onClick={() => control('step')}>单步</button>
          <button type="button" onClick={() => control('reset')}>重置</button>
        </div>
      )}
    </div>
  );
}

export function MkxSimFrame({ node, scene }: NodeProps) {
  if (node.closed && !node.raw?.trim()) return <p className="mkx-fallback">{scene.fallback}</p>;
  // Keep the frame alive across bus updates and streamed siblings. A new program gets a fresh realm and nonce.
  const key = JSON.stringify([node.raw, node.attrs]);
  return <Session key={key} node={node} scene={scene} />;
}
