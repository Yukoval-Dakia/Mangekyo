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

const DEFAULT_SLIDER_MIN = 0;
const DEFAULT_SLIDER_MAX = 10;

export function sliderSettings({ attrs }: MkxElement, vars: Values, limits?: [number, number]) {
  const start = numeric(attrs.min, vars, DEFAULT_SLIDER_MIN);
  const fallbackMax = start < DEFAULT_SLIDER_MAX ? DEFAULT_SLIDER_MAX : start + DEFAULT_SLIDER_MAX;
  const end = Math.max(start, numeric(attrs.max, vars, fallbackMax));
  const span = end - start;
  const fallbackStep = span > 0 && span <= 2 ? 0.1 : 1;
  const rawStep = numeric(attrs.step, vars, fallbackStep);
  const step = rawStep > 0 ? rawStep : fallbackStep;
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

function defaultStateValue(
  name: string, vars: Values, sliders: ReadonlyMap<string, MkxElement> | undefined, strict: boolean,
) {
  const slider = sliders?.get(name);
  if (!slider) return 0;
  if (strict) {
    const min = slider.attrs.min === undefined ? DEFAULT_SLIDER_MIN : numeric(slider.attrs.min, vars, NaN);
    const fallbackMax = min < DEFAULT_SLIDER_MAX ? DEFAULT_SLIDER_MAX : min + DEFAULT_SLIDER_MAX;
    const max = slider.attrs.max === undefined ? fallbackMax : numeric(slider.attrs.max, vars, NaN);
    if (!Number.isFinite(min) || !Number.isFinite(max)) return NaN;
    const hi = Math.max(min, max);
    return 0 >= min && 0 <= hi ? 0 : min;
  }
  const { min, max } = sliderSettings(slider, vars);
  return 0 >= min && 0 <= max ? 0 : min;
}

// The display and a classroom experiment must use the same declaration
// order, undefined-value behaviour and number formatting.
export function resolveMkxValues(
  declarations: ReadonlyMap<string, MkxElement>, values: Readonly<Record<string, unknown>>,
  clocks?: ReadonlyMap<string, { readonly value: number }>,
  sliders?: ReadonlyMap<string, MkxElement>,
) {
  const vars: Values = Object.create(null);
  const pending = new Map(declarations);
  // Resolve forward references too. A cycle or undefined expression cannot keep the loop alive.
  while (pending.size) {
    const previous = pending.size;
    for (const [name, { tag, attrs }] of pending) {
      const current = tag === 'State' ? values[name] : clocks?.get(name)?.value;
      const explicit = tag === 'State'
        ? attrs.initial ?? attrs.value
        : tag === 'Derive' ? attrs.expr ?? attrs.value : undefined;
      const value = typeof current === 'number' || typeof current === 'boolean'
        ? Number(current)
        : explicit !== undefined
          ? numeric(explicit, vars, NaN)
          : tag === 'State'
            ? defaultStateValue(name, vars, sliders, true)
            : NaN;
      if (!Number.isFinite(value)) continue;
      vars[name] = value;
      pending.delete(name);
    }
    if (pending.size === previous) {
      let settled = false;
      for (const [name, { tag, attrs }] of pending) {
        if (tag !== 'State' || attrs.initial !== undefined || attrs.value !== undefined) continue;
        vars[name] = defaultStateValue(name, vars, sliders, false);
        pending.delete(name);
        settled = true;
      }
      if (!settled) break;
    }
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
