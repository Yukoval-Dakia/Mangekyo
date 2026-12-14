import { useLayoutEffect, useState } from 'react';
import type { MkxElement } from '@mangekyo/contracts/presentation';
import { numeric, raw, type NodeProps } from './bindings.ts';
import { reducedMotion } from './transition.ts';

function clock({ attrs: a }: MkxElement) {
  const from = a.from ?? a.min;
  const to = a.to ?? a.max;
  const start = from === undefined ? 0 : numeric(from, {}, NaN);
  const end = to === undefined ? (a.from === undefined ? 10 : 1) : numeric(to, {}, NaN);
  const span = end - start;
  const duration = numeric(a.duration, {});
  const speed = numeric(a.speed, {});
  const rate = duration > 0 ? span / duration : speed > 0 ? speed : 1;
  const enabled = span > 0 && Number.isFinite(span) && rate > 0 && Number.isFinite(rate);
  const loop = raw(a.loop).trim();
  const mode = loop === 'true' || loop === 'wrap' ? 'wrap' : loop === 'pingpong' ? 'pingpong' : 'once';
  const value = Number.isFinite(start) ? start : 0;
  return {
    value, start: value, end: enabled ? end : value, rate, mode, enabled, reverse: false,
    playing: enabled && raw(a.autoplay).trim() === 'true' && !reducedMotion(),
  };
}

type Clock = ReturnType<typeof clock>;
export type Clocks = ReadonlyMap<string, Clock>;

function advance(c: Clock, seconds: number): Clock {
  if (!c.playing) return c;
  const span = c.end - c.start;
  const elapsed = (c.reverse ? c.end - c.value : c.value - c.start) + seconds * c.rate;
  if (c.mode === 'once' && elapsed >= span) return { ...c, value: c.end, playing: false };
  const reverse = c.mode === 'pingpong' && (Math.floor(elapsed / span) % 2 === 1) !== c.reverse;
  const offset = elapsed % span;
  return { ...c, reverse, value: reverse ? c.end - offset : c.start + offset };
}

export function useClocks(declarations: Map<string, MkxElement>) {
  const [clocks, setClocks] = useState(() => {
    const initial = new Map<string, Clock>();
    for (const [name, node] of declarations) if (node.tag === 'Clock') initial.set(name, clock(node));
    return initial;
  });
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
      setClocks(current => new Map([...current].map(([key, c]) => [key, advance(c, seconds)])));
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
    setClocks(current => {
      const c = current.get(name);
      if (!c?.enabled) return current;
      const toggle = action === 'toggle';
      const restart = action === 'reset' || (toggle && c.mode === 'once' && c.value === c.end);
      const value = restart ? c.start : typeof action === 'number' ? action : c.value;
      return new Map(current).set(name, { ...c, value, playing: toggle && !c.playing, reverse: toggle && c.reverse });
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
