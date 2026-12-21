import type { MkxDocument, MkxElement, MkxNode } from '@mangekyo/contracts/presentation';
import { metricDisplay, raw, resolveMkxValues, sliderSettings, text, type Values } from './values.ts';

export type MkxTrial = { readonly vary: string; readonly at: readonly number[] };
const containers = new Set(['Card', 'Stack', 'Row', 'Grid', 'Column', 'Panel', 'Compare', 'Callout', 'Formula']);
const sampleLimit = 4;

/** A what-if table for an already validated presentation. Read only the
 * initial state and explicit variations. No script, capture, timeline,
 * navigation state, dynamic range, or invisible branch can be simulated. */
export function sampleMkxMetrics(doc: MkxDocument, trial?: MkxTrial) {
  const declarations = new Map<string, MkxElement>();
  const sliders = new Map<string, MkxElement>();
  const metrics: MkxElement[] = [];
  function include(node: MkxNode): boolean {
    if (node.kind !== 'element') return true;
    const { attrs, tag } = node;
    if (attrs.visible !== undefined || attrs.bindSlot !== undefined || node.raw !== undefined) return false;
    if (tag === 'State' || tag === 'Derive') {
      const name = raw(attrs.name);
      if (!name || declarations.has(name) || declarations.size >= 24) return false;
      declarations.set(name, node);
    } else if (tag === 'Slider') {
      const name = raw(attrs.bind);
      if (!name || sliders.has(name) || sliders.size >= 3) return false;
      sliders.set(name, node);
    } else if (tag === 'Metric') {
      if (attrs.value === undefined || metrics.length >= 6) return false;
      metrics.push(node);
    } else if (!containers.has(tag)) return false;
    return node.children.every(include);
  }
  if (doc.errors.length || !doc.children.every(include) || !metrics.length || !sliders.size) return;
  const initial = resolveMkxValues(declarations, Object.create(null), undefined, sliders);
  if (initial.pending.size) return;
  const controls = [];
  for (const [name, slider] of sliders) {
    if (declarations.get(name)?.tag !== 'State') return;
    const { min, max, step } = sliderSettings(slider, initial.vars);
    if (!Number.isFinite(min) || max <= min || !Number.isFinite((max - min) / step)) return;
    const value = initial.vars[name];
    if (value === undefined || !onStep(value, min, max, step)) return;
    controls.push({ name, initial: value, min, max, step });
  }

  function measure(vars: Values) {
    const row = metrics.map(node => {
      const value = metricDisplay(node, vars);
      return { label: text(node.attrs.label ?? node.attrs.title, vars), value, unit: text(node.attrs.unit, vars) };
    });
    if (row.every(m => m.value.trim() && Number.isFinite(Number(m.value))) && JSON.stringify(row).length <= 800) return row;
    return undefined;
  }

  const baseline = measure(initial.vars);
  if (!baseline) return;
  if (!trial) return { controls, baseline };
  const { vary, at } = trial;
  const control = controls.find(c => c.name === vary);
  if (!control || !Array.isArray(at) || !at.length || at.length > sampleLimit) return;
  const rows = [];
  for (const value of at) {
    if (!onStep(value, control.min, control.max, control.step)) return;
    // Keep other independent controls fixed at the original state. Resolve
    // all derived variables again, including forward references.
    const state = Object.create(null) as Values;
    for (const [name, node] of declarations) if (node.tag === 'State') state[name] = initial.vars[name]!;
    state[vary] = value;
    const { vars, pending } = resolveMkxValues(declarations, state);
    if (pending.size) return;
    for (const { name, min, max, step } of controls) {
      const next = sliderSettings(sliders.get(name)!, vars);
      if (next.min !== min || next.max !== max || next.step !== step) return;
    }
    const observed = measure(vars);
    if (!observed) return;
    rows.push({ value, metrics: observed });
  }
  return { controls, baseline, vary, rows };
}

function onStep(value: number, min: number, max: number, step: number) {
  if (!Number.isFinite(value) || value < min || value > max) return false;
  const index = (value - min) / step;
  return Number.isSafeInteger(Math.round(index)) && Math.abs(index - Math.round(index)) <= 1e-8;
}
