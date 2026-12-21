import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MkxElement } from '@mangekyo/contracts/presentation';
import { numeric, raw, type NodeProps, type Values } from './bindings.ts';
import { reducedMotion } from './transition.ts';

function clockConfig({ attrs: a }: MkxElement, vars: Values) {
  const from = a.from ?? a.min;
  const to = a.to ?? a.max;
  const start = from === undefined ? 0 : numeric(from, vars, NaN);
  const end = to === undefined ? (a.from === undefined ? 10 : 1) : numeric(to, vars, NaN);
  const span = end - start;
  const duration = numeric(a.duration, vars);
  const speed = numeric(a.speed, vars);
  const rate = duration > 0 ? span / duration : speed > 0 ? speed : 1;
  const enabled = span > 0 && Number.isFinite(span) && rate > 0 && Number.isFinite(rate);
  const loop = raw(a.loop).trim();
  const mode = loop === 'true' || loop === 'wrap' ? 'wrap' : loop === 'pingpong' ? 'pingpong' : 'once';
  const value = Number.isFinite(start) ? start : 0;
  return {
    start: value, end: enabled ? end : value, rate, mode, enabled,
    autoplay: raw(a.autoplay).trim() === 'true',
  };
}

type ClockConfig = ReturnType<typeof clockConfig>;
type ClockRuntime = { readonly value: number; readonly playing: boolean; readonly reverse: boolean };
type Clock = ClockConfig & ClockRuntime;
export type Clocks = ReadonlyMap<string, Clock>;

function clampValue(value: number, config: ClockConfig) {
  return config.enabled ? Math.min(config.end, Math.max(config.start, value)) : config.start;
}

function advance(state: ClockRuntime, config: ClockConfig | undefined, seconds: number): ClockRuntime {
  if (!state.playing || !config?.enabled) return state;
  const current = clampValue(state.value, config);
  const span = config.end - config.start;
  const elapsed = (state.reverse ? config.end - current : current - config.start) + seconds * config.rate;
  if (config.mode === 'once' && elapsed >= span) return { value: config.end, playing: false, reverse: false };
  const reverse = config.mode === 'pingpong' && (Math.floor(elapsed / span) % 2 === 1) !== state.reverse;
  const offset = elapsed % span;
  return { playing: true, reverse, value: reverse ? config.end - offset : config.start + offset };
}

export function useClocks(declarations: Map<string, MkxElement>, vars: Values, readOnly = false) {
  const configs = useMemo(() => {
    const next = new Map<string, ClockConfig>();
    for (const [name, node] of declarations) if (node.tag === 'Clock') {
      const config = clockConfig(node, vars);
      next.set(name, readOnly ? { ...config, enabled: false } : config);
    }
    return next;
  }, [declarations, vars, readOnly]);
  const latest = useRef(configs);
  useLayoutEffect(() => { latest.current = configs; }, [configs]);

  const [runtime, setRuntime] = useState(() => {
    const initial = new Map<string, ClockRuntime>();
    for (const [name, config] of configs) {
      initial.set(name, {
        value: config.start, reverse: false, playing: config.enabled && config.autoplay && !reducedMotion(),
      });
    }
    return initial;
  });

  useLayoutEffect(() => {
    setRuntime(current => {
      let changed = false;
      const next = new Map<string, ClockRuntime>();
      for (const [name, config] of configs) {
        const existing = current.get(name);
        if (existing) {
          next.set(name, existing);
        } else {
          changed = true;
          next.set(name, {
            value: config.start, reverse: false, playing: config.enabled && config.autoplay && !reducedMotion(),
          });
        }
      }
      return !changed && next.size === current.size ? current : next;
    });
  }, [configs]);

  const clocks = useMemo(() => {
    const merged = new Map<string, Clock>();
    for (const [name, config] of configs) {
      const state = runtime.get(name) ?? { value: config.start, reverse: false, playing: false };
      merged.set(name, {
        ...config, value: clampValue(state.value, config), playing: config.enabled && state.playing, reverse: state.reverse,
      });
    }
    return merged;
  }, [configs, runtime]);

  const running = [...clocks.values()].some(c => c.playing);
  useLayoutEffect(() => {
    if (!running) return;
    let frame: number | undefined;
    let previous: number;
    function tick(now: number) {
      if (document.hidden) return;
      const seconds = Math.max(0, Math.min(100, now - previous)) / 1000;
      previous = now;
      frame = requestAnimationFrame(tick);
      setRuntime(current => new Map([...current].map(([key, state]) => [key, advance(state, latest.current.get(key), seconds)])));
    }
    function stop() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    }
    function visibility() {
      stop();
      if (document.hidden) return;
      previous = performance.now();
      frame = requestAnimationFrame(tick);
    }
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [running]);

  function changeClock(name: string, action: 'toggle' | 'reset' | number) {
    setRuntime(current => {
      const config = latest.current.get(name);
      if (!config?.enabled) return current;
      const state = current.get(name) ?? { value: config.start, reverse: false, playing: false };
      const clamped = clampValue(state.value, config);
      const toggle = action === 'toggle';
      const restart = action === 'reset' || (toggle && !state.playing && config.mode === 'once' && clamped >= config.end);
      const value = restart ? config.start : typeof action === 'number' && Number.isFinite(action) ? clampValue(action, config) : clamped;
      return new Map(current).set(name, { value, playing: toggle && !state.playing, reverse: toggle && state.reverse });
    });
  }
  return { clocks, changeClock };
}

export function ClockControls({ node, scene }: NodeProps) {
  const name = raw(node.attrs.name);
  const c = scene.clocks.get(name);
  if (!c || raw(node.attrs.controls).trim() !== 'true') return null;
  const label = c.playing ? '暂停' : '播放';
  return <div className="mkx-Clock" role="group" aria-label={`时间控制 ${name}`}>
    <button type="button" disabled={!c.enabled} aria-label={label}
      onClick={() => scene.changeClock(name, 'toggle')}>{label}</button>
    <button type="button" disabled={!c.enabled} aria-label="复位"
      onClick={() => scene.changeClock(name, 'reset')}>复位</button>
    <input type="range" min={c.start} max={c.end} step="any" value={c.value} disabled={!c.enabled}
      aria-label={`时间进度 ${name}`} onChange={event => scene.changeClock(name, event.target.valueAsNumber)} />
  </div>;
}
