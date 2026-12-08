// Pure ES2024 presentation validator, budget preflight, and v1 binding checks.
import {
  artifactLimits,
  artifactSchema,
  isRecord,
  type Artifact,
  type ArtifactPedagogicalRole,
  type Drawing,
  type InteractiveArtifactV1,
  type Schema,
} from '@mangekyo/contracts/presentation';

export function checkShape(schema: Schema, value: unknown, path: string): string | undefined {
  const invalid = (reason: string) => path + ' ' + reason;
  if (schema.oneOf) {
    const kind = isRecord(value) ? value.kind : undefined;
    const branch = schema.oneOf.find(s => s.properties?.kind?.const === kind && kind !== undefined);
    if (branch) return checkShape(branch, value, path);
    if (!schema.oneOf.some(s => !checkShape(s, value, path))) return invalid('does not match a supported variant');
  } else if (schema.const !== undefined) {
    if (value !== schema.const) return invalid('expected ' + schema.const);
  } else if (schema.enum) {
    if (typeof value !== 'string' || !schema.enum.includes(value)) return invalid('expected ' + schema.enum.join('|'));
  } else if (schema.type === 'object' && schema.properties) {
    if (!isRecord(value)) return invalid('expected object');
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties, key)) return invalid('unexpected property ' + key);
    }
    for (const [key, field] of Object.entries(schema.properties)) {
      if (!Object.hasOwn(value, key)) {
        if (schema.required?.includes(key)) return invalid('missing ' + key);
        continue;
      }
      const error = checkShape(field, value[key], path + '.' + key);
      if (error) return error;
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems! || value.length > schema.maxItems!) {
      return invalid('invalid list length');
    }
    for (let i = 0; i < value.length; i++) {
      const error = checkShape(schema.items!, value[i], path + '[' + i + ']');
      if (error) return error;
    }
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < schema.minimum! || value > schema.maximum!) {
      return invalid('number outside permitted range');
    }
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') return invalid('expected boolean');
  } else if (schema.type === 'string') {
    if (
      typeof value !== 'string'
      || value.length < schema.minLength!
      || value.length > schema.maxLength!
      || (schema.pattern && !new RegExp(schema.pattern).test(value))
    ) {
      return invalid('invalid text');
    }
  }
  return undefined;
}

/** Preflight before schema expansion, cross-reference maps or DOM allocation. */
export function checkBudget(input: unknown): string | undefined {
  const used = { nodes: 0, objects: 0, points: 0, values: 0, textUnits: 0, assets: 0 };
  function charge(key: keyof typeof used, amount: number) {
    used[key] += amount;
    if (used[key] > artifactLimits[key]) return 'view exceeds ' + key + ' budget';
    return undefined;
  }
  function visit(v: unknown, key: string, depth: number): string | undefined {
    if (depth > 24) return 'view exceeds nesting budget';
    const limit = charge('values', 1);
    if (limit) return limit;
    if (typeof v === 'string') return charge('textUnits', v.length);
    if (Array.isArray(v)) {
      if (key === 'objects' || key === 'points' || key === 'nodes') {
        const error = charge(key, v.length);
        if (error) return error;
      }
      for (const child of v) {
        const error = visit(child, '', depth + 1);
        if (error) return error;
      }
    } else if (isRecord(v)) {
      if (v.kind === 'asset') {
        const error = charge('assets', 1);
        if (error) return error;
      }
      if (v.kind === 'curve' && Array.isArray(v.values)) {
        const error = charge('points', v.values.length);
        if (error) return error;
      }
      if (v.kind === 'compare') {
        const count =
          (isRecord(v.learnerCurve) && Array.isArray(v.learnerCurve.values) ? v.learnerCurve.values.length : 0)
          + (isRecord(v.verifiedCurve) && Array.isArray(v.verifiedCurve.values) ? v.verifiedCurve.values.length : 0);
        const error = count > 0 ? charge('points', count) : undefined;
        if (error) return error;
      }
      for (const field in v) {
        if (!Object.hasOwn(v, field)) continue;
        const error = charge('textUnits', field.length) || visit(v[field], field, depth + 1);
        if (error) return error;
      }
    }
    return undefined;
  }
  return visit(input, '', 0);
}

const samples = (target: Drawing) =>
  (target.kind !== 'rect' ? [] : [target.x, target.y, target.height].filter(v => typeof v !== 'number'));

/** Only a fully public, read-only line can participate in a turn drawing. */
export function drawingStroke(view: Artifact) {
  const scene = view.sections[0]?.nodes[0];
  const line = scene?.kind === 'scene' ? scene.objects[0] : undefined;
  if (
    !view.drawingId
    || view.interaction
    || view.sections.length !== 1
    || view.sections[0]!.nodes.length !== 1
    || scene?.kind !== 'scene'
    || scene.objects.length !== 1
    || line?.kind !== 'line'
    || line.stroke === 'none'
  ) {
    return;
  }
  return { scene, line };
}

