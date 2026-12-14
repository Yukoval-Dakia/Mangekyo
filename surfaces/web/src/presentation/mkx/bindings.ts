import type { KeyboardEvent, PointerEvent, SyntheticEvent } from 'react';
import { evaluateMathExpr } from '@mangekyo/presentation-runtime/math-expr';
import type { InlineNode, MkxAttribute, MkxElement, MkxNode } from '@mangekyo/contracts/presentation';
import { mapDollarMath, stripInline } from '@mangekyo/presentation-runtime/mkx';
import { sanitizeSymKey, type SymRoleTone, type SymValue } from '../page-doc-state.ts';

type Attr = MkxAttribute | undefined;
export type Values = Record<string, number>;
export interface Scene {
  capture?: import('./capture.ts').CaptureProps | undefined;
  simple?: boolean;
  vars: Values;
  values: Readonly<Record<string, SymValue>>;
  inline: ReadonlyMap<MkxNode, InlineNode[]>;
  symRoles: Readonly<Record<string, SymRoleTone>>;
  streaming: boolean;
  fallback: string;
  scopeId: string;
  activeSym: string | null;
  setActiveSym: (key: string | null) => void;
  update: (patch: Values) => void;
}
export interface NodeProps {
  node: MkxElement;
  scene: Scene;
}

export function raw(a: Attr): string {
  return typeof a === 'object' ? a.expr : a === true ? 'true' : a ?? '';
}

export function numeric(a: Attr, vars: Values, fallback = 0): number {
  const expr = raw(a);
  if (!expr) return fallback;
  if (expr === 'true' || expr === 'false') return Number(expr === 'true');
  const n = evaluateMathExpr(expr, vars);
  return Number.isFinite(n) ? n : fallback;
}

export function format(n: number) {
  return Number.isFinite(n) ? String(Number(n.toPrecision(10))) : '—';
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
