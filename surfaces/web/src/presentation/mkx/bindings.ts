import type { KeyboardEvent, PointerEvent, SyntheticEvent } from 'react';
import { evaluateMathExpr } from '@mangekyo/presentation-runtime/math-expr';
import type { InlineNode, MkxAttribute, MkxElement, MkxNode } from '@mangekyo/contracts/presentation';
import { mapDollarMath, stripInline } from '@mangekyo/presentation-runtime/mkx';
import { sanitizeSymKey, type SymRoleTone, type SymValue } from '../page-doc-state.ts';
import type { useClocks } from './clock.tsx';

type Attr = MkxAttribute | undefined;
export type Values = Record<string, number>;
export interface Scene extends ReturnType<typeof useClocks> {
  repeats: Map<MkxElement, Scene[]>;
  branches: Map<MkxElement, Branch>;
  sliderRanges: Map<string, [number, number]>;
  capture?: import('./capture.ts').CaptureProps | undefined;
  simple?: boolean;
  vars: Values;
  readonly initialVars: Values;
  values: Readonly<Record<string, SymValue>>;
  inline: ReadonlyMap<MkxNode, InlineNode[]>;
  symRoles: Readonly<Record<string, SymRoleTone>>;
  streaming: boolean;
  fallback: string;
  scopeId: string;
  activeSym: string | null;
  setActiveSym: (key: string | null) => void;
  update: (patch: Values, transition?: number) => void;
  stageTransition: number;
  cancelTransition: () => void;
}
export interface NodeProps {
  node: MkxElement;
  scene: Scene;
}

export function raw(a: Attr): string {
  return typeof a === 'object' ? a.expr : a === true ? 'true' : a ?? '';
}

export function numeric(a: Attr, vars: Values, fallback = 0): number {
  const expr = raw(a).trim();
  if (!expr) return fallback;
  if (expr === 'true' || expr === 'false') return Number(expr === 'true');
  const n = evaluateMathExpr(expr, vars);
  return Number.isFinite(n) ? n : fallback;
}

export function format(n: number) {
  return Number.isFinite(n) ? String(Number(n.toPrecision(10))) : '—';
}

export function sliderSettings({ attrs }: MkxElement, vars: Values, limits?: [number, number]) {
  const start = numeric(attrs.min, vars);
  const end = Math.max(start, numeric(attrs.max, vars, 100));
  const rawStep = numeric(attrs.step, vars, 1);
  const step = rawStep > 0 ? rawStep : 1;
  if (!limits) return { min: start, max: end, step, empty: false };
  const [lo, hi] = limits;
  // HTML range steps start at min. Keep the original lattice when a drag narrows the interval.
  const index = Math.ceil(Number(((lo - start) / step).toPrecision(15)));
  const first = index === 0 ? start : Number((start + index * step).toPrecision(15));
  const min = Math.max(lo, first);
  if (!Number.isFinite(min) || min > hi) return { min: start, max: end, step, empty: true };
  return { min, max: hi, step, empty: false };
}

export function text(a: Attr, vars: Values): string {
  if (typeof a === 'object') return format(numeric(a, vars, NaN));
  const value = raw(a);
  const interpolate = (part: string) => part.replace(/\{([^{}]+)\}/g, (_, expr) => format(evaluateMathExpr(expr, vars)));
  return value.includes('$') ? mapDollarMath(value, interpolate, span => span).join('') : interpolate(value);
}

export function content(nodes: MkxNode[], vars: Values) {
  return nodes.map(n => n.kind === 'text' ? stripInline(n.text, true) : n.kind === 'expr' ? text(n, vars) : '').join('');
}

