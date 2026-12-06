// Zero-dependency builder for public blank answer-control artifacts.
import type { Json, JsonObject } from './primitives.ts';

function isJsonObject(value: Json | undefined): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Rebuild the same blank Artifact for preview and for previously frozen controls. */
export function answerControlView(projection: unknown) {
  if (!projection || typeof projection !== 'object' || !('controls' in projection) || !Array.isArray(projection.controls)) {
    return;
  }
  const nodes: JsonObject[] = [];
  const inputs: string[] = [];
  const reserved = new Set<string>();
  let serial = 0;

  function freshId(): string {
    let id: string;
    do {
      serial += 1;
      id = `public-${serial}`;
    } while (reserved.has(id));
    return id;
  }

  for (const control of projection.controls) {
    if (!isJsonObject(control)) {
      return;
    }
    if (control.kind === 'listen') {
      nodes.push({ kind: 'listen', label: '试听', lanes: control.lanes ?? [], bpm: control.bpm ?? 0 });
      continue;
    }
    if (typeof control.id !== 'string' || typeof control.label !== 'string') {
      return;
    }
    inputs.push(control.id);
    reserved.add(control.id);
    const { id, label } = control;
    if (control.kind === 'note') {
      nodes.push({ kind: 'note', id, label });
    } else if (
      control.kind === 'selection'
      && Array.isArray(control.items)
      && typeof control.tail === 'string'
      && typeof control.layout === 'string'
    ) {
      for (const item of control.items) {
        if (!isJsonObject(item) || typeof item.id !== 'string') {
          return;
        }
        reserved.add(item.id);
      }
      nodes.push({
        kind: 'selection',
        id,
        label,
        layout: control.layout,
        items: control.items,
        tail: control.tail,
        selected: [],
      });
    } else {
      return;
    }
  }

  if (!inputs.length) {
    return;
  }
  nodes.push({ kind: 'action', id: freshId(), label: '记录作答', intent: 'submit', inputs });
  const sections = [];
  for (let i = 0; i < nodes.length; i += 32) {
    sections.push({
      id: freshId(),
      title: '作答',
      layout: 'stack',
      nodes: nodes.slice(i, i + 32).map((node) => (node.kind === 'listen' ? { ...node, id: freshId() } : node)),
    });
  }
  return {
    version: 1,
    id: 'public-question',
    revision: 'v1',
    title: '交互题面',
    fallback: '请完成作答。',
    sections,
  };
}