function checkBindings(view: Artifact): string | undefined {
  const nodes = view.sections.flatMap(s => s.nodes);
  if (view.drawingId && !drawingStroke(view)) return 'drawingId requires one scene containing one visible line';
  const byId = new Map(nodes.map(n => [n.id, n]));
  const stepTargets = new Set(
    nodes.flatMap(n => (n.kind === 'scene' ? n.objects.filter(o => o.kind === 'stepTarget').map(o => o.id) : [])),
  );
  const seen = new Set<string>();
  const ids = [
    ...view.sections,
    ...nodes,
    ...nodes.flatMap(n => (n.kind === 'scene' ? n.objects.map(o => o.id) : n.kind === 'selection' ? n.items.map(i => i.id) : [])),
  ];
  for (const entry of ids) {
    const entryId = typeof entry === 'string' ? entry : entry.id;
    if (seen.has(entryId)) return 'duplicate ID ' + entryId;
    seen.add(entryId);
  }
  const domains = new Map<string, Set<string>>();
  const gated = new Map<string, string>();
  if (view.interaction) {
    const { inputs, operations } = view.interaction;
    for (const input of inputs) domains.set(input.id, new Set(input.values));
    if (domains.size !== inputs.length || inputs.some(input => domains.get(input.id)!.size !== input.values.length)) {
      return 'duplicate host input or state value';
    }
    for (const op of operations) {
      const kind = byId.get(op.target)?.kind;
      if ((kind !== 'range' && kind !== 'action' && kind !== 'compare') || gated.has(op.target) || !domains.get(op.input)?.has(op.equals)) {
        return 'invalid gated operation ' + op.target;
      }
      gated.set(op.target, op.input);
    }
  }
  const range = (source: string, length?: number) => {
    const n = byId.get(source);
    return n?.kind === 'range' && (length === undefined || n.values.length === length);
  };
  for (const n of nodes) {
    let valid = true;
    if (n.kind === 'stepControl') valid = stepTargets.has(n.target);
    if (n.kind === 'range') {
      valid = Number.isInteger(n.initial) && n.initial < n.values.length && n.values.every((v, i) => !i || v > n.values[i - 1]!);
    }
    if (n.kind === 'action') {
      valid = new Set(n.inputs).size === n.inputs.length &&
        n.inputs.every(inputId => {
          const target = byId.get(inputId);
          return target?.kind === 'range' || target?.kind === 'selection' || target?.kind === 'note';
        });
    }
    if (n.kind === 'curve') valid = range(n.source, n.values.length);
    if (n.kind === 'compare') {
      const gate = gated.get(n.id);
      valid = range(n.source, n.learnerCurve.values.length)
        && n.verifiedCurve.values.length === n.learnerCurve.values.length
        && n.learnerCurve.values.some((v, i) => v !== n.verifiedCurve.values[i])
        && gate !== undefined
        && (domains.get(gate)?.size ?? 0) >= 2;
    }
    if (n.kind === 'selection') {
      valid = new Set(n.selected).size === n.selected.length && n.selected.every(selId => n.items.some(i => i.id === selId));
    }
    if (n.kind === 'scene') {
      valid = n.objects.every(
        o =>
          (!('source' in o) || range(o.source))
          && samples(o).every(s => range(s.source, s.values.length))
          && (o.kind !== 'rect' || (typeof o.height === 'number' ? o.height >= 0 : o.height.values.every(v => v >= 0))),
      );
    }
    if (n.kind === 'listen') {
      const lanes = n.lanes.map(laneId => byId.get(laneId));
      const first = lanes[0];
      valid = new Set(n.lanes).size === lanes.length
        && first?.kind === 'selection'
        && lanes.every(l => l?.kind === 'selection' && l.layout === 'beats' && l.items.length === first.items.length);
    }
    if (!valid) return 'invalid initial value, geometry or binding at ' + n.id;
  }
  return undefined;
}

export function validateArtifact(input: unknown): { ok: true; view: Artifact } | { ok: false; error: string } {
  const error = checkBudget(input) ?? checkShape(artifactSchema, input, 'view');
  if (error) return { ok: false, error };
  const view = input as Artifact;
  const binding = checkBindings(view);
  return binding ? { ok: false, error: binding } : { ok: true, view };
}

function hasAnsweringInteraction(view: Artifact): boolean {
  const nodes = view.sections.flatMap(entry => entry.nodes);
  const byId = new Map(nodes.map(entry => [entry.id, entry]));
  const answerable = new Set(nodes.filter(entry => entry.kind === 'selection' || entry.kind === 'range').map(entry => entry.id));
  if (!answerable.size) return false;
  return nodes.some(
    entry => entry.kind === 'action' && entry.intent === 'submit' && entry.inputs.some(inputId => answerable.has(inputId) && byId.has(inputId)),
  );
}

/** 区分交互作品的课堂教学职责：`intuition_demo`（无 submit 演示）与 `graded_practice`（含 submit 练习）。 */
export function classifyArtifactPedagogicalRole(artifact: Artifact): ArtifactPedagogicalRole {
  const hasSubmit = artifact.sections.some(sectionEntry =>
    sectionEntry.nodes.some(entry => entry.kind === 'action' && entry.intent === 'submit'),
  );
  return hasSubmit ? 'graded_practice' : 'intuition_demo';
}

/** Validate one Generative UI interaction artifact against the exact v1 wire contract. */
export function validateInteractiveArtifactV1(input: unknown): { ok: true; view: InteractiveArtifactV1 } | { ok: false; error: string } {
  const checked = validateArtifact(input);
  if (!checked.ok) return checked;
  if (!hasAnsweringInteraction(checked.view)) {
    return { ok: false, error: 'view requires an answerable selection or range feeding a submit action' };
  }
  return checked;
}

/** Collect input node IDs actually submitted by a submit action in the artifact. */
export function submittedInputIds(view: Artifact): ReadonlySet<string> {
  const submitted = new Set<string>();
  for (const sectionEntry of view.sections) {
    for (const entry of sectionEntry.nodes) {
      if (entry.kind === 'action' && entry.intent === 'submit') {
        for (const inputId of entry.inputs) submitted.add(inputId);
      }
    }
  }
  return submitted;
}