export function numbers(a: Attr, vars: Values) {
  const items = raw(a).split(/[\s,[\]"]+/).filter(Boolean).map(v => numeric(v, vars, NaN));
  return items.every(Number.isFinite) ? items : [];
}

export function shown(node: MkxElement, vars: Values) {
  return node.attrs.visible === undefined || Boolean(numeric(node.attrs.visible, vars));
}

export function brush(node: MkxElement, scene: Scene, key = sanitizeSymKey(node.attrs.sym)) {
  return {
    'data-highlight': numeric(node.attrs.highlight, scene.vars) ? 'true' : undefined,
    'data-muted': numeric(node.attrs.muted, scene.vars) ? 'true' : undefined,
    ...symbolEvents(node, scene, key),
  };
}

function symbolEvents(node: MkxElement, scene: Scene, key: string | null) {
  if (!key) return {};
  const active = scene.activeSym === key;
  const activate = (e: SyntheticEvent) => {
    if ((e.target as Element).closest('[data-sym]') === e.currentTarget) scene.setActiveSym(key);
  };
  const clear = () => {
    if (active) scene.setActiveSym(null);
  };
  return {
    'data-sym': key,
    'data-sym-tone': node.attrs.tone || node.attrs.stroke || node.attrs.fill ? undefined : scene.symRoles[key],
    'data-sym-active': active ? 'true' : undefined,
    tabIndex: 0,
    onFocus: activate,
    onBlur: clear,
    onPointerEnter: (e: PointerEvent) => { if (e.pointerType !== 'touch') activate(e); },
    onPointerLeave: (e: PointerEvent) => { if (e.pointerType !== 'touch') clear(); },
    onClick: activate,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        scene.setActiveSym(active ? null : key);
      }
    },
  };
}

// A list can reference existing numeric symbols by key. Only validated, flat JSON lists reach here.
export function listValues(attr: Attr, vars: Values) {
  const value = raw(attr).trim();
  if (!value.startsWith('[')) return [numeric(attr, vars, NaN)];
  const items: (number | string)[] = JSON.parse(value);
  return items.map(item => typeof item === 'number' ? item : vars[item] ?? NaN);
}

export function tickValues(attr: Attr, vars: Values, min: number, max: number, limit: number) {
  const span = max - min;
  if (!Number.isFinite(span) || span <= 0) return [];
  const values = listValues(attr, vars);
  if (!raw(attr).trimStart().startsWith('[')) {
    const n = values[0]!;
    if (!Number.isInteger(n) || n <= 0) return [];
    const count = Math.min(limit, n);
    return Array.from({ length: count }, (_, i) => i === count - 1 ? max : min + span * (i / (count - 1)));
  }
  const sorted = [...new Set(values.filter(v => v >= min && v <= max))].sort((a, b) => a - b);
  if (sorted.length <= limit) return sorted;
  return Array.from({ length: limit }, (_, i) => sorted[Math.round(i * (sorted.length - 1) / (limit - 1))]!);
}

function iterations({ attrs: a }: MkxElement, vars: Values) {
  const limit = 64;
  if (a.over !== undefined) return listValues(a.over, vars).slice(0, limit).filter(Number.isFinite);
  if (a.count !== undefined) return Array.from({ length: Math.min(limit, Math.floor(numeric(a.count, vars))) }, (_, i) => i);
  const from = numeric(a.from, vars, NaN);
  const to = numeric(a.to, vars, NaN);
  const step = a.step === undefined ? 1 : numeric(a.step, vars, NaN);
  const values: number[] = [];
  if (!(step > 0) || !(from <= to)) return values;
  for (let i = 0; i < limit; i++) {
    const value = from + step * i;
    if (!Number.isFinite(value) || (i > 0 && value <= values[i - 1]!)) break;
    // Keep an inclusive decimal endpoint (e.g. 3 * 0.1) without advancing past it.
    const tolerance = Number.EPSILON * Math.max(Math.abs(from), Math.abs(to), step * i);
    if (value > to && value - to > tolerance) break;
    values.push(Math.min(value, to));
    if (value >= to) break;
  }
  return values;
}

