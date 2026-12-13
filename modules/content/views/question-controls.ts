import type { Json, JsonObject } from '@mangekyo/kernel';
import { normalizeArtifact, verifyArtifactSecurityAndBindings } from '@mangekyo/presentation-runtime';
import type { AnswerSlot } from './assessment.ts';
import { isPlainObject } from './parse.ts';

function publicV2AnswerControls(view: JsonObject, slots: readonly AnswerSlot[], allowPartial = false): JsonObject | undefined {
  const normalized = normalizeArtifact(view);
  if (!normalized.ok || normalized.view.version !== 2 || !verifyArtifactSecurityAndBindings(normalized.view).ok) return undefined;
  const expected = new Set(slots.map(slot => slot.slotId));
  const controls: JsonObject[] = [];
  for (const cap of normalized.view.capture?.slots ?? []) {
    if (!expected.has(cap.id)) return undefined;
    controls.push({ kind: 'capture', id: cap.id, label: cap.label, inputKind: cap.kind });
  }
  for (const node of normalized.view.sections.flatMap(s => s.nodes)) {
    if (!expected.has(node.id)) continue;
    if (node.kind === 'selection') {
      if (node.selected.length > 0) return undefined;
      const { kind, id, label, layout, tail } = node;
      controls.push({ kind, id, label, layout, items: node.items.map(i => ({ id: i.id, label: i.label })), tail });
    } else if (node.kind === 'note') controls.push({ kind: 'note', id: node.id, label: node.label });
  }
  const covered = new Set(controls.map(c => String(c.id)));
  const ok = allowPartial ? covered.size > 0 : [...expected].every(id => covered.has(id));
  return ok ? { version: 2, controls } : undefined;
}

function publicInput(node: Record<string, unknown>, expected: ReadonlyMap<string, AnswerSlot>): JsonObject | undefined {
  const { kind, id, label, layout, tail, selected, lanes, bpm } = node;
  if (typeof id !== 'string') return;
  if (kind === 'listen') {
    if (!Array.isArray(lanes) || !lanes.every(lane => typeof lane === 'string' && expected.has(lane)) ||
        typeof bpm !== 'number' || bpm < 40 || bpm > 200) return;
    return { kind, lanes, bpm };
  }
  const slot = expected.get(id);
  if (!slot || typeof label !== 'string') return;
  const accepts = (type: 'text' | 'structured') => slot.fields.some(f => f.path === '' && f.kind === type);
  if (kind === 'note' && accepts('text')) return { kind, id, label };
  if (kind !== 'selection' || !accepts('structured') || !Array.isArray(node.items) || !node.items.length ||
      !Array.isArray(selected) || selected.length || (layout !== 'beats' && layout !== 'passage') || typeof tail !== 'string') return;
  const items = new Map<string, JsonObject>();
  for (const item of node.items) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || typeof item.label !== 'string' || items.has(item.id)) return;
    items.set(item.id, { id: item.id, label: item.label });
  }
  return { kind, id, label, layout, items: [...items.values()], tail };
}

/** Project the choices a learner can enter, without copying view state, arbitrary text blocks or grading data. */
export function publicAnswerControls(
  view: JsonObject, prompt: string, slots: readonly AnswerSlot[], allowPartial = false,
): JsonObject | undefined {
  if (view.version === 2) return publicV2AnswerControls(view, slots, allowPartial);
  if (view.version !== 1 || view.fallback !== prompt || view.interaction !== undefined || !Array.isArray(view.sections)) return;
  const expected = new Map(slots.map(slot => [slot.slotId, slot]));
  const controls: JsonObject[] = [];
  const pending = new Set(expected.keys());
  const bound = new Set<string>();
  let submitted: Set<Json> | undefined;
  let submittedCount = 0;
  for (const section of view.sections) {
    if (!isPlainObject(section) || !Array.isArray(section.nodes)) return undefined;
    for (const node of section.nodes) {
      if (!isPlainObject(node)) return;
      if (node.kind === 'action') {
        if (typeof node.id !== 'string' || node.intent !== 'submit' || submitted || !Array.isArray(node.inputs) ||
            (!allowPartial && node.inputs.length !== expected.size)) return;
        submitted = new Set(node.inputs);
        submittedCount = node.inputs.length;
        continue;
      }
      const control = publicInput(node, expected);
      if (!control || (typeof control.id === 'string' && !pending.delete(control.id))) return;
      if (typeof control.id === 'string') bound.add(control.id);
      controls.push(control);
    }
  }
  const required = allowPartial ? bound : expected;
  const complete = allowPartial ? bound.size > 0 : !pending.size;
  return complete && submitted && submitted.size === submittedCount && submitted.size === required.size &&
    [...required.keys()].every(id => submitted.has(id)) ? { controls } : undefined;
}
