import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SimState } from '@mangekyo/contracts/presentation';
import { SIM_CHANNEL, simBindings, simPatch } from '@mangekyo/presentation-runtime/mkx';
import { makeNonce, readM3ETokens } from '../canvas-theme.ts';
import { usePageDocState } from '../page-doc-state.ts';
import { binding, type Binding } from './capture.ts';
import { isRecord, safeParseJson } from '../../shared/safe-values.ts';
import { brush, format, numeric, raw, type NodeProps } from './bindings.ts';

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

type Sample = number | boolean | (number | boolean)[];

function readSnapshot(patch: unknown, keys: string[], inputs: SimState) {
  if (!isRecord(patch) || !isRecord(patch.state) || typeof patch.elapsedSec !== 'number' ||
    !Number.isFinite(patch.elapsedSec) || patch.elapsedSec < 0) return;
  const state: Record<string, Sample> = Object.create(null);
  const scalar = (value: unknown): value is number | boolean => typeof value === 'boolean' || Number.isFinite(value);
  for (const key of keys) {
    const value = patch.state[key];
    if (scalar(value) || (Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every(scalar))) state[key] = value;
    else return;
  }
  return { kind: 'sim-snapshot', inputs, state, elapsedSec: patch.elapsedSec };
}

function formatSimInputs(inputs: unknown): string {
  if (!isRecord(inputs)) return '';
  return Object.entries(inputs)
    .filter(([, value]) => typeof value === 'number' || typeof value === 'boolean')
    .map(([key, value]) => `${key}=${typeof value === 'number' ? format(value) : String(value)}`)
    .join('，');
}

function SnapshotFields({ keys, target, inputs }: { keys: string[]; target: Binding; inputs: SimState }) {
  if (!keys.length) {
    const saved = target.data.kind === 'sim-snapshot' ? formatSimInputs(target.data.inputs) : '';
    return <div className="mkx-node mkx-draw">
      <button type="button" disabled={target.disabled}
        onClick={() => target.structured({ kind: 'sim-snapshot', inputs })}>记录当前参数</button>
      {saved && <small role="status">已记录参数：{saved}</small>}
    </div>;
  }
  return <StateFields keys={keys} target={target} inputs={inputs} />;
}

function StateFields({ keys, target, inputs }: { keys: string[]; target: Binding; inputs: SimState }) {
  const saved = isRecord(target.data.state) ? target.data.state : {};
  const savedInputs = target.data.kind === 'sim-snapshot' ? formatSimInputs(target.data.inputs) : '';
  const [draft, edit] = useState<Record<string, string>>({});
  const [elapsedSec, setElapsed] = useState(Number(target.data.elapsedSec ?? 0));
  const state = Object.fromEntries(keys.map(key => [key, Object.hasOwn(draft, key) ? safeParseJson(draft[key]) : saved[key]]));
  const sample = readSnapshot({ state, elapsedSec }, keys, inputs);
  return <fieldset className="mkx-node mkx-draw" disabled={target.disabled}>
    <legend>{target.label} · 仿真状态</legend>
    {savedInputs && <small>已记录参数：{savedInputs}</small>}
    <label>时间（秒）<input type="number" min={0} step="any" value={elapsedSec}
      onChange={e => setElapsed(Number(e.target.value))} /></label>
    <small>填写数值、true、false 或数组，如 [1,2]。</small>
    {keys.map(key => <label key={key}>状态量 {key}
      <input value={Object.hasOwn(draft, key) ? draft[key] : JSON.stringify(saved[key]) ?? ''}
        onChange={e => edit({ ...draft, [key]: e.target.value })} />
    </label>)}
    <button type="button" disabled={target.disabled || !sample}
      onClick={() => sample && target.structured(sample)}>记录当前状态</button>
  </fieldset>;
}

function Session({ node, scene }: NodeProps) {
  const { attrs, raw: script } = node;
  const width = Number(raw(attrs.width)) || 640;
  const height = Number(raw(attrs.height)) || 360;
  const fps = Number(raw(attrs.fps)) || 60;
  const controls = !!numeric(attrs.controls, scene.vars);
  const bind = useMemo(() => simBindings(attrs.bind), [attrs.bind]);
  const target = binding({ node, scene });
  const captureKeys = target && simBindings(attrs.captureKeys);
  const pending = useRef<SimState | undefined>(undefined);
  const [invalid, setInvalid] = useState(false);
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
    post('init', { width, height, fps, bind, script, ...(captureKeys && { captureKeys }), state: known.current, theme: simTheme() });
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
      if (msg.action === 'snapshot' && pending.current && captureKeys && target) {
        const sample = readSnapshot(msg.patch, captureKeys, pending.current);
        pending.current = undefined;
        setInvalid(!sample);
        if (sample) target.structured(sample);
      }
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
  }, [live, failed, bind, nonce, post, setSymValues, captureKeys, target]);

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
            title={target?.label || raw(attrs.title ?? attrs.label) || '互动仿真'} />
        )}
        {loading && <span role="status">{scene.fallback} · 正在准备演示</span>}
        {failed && <span role="status">{scene.fallback} · 演示暂时无法运行</span>}
      </div>
      {target && captureKeys && !loading && !failed && <>
        <button type="button" disabled={target.disabled} onClick={() => {
          const inputs = simPatch(
            { ...scene.vars, ...values, ...(known.current ?? {}) },
            bind?.filter(k => !captureKeys.includes(k)) ?? [],
          );
          if (!captureKeys.length) return target.structured({ kind: 'sim-snapshot', inputs });
          pending.current = inputs;
          post('snapshot');
        }}>{captureKeys.length ? '记录当前状态' : '记录当前参数'}</button>
        <small role="status">{invalid ? '当前状态不完整，请调整后重试。' :
          target.data.kind === 'sim-snapshot' && (captureKeys.length
            ? '已记录 ' + target.data.elapsedSec + ' 秒处的状态'
            : (() => {
                const recorded = formatSimInputs(target.data.inputs);
                return recorded ? '已记录参数：' + recorded : '已记录当前参数';
              })())}</small>
      </>}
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
  const target = binding({ node, scene });
  const { values } = usePageDocState(scene.scopeId);
  if (scene.capture?.readOnly || scene.simple) {
    const keys = simBindings(node.attrs.captureKeys);
    const bind = simBindings(node.attrs.bind);
    return target && keys ? <SnapshotFields keys={keys} target={target}
      inputs={simPatch({ ...scene.vars, ...values }, bind?.filter(k => !keys.includes(k)) ?? [])} /> : <p>{scene.fallback}</p>;
  }
  if (node.closed && !node.raw?.trim()) return <p className="mkx-fallback">{scene.fallback}</p>;
  // Keep the frame alive across bus updates and streamed siblings. A new program gets a fresh realm and nonce.
  const key = JSON.stringify([node.raw, node.attrs]);
  return <Session key={key} node={node} scene={scene} />;
}
