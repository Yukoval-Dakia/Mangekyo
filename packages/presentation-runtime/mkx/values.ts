import type { MkxAttribute, MkxElement } from '@mangekyo/contracts/presentation';
import { evaluateMathExpr } from '../math-expr.ts';
import { mapDollarMath } from './dollar-math.ts';

type Attr = MkxAttribute | undefined;
export type Values = Record<string, number>;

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

export function shown(node: MkxElement, vars: Values) {
  return node.attrs.visible === undefined || Boolean(numeric(node.attrs.visible, vars));
}

// The display and a classroom experiment must use the same declaration
// order, undefined-value behaviour and number formatting.
export function resolveMkxValues(
  declarations: ReadonlyMap<string, MkxElement>, values: Readonly<Record<string, unknown>>,
  clocks?: ReadonlyMap<string, { readonly value: number }>,
) {
  const vars: Values = Object.create(null);
  const pending = new Map(declarations);
  // Resolve forward references too. A cycle or undefined expression cannot keep the loop alive.
  while (pending.size) {
    const previous = pending.size;
    for (const [name, { tag, attrs }] of pending) {
      const current = tag === 'State' ? values[name] : clocks?.get(name)?.value;
      const expr = tag === 'State' ? attrs.initial ?? attrs.value ?? '0' : tag === 'Derive' ? attrs.expr ?? attrs.value : undefined;
      const value = typeof current === 'number' || typeof current === 'boolean' ? Number(current) : numeric(expr, vars, NaN);
      if (!Number.isFinite(value)) continue;
      vars[name] = value;
      pending.delete(name);
    }
    if (pending.size === previous) break;
  }
  return { vars, pending };
}

export function metricDisplay({ attrs: a }: MkxElement, vars: Values) {
  const value = text(a.value, vars);
  const digits = Math.max(0, Math.min(10, numeric(a.precision, vars, 2)));
  const number = typeof a.value === 'object' ? numeric(a.value, vars, NaN) : value.trim() ? Number(value) : NaN;
  const fixed = Number.isFinite(number) ? number.toFixed(digits).replace(/^-0(?=\.0+$|$)/, '0') : '—';
  return (a.compact || a.precision) && !value.includes('$') ? fixed : value;
}