interface Branch {
  children: MkxNode[];
  pick: (value: string) => void;
  navigation?: { options: MkxElement[]; values: string[]; index: number };
  revealed?: boolean;
}

function branch(node: MkxElement, vars: Values, picked: string | undefined, pick: Branch['pick']): Branch {
  if (node.tag === 'PredictGate') {
    return { revealed: !!picked, children: picked ? node.children : [], pick };
  }
  const tag = node.tag === 'Stepper' ? 'Step' : 'Tab';
  const options = node.children.filter((n): n is MkxElement => n.kind === 'element' && n.tag === tag && shown(n, vars));
  const bind = raw(node.attrs.bind);
  const values = options.map((n, i) => text(n.attrs.value, vars) || String(i));
  const selected = bind in vars ? String(vars[bind]) : picked ?? text(node.attrs.active, vars);
  const index = Math.max(0, values.indexOf(selected));
  const active = options[index];
  return { navigation: { options, values, index }, children: active ? [active] : [], pick };
}

// Plan once per block render. Navigation, repeat budgets and control bounds share the mounted subtree.
export function planScene(
  nodes: MkxNode[], root: Scene, choices: ReadonlyMap<string, string>, choose: (key: string, value: string) => void,
) {
  let remaining = 256;
  const mountedChoices = new Map<string, string>();
  function collect(children: MkxNode[], scene: Scene, prefix: string) {
    const { vars } = scene;
    const repeats: [MkxElement, string][] = [];
    let cost = 0;
    function visit(node: MkxNode, path: string) {
      if (node.kind === 'element') {
        if (!shown(node, vars)) return;
        if (node.tag === 'Slider' && node.attrs.bind) {
          const key = raw(node.attrs.bind);
          const { min, max } = sliderSettings(node, vars);
          const prior = root.sliderRanges.get(key);
          root.sliderRanges.set(key, prior ? [Math.max(prior[0], min), Math.min(prior[1], max)] : [min, max]);
        }
        cost++;
        if (node.tag === 'Repeat') {
          repeats.push([node, path]);
          return;
        }
        let mounted = node.children;
        if (!scene.simple && ['Tabs', 'Stepper', 'PredictGate'].includes(node.tag)) {
          const key = path + ':' + node.tag;
          const picked = choices.get(key);
          if (picked !== undefined) mountedChoices.set(key, picked);
          const active = branch(node, vars, picked, value => choose(key, value));
          scene.branches.set(node, active);
          mounted = active.children;
          // Visible option indices shift when a sibling hides. Keep nested choices with their original node.
          path = active.navigation && mounted[0] ? key + ':' + node.children.indexOf(mounted[0]) : key;
        }
        mounted.forEach((child, i) => visit(child, path + '.' + i));
      } else {
        cost++;
      }
    }
    children.forEach((child, i) => visit(child, prefix + '.' + i));
    return { repeats, cost };
  }
  function plan(nodes: [MkxElement, string][], scene: Scene) {
    for (const [node, path] of nodes) {
      if (!remaining) return;
      if (!shown(node, scene.vars) || !node.children.length) continue;
      const scopes: Scene[] = [];
      scene.repeats.set(node, scopes);
      const name = raw(node.attrs.var);
      for (const value of iterations(node, scene.vars)) {
        const vars = Object.freeze(Object.assign(Object.create(null), scene.vars, { [name]: value }));
        const values = Object.freeze(Object.assign(Object.create(null), scene.values, { [name]: value }));
        const local: Scene = {
          ...scene, vars, values, repeats: new Map(), branches: new Map(),
          update(patch, transition) {
            const { [name]: ignored, ...outer } = patch;
            scene.update(outer, transition);
          },
        };
        const { repeats, cost } = collect(node.children, local, path + 'r' + scopes.length);
        if (remaining < cost) break;
        remaining -= cost;
        scopes.push(local);
        plan(repeats, local);
      }
    }
  }
  plan(collect(nodes, root, '').repeats, root);
  return mountedChoices;
}
