import {
  isRecord, type MkxAttribute, type MkxDocument, type MkxElement, type MkxNode, type MkxSlot,
} from '@mangekyo/contracts/presentation';
import { simBindings } from './sim.ts';

type SlotAddress = { readonly slotId: string; readonly path: string };
type Criterion = {
  readonly inputs: readonly SlotAddress[];
  readonly evaluator?: unknown;
  readonly parameters?: unknown;
};
type BindingResult = { ok: true } | { ok: false; error: string };

const capture = {
  ChoiceGroup: ['minSelect', 'maxSelect', 'layout'],
  InputSlot: ['inputKind', 'unit', 'placeholder'],
  OrderList: [],
  MatchBoard: ['mode'],
  DrawLayer: ['tools', 'maxItems', 'snapGrid'],
};
const items: Record<string, string> = { Choice: 'ChoiceGroup', OrderItem: 'OrderList', MatchItem: 'MatchBoard' };
const reusable = ['Slider', 'Toggle', 'Drag', 'Sim'];
const pointer = /^(?:\/(?:[^~/\0]|~0|~1)*)*$/;
const token = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
const spoilers = /assessment[_-]?contract|expected|grading[_-]?key|rubric|solution|answer|diagnostic[_-]?rules/i;
const gradingScript = /grade|grading|score|correct|earned|matched|errorStage|threshold|tolerance|判分|评分|得分|正确答案/i;
const unsafe = /(?:https?|javascript|vbscript|data|file|ftp|blob)\s*:|\/\/[\w.-]+\.[\w-]+|\b(?:eval|fetch)\s*\(/i;

export function hasUnsafeMkxAssessmentSource(source: string) {
  return unsafe.test(source);
}

export function forbiddenMkxAssessmentText(source: string) {
  return spoilers.test(source) || unsafe.test(source) || /(?:答案|解析|评分标准|评分要点)\s*[：:]/u.test(source);
}

export function hasForbiddenMkxAssessmentNode(node: MkxNode): boolean {
  if (node.kind === 'text') return forbiddenMkxAssessmentText(node.text);
  if (node.kind === 'expr') return forbiddenMkxAssessmentText(node.expr);
  if (forbiddenMkxAssessmentText(node.tag)) return true;
  if (node.tag === 'Sim' && (forbiddenMkxAssessmentText(node.raw ?? '') || gradingScript.test(node.raw ?? ''))) return true;
  for (const [key, attr] of Object.entries(node.attrs)) {
    if (forbiddenMkxAssessmentText(key)) return true;
    if (key === 'bindSlot' || key === 'bindPath') continue;
    const text = typeof attr === 'string' ? attr : attr === true ? '' : attr.expr;
    if (forbiddenMkxAssessmentText(text)) return true;
  }
  return false;
}

export const isCaptureTag = (tag: string) => Object.hasOwn(capture, tag) || Object.hasOwn(items, tag);

function literal(attr: MkxAttribute) {
  return typeof attr === 'string' ? attr : attr === true ? 'true' : attr.expr.trim();
}

export function validCaptureAttribute(tag: string, key: string, attr: MkxAttribute): boolean {
  if (key === 'bindSlot' || key === 'bindPath') {
    return (Object.hasOwn(capture, tag) || reusable.includes(tag)) && typeof attr === 'string' &&
      (key === 'bindSlot' ? token : pointer).test(attr);
  }
  if (tag === 'Sim' && key === 'captureKeys') {
    const keys = simBindings(attr);
    return !!keys && new Set(keys).size === keys.length && !keys.some(key => spoilers.test(key));
  }
  if (tag === 'Choice' || tag === 'OrderItem') return key === 'value' && typeof attr === 'string' && !!attr.trim();
  if (tag === 'MatchItem') return key === 'side' && typeof attr === 'string' && ['left', 'right', 'bucket'].includes(attr);
  if (!Object.hasOwn(capture, tag)) return false;
  const keys: readonly string[] = capture[tag as keyof typeof capture];
  if (!keys.includes(key)) return false;
  const value = literal(attr);
  if (['minSelect', 'maxSelect', 'maxItems', 'snapGrid'].includes(key)) {
    return /^\d+$/.test(value) && Number.isSafeInteger(+value) && (+value > 0 || key === 'minSelect');
  }
  if (typeof attr !== 'string' || !attr.trim() || /url\s*\(/i.test(attr)) return false;
  if (key === 'inputKind') return ['numeric', 'text', 'expr', 'code'].includes(attr);
  if (key === 'layout') return ['list', 'grid', 'inline'].includes(attr);
  if (key === 'mode') return ['pair', 'group'].includes(attr);
  if (key === 'tools') return attr.split(/[,|\s]+/).every(tool => /^(point|vector|segment|dashed|wire|polygon)$/.test(tool));
  return true;
}

type OutputKind = 'numeric' | 'text' | 'structured';

function outputKinds({ tag, attrs }: MkxElement): OutputKind[] {
  switch (tag) {
    case 'Slider': return ['numeric'];
    case 'InputSlot': return [attrs.inputKind === 'numeric' ? 'numeric' : 'text'];
    case 'Toggle': return ['structured', 'text'];
    case 'Drag': return [attrs.axis === 'x' || attrs.axis === 'y' || attrs.mode === 'angle' ? 'numeric' : 'structured'];
    default: return ['structured'];
  }
}

/** Derive a public declaration for a validated prompt using the same kinds as binding validation. */
export function mkxPromptSlots(doc: MkxDocument): MkxSlot[] {
  const slots = new Map<string, Map<string, OutputKind[]>>();
  function visit(nodes: readonly MkxNode[]) {
    for (const node of nodes) {
      if (node.kind !== 'element') continue;
      const { bindSlot, bindPath = '' } = node.attrs;
      if (typeof bindSlot === 'string' && typeof bindPath === 'string') {
        const fields = slots.get(bindSlot) ?? new Map<string, OutputKind[]>();
        const kinds = outputKinds(node);
        const shared = fields.get(bindPath)?.filter(kind => kinds.includes(kind)) ?? kinds;
        if (!shared.length) throw Error('Incompatible prompt controls');
        fields.set(bindPath, shared);
        slots.set(bindSlot, fields);
      }
      visit(node.children);
    }
  }
  visit(doc.children);
  return Array.from(slots, ([slotId, fields]) => ({
    slotId, schemaVersion: '1', fields: Array.from(fields, ([path, kinds]) => ({ path, kind: kinds[0]! })),
  }));
}

function captureError({ tag, attrs, children }: MkxElement, parent?: string) {
  if (attrs.bindSlot !== undefined && !Object.hasOwn(capture, tag) && !reusable.includes(tag)) return 'Unsupported capture binding';
  if (Object.hasOwn(items, tag)) {
    if (items[tag] !== parent) return 'Misplaced capture item';
    const id = tag === 'MatchItem' ? attrs.id : attrs.value;
    if (typeof id !== 'string' || !id.trim() || (tag === 'MatchItem' && !attrs.side)) return 'Missing capture item identity';
  }
  if (tag === 'Sim' && attrs.bindSlot && attrs.captureKeys === undefined) return 'Missing captureKeys';
  if (tag === 'DrawLayer' && parent !== 'Stage') return 'DrawLayer requires Stage';
  if (tag === 'InputSlot' && (!attrs.inputKind || !validCaptureAttribute(tag, 'inputKind', attrs.inputKind))) {
    return 'Invalid inputKind';
  }
  if ((Object.hasOwn(capture, tag) || attrs.bindPath !== undefined || attrs.captureKeys !== undefined) && !attrs.bindSlot) {
    return 'Missing bindSlot';
  }
  if (['ChoiceGroup', 'OrderList', 'MatchBoard'].includes(tag)) {
    const ids = new Set<MkxAttribute>();
    for (const item of children) {
      if (item.kind === 'text' && !item.text.trim()) continue;
      if (item.kind !== 'element' || items[item.tag] !== tag) return 'Invalid capture item';
      const id = item.tag === 'MatchItem' ? item.attrs.id : item.attrs.value;
      if (!id || ids.has(id)) return 'Missing or duplicate capture item';
      ids.add(id);
    }
    if (!ids.size) return 'Missing capture items';
    const min = Number(literal(attrs.minSelect ?? '0'));
    const max = Number(literal(attrs.maxSelect ?? String(ids.size)));
    if (min > max || max > ids.size) return 'Invalid selection bounds';
  }
  return;
}

const address = (slotId: string, path: string) => JSON.stringify([slotId, path]);

function simulationMatches(node: MkxElement, params: unknown) {
  if (!isRecord(params)) return false;
  const keys = simBindings(node.attrs.captureKeys);
  const bind = simBindings(node.attrs.bind);
  if (!keys || !bind || new Set(bind).size !== bind.length || !node.raw?.trim()) return false;
  const matches = (fields: unknown, names: string[]) => isRecord(fields) && names.length > 0 &&
    Object.keys(fields).length === names.length && names.every(name => Object.hasOwn(fields, name));
  if (!matches(params.inputBounds, bind.filter(name => !keys.includes(name)))) return false;
  if (params.mode === 'inputs-only') return true;
  return params.mode === 'sim-snapshot' && matches(params.stateFields, keys) &&
    Array.isArray(params.invariants) && params.invariants.length > 0;
}

/** Source validation checks forward references only. Other blocks may cover the remaining fields. */
export function checkMkxCaptures(
  docs: readonly MkxDocument[], slots?: readonly MkxSlot[], criteria?: readonly Criterion[], prompt = false,
  covered?: readonly SlotAddress[],
): BindingResult {
  const fields = new Map<string, MkxSlot['fields'][number]>();
  const reachable = new Set<string>();
  const simulations = new Map<string, MkxElement>();
  const bound = new Set<string>();
  const ids = new Set<string>();
  for (const slot of slots ?? []) {
    if (!token.test(slot.slotId) || ids.has(slot.slotId) || !slot.fields.length) return { ok: false, error: 'Invalid slot' };
    ids.add(slot.slotId);
    for (const field of slot.fields) {
      const key = address(slot.slotId, field.path);
      if (!pointer.test(field.path) || fields.has(key)) return { ok: false, error: 'Invalid slot address' };
      fields.set(key, field);
      if (field.kind === 'attachment' || (field.kind === 'text' && field.hostTextFallback === true)) reachable.add(key);
    }
  }
  for (const item of covered ?? []) {
    const key = address(item.slotId, item.path);
    if (fields.has(key)) reachable.add(key);
  }
  function visit(nodes: readonly MkxNode[], parent?: string): string | undefined {
    for (const node of nodes) {
      if (node.kind !== 'element') continue;
      const error = captureError(node, parent);
      if (error) return error;
      const { bindSlot, bindPath = '' } = node.attrs;
      if (bindSlot !== undefined) {
        if (typeof bindSlot !== 'string' || typeof bindPath !== 'string' || !token.test(bindSlot) || !pointer.test(bindPath)) {
          return 'Invalid binding address';
        }
        bound.add(bindSlot);
        if (prompt && bound.size > 4) return 'Too many prompt slots';
        const key = address(bindSlot, bindPath);
        if (simulations.has(key) || (node.tag === 'Sim' && reachable.has(key))) return 'Ambiguous Sim binding';
        if (node.tag === 'Sim') simulations.set(key, node);
        if (slots) {
          const field = fields.get(key);
          if (!field) return 'Undeclared binding';
          if (!outputKinds(node).some(kind => kind === field.kind)) return 'Incompatible binding kind';
        }
        reachable.add(key);
      }
      const childError = visit(node.children, node.tag);
      if (childError) return childError;
    }
    return;
  }
  for (const doc of docs) {
    if (doc.errors.length || (criteria && !doc.complete)) return { ok: false, error: 'Invalid capture document' };
    const error = visit(doc.children);
    if (error) return { ok: false, error };
  }
  if (criteria) {
    for (const { inputs, evaluator, parameters } of criteria) {
      const rules = isRecord(parameters) ? parameters.diagnosticRules : undefined;
      if (rules !== undefined && (!Array.isArray(rules) || rules.length > 8)) return { ok: false, error: 'Invalid diagnostic rules' };
      if (isRecord(evaluator) && evaluator.id === 'state-predicate') {
        const first = inputs[0];
        const sim = first && simulations.get(address(first.slotId, first.path));
        const structured = isRecord(parameters) && (parameters.inputBounds !== undefined || parameters.mode === 'sim-snapshot');
        if (sim ? inputs.length !== 1 || !simulationMatches(sim, parameters) : structured) {
          return { ok: false, error: 'Invalid Sim binding' };
        }
      }
      if (!inputs.length || inputs.some(({ slotId, path }) => !reachable.has(address(slotId, path)))) {
        return { ok: false, error: 'Unreachable criterion input' };
      }
    }
    for (const key of fields.keys()) {
      if (!reachable.has(key)) return { ok: false, error: 'Unbound slot field' };
    }
  }
  return { ok: true };
}

/** Pass all validated public documents for one question or learner prompt. */
export function validateMkxAssessmentBindings(
  doc: MkxDocument | readonly MkxDocument[], slots: readonly MkxSlot[], criteria: readonly Criterion[] = [],
  covered?: readonly SlotAddress[],
): BindingResult {
  return checkMkxCaptures('children' in doc ? [doc] : doc, slots, criteria, false, covered);
}
