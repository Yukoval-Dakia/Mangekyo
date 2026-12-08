// Single source of truth for the closed presentation schema, budgets, catalog,
// bindings, and interactive artifact validation. Pure ES2024 TS (zero Node/DB imports)
// so browser bundles (`surfaces/web`), runtime hosts, and executors share one contract.
import type { CalcArtifactBindingWire } from './wire.ts';

export interface Schema<T = unknown> {
  readonly _type?: T;
  type?: 'object' | 'array' | 'string' | 'number' | 'boolean';
  const?: string | number | boolean;
  enum?: readonly string[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
  oneOf?: readonly Schema[];
}

export type Wire<S extends Schema> = S extends Schema<infer T> ? T : never;

export const word = (maxLength: number): Schema<string> => ({ type: 'string', minLength: 1, maxLength });
export const id: Schema<string> = { ...word(64), pattern: '^[a-z][a-z0-9_-]*$' };
export const num = (minimum: number, maximum: number): Schema<number> => ({ type: 'number', minimum, maximum });
export const bool: Schema<boolean> = { type: 'boolean' };
export const literal = <const T extends number | string | boolean>(value: T): Schema<T> => ({ const: value });
export const choice = <const T extends readonly string[]>(...values: T): Schema<T[number]> => ({ enum: values });
export const list = <T>(items: Schema<T>, maxItems: number, minItems = 1): Schema<T[]> => ({
  type: 'array',
  items,
  minItems,
  maxItems,
});
export const obj = <T extends Record<string, Schema>>(properties: T): Schema<{ [K in keyof T]: Wire<T[K]> }> => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
export const union = <T extends Schema[]>(...oneOf: T): Schema<Wire<T[number]>> => ({ oneOf });

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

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

export const MICRO_CANVAS_MAX_BYTES = 65_536;
export const MICRO_CANVAS_SCRIPT_MAX_BYTES = 32_768;
export const MICRO_CANVAS_STYLE_MAX_BYTES = 16_384;
export const MICRO_CANVAS_MAX_NODES = 4;
export const MICRO_CANVAS_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export const artifactLimits = {
  nodes: 128,
  objects: 512,
  points: 4096,
  values: 24576,
  textUnits: 131072,
  assets: 4,
  bytesPerAsset: 16 * 1024 * 1024,
  microCanvasMarkupBytes: MICRO_CANVAS_MAX_BYTES,
  microCanvasScriptBytes: MICRO_CANVAS_SCRIPT_MAX_BYTES,
  microCanvasStyleBytes: MICRO_CANVAS_STYLE_MAX_BYTES,
  microCanvasNodes: MICRO_CANVAS_MAX_NODES,
} as const;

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

const label = word(160);
const prose = word(2048);
const coord = num(-1024, 1024);
const sampled = obj({ source: id, values: list(coord, 128) });
const position = union(coord, sampled);
const point = obj({ x: coord, y: coord });
const paint = choice('ink', 'muted', 'liquid', 'paper', 'none');
const langTag = { ...word(16), pattern: '^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$' };
const curveValues = list(num(-1e6, 1e6), 128, 2);
const curveSeries = obj({ label, values: curveValues });

/** 文字锚定的跟读句：不携带服务端字节资产，音频由挂载后的本机示范音或本机合成音提供。 */
const shadowNode: Schema<{ kind: 'shadow'; id: string; label: string; lang?: string }> = {
  type: 'object',
  properties: { kind: literal('shadow'), id, label, lang: langTag },
  required: ['kind', 'id', 'label'],
  additionalProperties: false,
};

const shape = union(
  obj({ kind: literal('polygon'), id, points: list(point, 96, 3), fill: paint, stroke: paint }),
  obj({ kind: literal('line'), id, points: list(point, 96, 2), stroke: paint }),
  obj({ kind: literal('rect'), id, x: position, y: position, width: num(1, 1024), height: position, fill: paint, stroke: paint }),
  obj({ kind: literal('label'), id, x: coord, y: coord, text: label }),
  obj({ kind: literal('reading'), id, x: coord, y: coord, source: id }),
  obj({ kind: literal('stepTarget'), id, x: coord, y: coord, label, source: id }),
);

const node = union(
  obj({ kind: literal('text'), id, text: prose }),
  obj({ kind: literal('steps'), id, items: list(label, 8) }),
  obj({ kind: literal('scene'), id, label, description: prose, width: num(64, 1024), height: num(64, 1024), objects: list(shape, 96) }),
  obj({ kind: literal('range'), id, label, unit: label, values: list(num(-1e6, 1e6), 128, 2), initial: num(0, 127) }),
  obj({ kind: literal('curve'), id, label, source: id, unit: label, values: curveValues }),
  /** 最小反例双屏实验块：共享 range 滑块，对比学习者序列与核验序列，须由宿主预测门控先锁后解。 */
  obj({
    kind: literal('compare'),
    id,
    label,
    source: id,
    unit: label,
    learnerCurve: curveSeries,
    verifiedCurve: curveSeries,
    lockPrediction: literal(true),
  }),
  obj({
    kind: literal('selection'),
    id,
    label,
    layout: choice('passage', 'beats'),
    items: list(obj({ id, label }), 128),
    tail: { ...word(32), minLength: 0 },
    selected: list(id, 128, 0),
  }),
  obj({ kind: literal('stepControl'), id, label, target: id }),
  obj({ kind: literal('note'), id, label }),
  obj({ kind: literal('listen'), id, label, lanes: list(id, 4), bpm: num(40, 200) }),
  obj({ kind: literal('asset'), id, label, assetId: id, media: choice('image', 'audio') }),
  shadowNode,
  obj({
    kind: literal('action'),
    id,
    label,
    inputs: list(id, 128, 0),
    intent: choice('explore', 'saveDraft', 'submit', 'requestHelp', 'requestReveal'),
  }),
);

const section = obj({ id, title: label, layout: choice('stack', 'columns'), nodes: list(node, 32) });
const interaction = obj({
  version: literal(1),
  logic: obj({ id, revision: id }),
  inputs: list(obj({ id, values: list(id, 16) }), 16),
  operations: list(obj({ target: id, input: id, equals: id, unavailable: label }), 64),
});
const base = obj({ version: literal(1), id, revision: id, title: label, fallback: prose, sections: list(section, 12) });

export type Artifact = Wire<typeof base> & { interaction?: Wire<typeof interaction>; drawingId?: string };
export const artifactSchema: Schema<Artifact> = { ...base, properties: { ...base.properties, interaction, drawingId: id } };
export type ViewNode = Wire<typeof node>;
export type CompareNode = Extract<ViewNode, { kind: 'compare' }>;
export type Drawing = Wire<typeof shape>;
export type InteractiveArtifactV1 = Artifact;
export type InteractiveNodeV1 = ViewNode;
export type InteractiveDrawingV1 = Drawing;
export type InteractiveSectionV1 = Artifact['sections'][number];
export type InteractiveHostLogicV1 = NonNullable<Artifact['interaction']>;

export const presentationCatalog = {
  version: 1,
  schema: artifactSchema,
  limits: artifactLimits,
  hostInteraction:
    'Optional interaction v1 refers to immutable host logic by id and revision. Each input declares allowed state values. Each operation enables a range, action or compare node when its host input equals the declared value. Range, drawing hotspot and its labeled native button share the same permission. Every compare node must declare lockPrediction=true and be gated by a multi-state host input so verifiedCurve unlocks only after prediction. Missing or mismatched state disables guarded operations. Ship only phase-approved content.',
  composition:
    'Sections preserve reading order. Every section, node, drawing object and option has a unique stable ID within the revision. New definitions use a new revision.',
  bindings:
    'range.initial is an index. Range values strictly increase. source binds by range node ID. Sample arrays match its length. compare binds learnerCurve and verifiedCurve to the same range with at least one diverging sample. stepTarget advances one sample. listen.lanes names distinct equal-length beats selections; bpm denotes quarter notes, two cells per beat. To draw progressively, call mount_artifact once per stroke. Reuse view.drawingId, revision, title and canvas size within the turn. Each such view contains just one scene with one visible line. Describe this stroke in scene.description.',
  equivalents:
    'stepControl.target names a stepTarget drawing object. Its native button and the figure operate the same range and report the same object ID. A figure supplies its own equivalent when none is placed explicitly.',
  actions:
    'Edits are local. An action node emits only its inputs (range, selection or note IDs) and their edits. Trace keeps the most recent 128 settled edits in this revision; omitted counts all earlier edits across inputs. Release or blur settles a slider gesture. The host decides whether it can accept the request.',
  assets:
    'assetId names a host-resolved raster image or audio blob. Wire definitions cannot supply URLs or markup. A shadow node is a text-anchored read-aloud sentence: label is the sentence and optional lang is its BCP-47 language; it never carries assetId or audio bytes.',
} as const;

export type Answer =
  | { kind: 'quantity'; value: number; unit: string }
  | { kind: 'selection'; ids: string[] }
  | { kind: 'text'; text: string };
export type Interaction =
  | { kind: 'adjust'; nodeId: string; value: number; unit: string; objectId?: string }
  | { kind: 'toggle'; nodeId: string; objectId: string; selected: boolean };

export interface ArtifactAction {
  version: 1;
  artifactId: string;
  revision: string;
  nodeId: string;
  intent: Extract<ViewNode, { kind: 'action' }>['intent'];
  // Oldest entries are dropped first. The host can detect incomplete history.
  trace: { omitted: number; steps: Interaction[] };
  answers: Record<string, Answer>;
}

const samples = (target: Drawing) => (target.kind !== 'rect' ? [] : [target.x, target.y, target.height].filter(v => typeof v !== 'number'));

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
          &&
          samples(o).every(s => range(s.source, s.values.length))
          && (o.kind !== 'rect' || (typeof o.height === 'number' ? o.height >= 0 : o.height.values.every(v => v >= 0))),
      );
    }
    if (n.kind === 'listen') {
      const lanes = n.lanes.map(laneId => byId.get(laneId));
      const first = lanes[0];
      valid = new Set(n.lanes).size === lanes.length
        && first?.kind === 'selection'
        &&
        lanes.every(l => l?.kind === 'selection' && l.layout === 'beats' && l.items.length === first.items.length);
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

export type ArtifactPedagogicalRole = 'intuition_demo' | 'graded_practice';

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

// --- GenUI 2.0 (C2) Contract Extensions ---
export type SemanticTone = 'primary' | 'accent' | 'warn' | 'positive' | 'negative' | 'muted';
export type ArtifactVisualMode = 'auto' | 'rich' | 'simple';
export type ArtifactPreset = {
  readonly id: string;
  readonly label: string;
  readonly values: Readonly<Record<string, number | string | boolean>>;
  readonly tone?: SemanticTone;
};
export type PredictGateSpec = {
  readonly prompt: string;
  readonly skippable: true;
  readonly lockedLayerIds?: readonly string[];
};
export type PlotNodeV2 = {
  readonly kind: 'plot';
  readonly id: string;
  readonly label: string;
  readonly presets?: readonly ArtifactPreset[];
  readonly predictGate?: PredictGateSpec;
  readonly axes: {
    readonly xLabel?: string;
    readonly yLabel?: string;
    readonly xDomain?: readonly [number, number];
    readonly yDomain?: readonly [number, number];
  };
  readonly series: readonly {
    readonly id: string;
    readonly label: string;
    readonly expr?: string;
    readonly data?: readonly (readonly [number, number])[];
    readonly fieldRef?: string;
    readonly tone?: SemanticTone;
  }[];
  readonly sliders?: readonly {
    readonly id: string;
    readonly label: string;
    readonly min: number;
    readonly max: number;
    readonly step?: number;
    readonly initial: number;
    readonly unit?: string;
    readonly detents?: readonly number[];
  }[];
  readonly regions?: readonly {
    readonly id: string;
    readonly label?: string;
    readonly xRange?: readonly [number, number];
    readonly yRange?: readonly [number, number];
    readonly tone?: SemanticTone;
  }[];
  readonly annotations?: readonly {
    readonly id: string;
    readonly x: number;
    readonly y: number;
    readonly text: string;
    readonly tone?: SemanticTone;
  }[];
  readonly layers?: readonly {
    readonly id: string;
    readonly label: string;
    readonly role: 'verified' | 'learner' | 'ghost' | 'boundary';
    readonly gatedBy?: string;
  }[];
  readonly predictSketch?: {
    readonly enabled: boolean;
    readonly prompt?: string;
    readonly targetLayerId?: string;
  };
};
export type GraphNodeV2 = {
  readonly kind: 'graph';
  readonly id: string;
  readonly label: string;
  readonly layout: 'dag' | 'force' | 'tree';
  readonly invariants?: readonly string[];
  readonly nodes: readonly {
    readonly id: string;
    readonly label: string;
    readonly group?: string;
    readonly tone?: SemanticTone;
    readonly textSpanIds?: readonly string[];
    readonly expandable?: boolean;
    readonly stateChannel?: string;
  }[];
  readonly edges: readonly {
    readonly from: string;
    readonly to: string;
    readonly label?: string;
    readonly directed?: boolean;
    readonly polarity?: 'positive' | 'negative' | 'neutral';
    readonly prunable?: boolean;
  }[];
};
export type AnnotatedTextNodeV2 = {
  readonly kind: 'annotatedText';
  readonly id: string;
  readonly label: string;
  readonly format: 'prose' | 'math' | 'code' | 'passage';
  readonly paragraphs: readonly string[];
  readonly breakMode?: 'inline' | 'block';
  readonly segments: readonly {
    readonly spanId: string;
    readonly start?: number;
    readonly end?: number;
    readonly text?: string;
    readonly highlightTone?: SemanticTone;
    readonly note?: string;
    readonly bindsObjectIds?: readonly string[];
    readonly scrubParam?: string;
    readonly variantField?: string;
    readonly selectable?: boolean;
  }[];
};
export type CompareTableNodeV2 = {
  readonly kind: 'compare';
  readonly id: string;
  readonly label: string;
  readonly dimensions: readonly { readonly id: string; readonly label: string }[];
  readonly items: readonly {
    readonly id: string;
    readonly label: string;
    readonly tone?: SemanticTone;
    readonly cells: Readonly<Record<string, string>>;
  }[];
};
export type TimelineNodeV2 = {
  readonly kind: 'timeline';
  readonly id: string;
  readonly label: string;
  readonly orientation?: 'vertical' | 'horizontal';
  readonly events: readonly {
    readonly id: string;
    readonly title: string;
    readonly detail?: string;
    readonly marker?: string;
    readonly tone?: SemanticTone;
  }[];
};
export type ChecklistNodeV2 = {
  readonly kind: 'checklist';
  readonly id: string;
  readonly label: string;
  readonly items: readonly {
    readonly id: string;
    readonly title: string;
    readonly detail?: string;
    readonly collapsible?: boolean;
    readonly checked?: boolean;
    readonly tone?: SemanticTone;
  }[];
};
export type PivotActionsNodeV2 = {
  readonly kind: 'pivot_actions';
  readonly id: string;
  readonly label?: string;
  readonly actions: readonly {
    readonly id: string;
    readonly label: string;
    readonly actionKind: 'switch_dimension' | 'follow_up_prompt' | 'toggle_layer';
    readonly payload: Readonly<Record<string, unknown>>;
    readonly tone?: SemanticTone;
  }[];
};
export type MicroCanvasNodeV2 = {
  readonly kind: 'micro_canvas';
  readonly id: string;
  readonly label: string;
  readonly html?: string;
  readonly svg?: string;
  readonly markup?: string;
  readonly style?: string;
  readonly script?: string;
  readonly height?: number;
  readonly calcHandles?: readonly string[];
  readonly initialState?: Readonly<Record<string, unknown>>;
  readonly fallback: string;
  readonly csp?: string;
};
export type InteractiveNodeV2 =
  | Exclude<ViewNode, { kind: 'compare' }>
  | PlotNodeV2
  | GraphNodeV2
  | AnnotatedTextNodeV2
  | CompareTableNodeV2
  | TimelineNodeV2
  | ChecklistNodeV2
  | PivotActionsNodeV2
  | MicroCanvasNodeV2;
export type ArtifactSectionLayout = 'stack' | 'tabs' | 'split';
export type InteractiveSectionV2 = {
  readonly id: string;
  readonly title: string;
  readonly summary?: string;
  readonly badge?: string;
  readonly layout: 'stack' | 'columns';
  readonly nodes: readonly InteractiveNodeV2[];
};
export type ArtifactCaptureSlot = {
  readonly id: string;
  readonly label: string;
  readonly kind: 'quantity' | 'selection' | 'text' | 'json';
  readonly required?: boolean;
};
export type ArtifactCaptureSpec = { readonly slots: readonly ArtifactCaptureSlot[] };
export type ArtifactBridgeState = {
  readonly artifactId: string;
  readonly revision: string;
  readonly stateJson: Readonly<Record<string, unknown>>;
  readonly updatedAt: string;
};
export type ArtifactBridgeSubmit = {
  readonly artifactId: string;
  readonly revision: string;
  readonly capturePayload: Readonly<Record<string, unknown>>;
};
export interface MangekyoBridge {
  readonly getState: () => Readonly<Record<string, unknown>>;
  readonly setState: (patch: Readonly<Record<string, unknown>>) => void;
  readonly submit: (capturePayload: Readonly<Record<string, unknown>>) => void;
}
/** Server-only grading contract; NEVER serialized into InteractiveArtifactV2 or client payloads. */
export type ServerAssessmentContract = {
  readonly _serverOnly: true;
  readonly artifactId: string;
  readonly revision: string;
  readonly rubric: string;
  readonly expectedBySlot: Readonly<Record<string, unknown>>;
};
export type InteractiveArtifactV2 = {
  readonly version: 2;
  readonly id: string;
  readonly revision: string;
  readonly title: string;
  readonly fallback: string;
  readonly sections: readonly InteractiveSectionV2[];
  readonly sectionLayout?: ArtifactSectionLayout;
  readonly visualMode?: ArtifactVisualMode;
  readonly streamingState?: 'streaming' | 'complete';
  readonly simpleSummary?: string;
  readonly specimenId?: string;
  readonly baseRevision?: string;
  readonly detents?: readonly number[];
  readonly presets?: readonly ArtifactPreset[];
  readonly predictGate?: PredictGateSpec;
  readonly calcBindings?: readonly CalcArtifactBindingWire[];
  readonly calcSnapshots?: Readonly<Record<string, unknown>>;
  readonly capture?: ArtifactCaptureSpec;
  readonly interaction?: InteractiveHostLogicV1;
};
export type InteractiveArtifact = InteractiveArtifactV1 | InteractiveArtifactV2;

const V2_TOP_KEYS = new Set([
  'version', 'id', 'revision', 'title', 'fallback', 'sectionLayout', 'visualMode', 'streamingState', 'simpleSummary',
  'specimenId', 'baseRevision', 'detents', 'presets', 'predictGate', 'calcBindings', 'calcSnapshots',
  'capture', 'interaction', 'sections',
]);
const V2_NODE_KINDS = new Set([
  'text', 'steps', 'scene', 'range', 'curve', 'compare', 'selection', 'stepControl', 'note', 'listen',
  'asset', 'shadow', 'action', 'plot', 'graph', 'annotatedText', 'timeline', 'checklist', 'pivot_actions', 'micro_canvas',
]);
const SAFE_SVG_XMLNS_RE =
  /\bhttp:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink|1998\/Math\/MathML)(?![A-Za-z0-9._~:/?#[\]@!$&()*+,;=-])/gi;
const FORBIDDEN_CANVAS_CI_RE = new RegExp(
  [
    'https?:\\/\\/',
    '["\'`]\\s*\\/\\/[a-z0-9.-]+',
    '\\b(?:src|href|action|formaction|poster|data|srcset)\\s*=\\s*["\']?\\s*\\/\\/[a-z0-9.-]+',
    '\\burl\\s*\\(\\s*["\']?\\s*\\/\\/[a-z0-9.-]+',
    '<script\\b[^>]*\\bsrc\\s*=',
    '\\bfetch\\s*\\(',
    '\\bXMLHttpRequest\\b',
    '\\bWebSocket\\b',
    '\\bEventSource\\b',
    '\\bnavigator\\s*\\.\\s*sendBeacon\\b',
    '\\bdocument\\s*\\.\\s*cookie\\b',
    '\\b(?:window|self|globalThis)\\s*\\.\\s*(?:top|parent)\\b',
    '\\blocalStorage\\b',
    '\\bsessionStorage\\b',
    '\\bindexedDB\\b',
    '\\beval\\s*\\(',
    '\\bimport\\s*\\(',
  ].join('|'),
  'i',
);
const FORBIDDEN_CANVAS_CS_RE = /\b(?:new\s+Function\b|Function\s*\()/;
const hasForbiddenCanvasCode = (text: string): boolean => {
  const scrubbed = text.replace(SAFE_SVG_XMLNS_RE, ' ');
  return FORBIDDEN_CANVAS_CI_RE.test(scrubbed) || FORBIDDEN_CANVAS_CS_RE.test(scrubbed);
};
const CALC_HANDLE_RE = /^@calc_[a-zA-Z0-9_-]{1,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const hasKey = (v: unknown, key: string, depth = 0): boolean =>
  depth <= 24
  && !!v
  && typeof v === 'object'
  && (Array.isArray(v)
    ? v.some(i => hasKey(i, key, depth + 1))
    : Object.hasOwn(v, key) || Object.values(v).some(i => hasKey(i, key, depth + 1)));

export function normalizeArtifact(
  raw: unknown,
): { ok: true; view: InteractiveArtifact; warnings: readonly string[] } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: 'artifact must be an object' };
  if (hasKey(raw, 'assessment_contract')) {
    return { ok: false, error: 'assessment_contract is server-only and forbidden in client artifacts' };
  }
  if (raw.version === 1) {
    const result = validateArtifact(raw);
    return result.ok ? { ok: true, view: result.view, warnings: [] } : result;
  }
  if (raw.version !== undefined && raw.version !== 2) {
    return { ok: false, error: 'unsupported artifact version' };
  }
  if (!nonEmpty(raw.id) || !nonEmpty(raw.title) || !Array.isArray(raw.sections) || !raw.sections.length) {
    return { ok: false, error: 'v2 artifact requires id, title, and non-empty sections' };
  }
  const warnings: string[] = [];
  const clean: Record<string, unknown> = { version: 2 };
  for (const [k, v] of Object.entries(raw)) {
    if (V2_TOP_KEYS.has(k)) {
      clean[k] = v;
    } else {
      warnings.push(`stripped unknown top-level key: ${k}`);
    }
  }
  if (!nonEmpty(clean.revision)) {
    clean.revision = 'r1';
    warnings.push('auto-filled default revision: r1');
  }
  if (!nonEmpty(clean.fallback)) {
    clean.fallback = nonEmpty(clean.simpleSummary) ? clean.simpleSummary : raw.title;
    warnings.push('auto-filled fallback from summary/title');
  }
  const sections: InteractiveSectionV2[] = [];
  for (const rawSec of raw.sections) {
    if (!isRecord(rawSec) || !nonEmpty(rawSec.id) || !Array.isArray(rawSec.nodes)) {
      return { ok: false, error: 'invalid v2 section' };
    }
    const nodes: InteractiveNodeV2[] = [];
    for (const rawNode of rawSec.nodes) {
      if (!isRecord(rawNode) || !nonEmpty(rawNode.id) || !nonEmpty(rawNode.kind)) {
        return { ok: false, error: 'invalid v2 node' };
      }
      const next: Record<string, unknown> = { ...rawNode };
      if (next.kind === 'topology' || next.kind === 'linkedText') {
        const mapped = next.kind === 'topology' ? 'graph' : 'annotatedText';
        warnings.push(`normalized node ${rawNode.id}: ${next.kind} -> ${mapped}`);
        next.kind = mapped;
      }
      if (!V2_NODE_KINDS.has(String(next.kind))) {
        return { ok: false, error: `unsupported v2 node kind: ${String(next.kind)}` };
      }
      if (next.kind === 'micro_canvas' && !nonEmpty(next.fallback)) {
        next.fallback = String(clean.fallback);
        warnings.push(`auto-filled micro_canvas fallback on ${rawNode.id}`);
      }
      nodes.push(next as unknown as InteractiveNodeV2);
    }
    sections.push({
      id: rawSec.id,
      title: nonEmpty(rawSec.title) ? rawSec.title : rawSec.id,
      ...(nonEmpty(rawSec.summary) ? { summary: rawSec.summary.trim().slice(0, 240) } : {}),
      ...(nonEmpty(rawSec.badge) ? { badge: rawSec.badge.trim().slice(0, 32) } : {}),
      layout: rawSec.layout === 'columns' ? 'columns' : 'stack',
      nodes,
    });
  }
  if (clean.sectionLayout !== undefined && clean.sectionLayout !== 'stack' && clean.sectionLayout !== 'tabs' && clean.sectionLayout !== 'split') {
    delete clean.sectionLayout;
    warnings.push('normalized invalid sectionLayout to stack');
  }
  clean.sections = sections;
  return { ok: true, view: clean as unknown as InteractiveArtifactV2, warnings };
}

export function verifyArtifactSecurityAndBindings(view: InteractiveArtifact): { ok: true } | { ok: false; error: string } {
  if (hasKey(view, 'assessment_contract')) {
    return { ok: false, error: 'assessment_contract must never appear in client artifact' };
  }
  if (view.version === 1) {
    const result = validateArtifact(view);
    return result.ok ? { ok: true } : result;
  }
  const budgetErr = checkBudget(view);
  if (budgetErr) return { ok: false, error: budgetErr };
  if (view.predictGate && view.predictGate.skippable !== true) {
    return { ok: false, error: 'predictGate must declare skippable: true' };
  }
  const boundHandles = new Set<string>();
  for (const b of view.calcBindings ?? []) {
    if (!CALC_HANDLE_RE.test(b.handle) || !SHA256_RE.test(b.outputSha256)) {
      return { ok: false, error: `invalid calcBinding ${b.handle}` };
    }
    boundHandles.add(b.handle);
  }
  const seen = new Set<string>();
  const claim = (entryId: string): string | undefined => {
    if (seen.has(entryId)) return `duplicate ID ${entryId}`;
    seen.add(entryId);
    return undefined;
  };
  let microCanvasCount = 0;
  for (const sec of view.sections) {
    const secErr = claim(sec.id);
    if (secErr) return { ok: false, error: secErr };
    for (const n of sec.nodes) {
      const nodeErr = claim(n.id);
      if (nodeErr) return { ok: false, error: nodeErr };
      if (n.kind === 'graph') {
        for (const gn of n.nodes) {
          if (claim(gn.id)) return { ok: false, error: `duplicate ID ${gn.id}` };
          if ('x' in gn || 'y' in gn) return { ok: false, error: `graph node ${gn.id} must not hardcode x/y coordinates` };
        }
      }
      if (n.kind === 'plot' && n.predictGate && n.predictGate.skippable !== true) {
        return { ok: false, error: `plot ${n.id} predictGate must declare skippable: true` };
      }
      if (n.kind === 'micro_canvas') {
        microCanvasCount += 1;
        if (microCanvasCount > MICRO_CANVAS_MAX_NODES) {
          return { ok: false, error: 'view exceeds microCanvasNodes budget' };
        }
        const markup = [n.markup ?? '', n.html ?? '', n.svg ?? ''].join('');
        if (utf8Bytes(markup) > MICRO_CANVAS_MAX_BYTES) {
          return { ok: false, error: `micro_canvas ${n.id} exceeds markup byte budget` };
        }
        if (n.script && utf8Bytes(n.script) > MICRO_CANVAS_SCRIPT_MAX_BYTES) {
          return { ok: false, error: `micro_canvas ${n.id} exceeds script byte budget` };
        }
        if (n.style && utf8Bytes(n.style) > MICRO_CANVAS_STYLE_MAX_BYTES) {
          return { ok: false, error: `micro_canvas ${n.id} exceeds style byte budget` };
        }
        if (
          hasForbiddenCanvasCode(markup) || (n.script && hasForbiddenCanvasCode(n.script)) || (n.style && hasForbiddenCanvasCode(n.style))
        ) {
          return { ok: false, error: `micro_canvas ${n.id} violates CSP or sandbox security rules` };
        }
        for (const h of n.calcHandles ?? []) {
          if (!CALC_HANDLE_RE.test(h)) return { ok: false, error: `invalid @calc handle ${h}` };
          if (view.calcBindings && !boundHandles.has(h)) return { ok: false, error: `unbound @calc handle ${h}` };
        }
      }
    }
  }
  return { ok: true };
}

const REACTIVE_PLACEHOLDER_RE = /\{\{([A-Za-z_][A-Za-z0-9_.-]{0,63})(?::\.([0-4])f)?\}\}/g;
const VALID_JSON_ATOM_RE = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

function formatReactiveValue(value: unknown, precision?: string): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '—';
    if (precision !== undefined) {
      const fixed = value.toFixed(Number(precision));
      return /^-0(?:\.0+)?$/.test(fixed) ? fixed.slice(1) : fixed;
    }
    const trimmed = value
      .toFixed(2)
      .replace(/\.00$/, '')
      .replace(/(\.\d)0$/, '$1');
    return trimmed === '-0' ? '0' : trimmed;
  }
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '—';
  try {
    return JSON.stringify(value);
  } catch {
    return '—';
  }
}

export function interpolateReactiveText(text: string, state: Readonly<Record<string, unknown>>): string {
  if (!text || !text.includes('{{') || !isRecord(state)) return text;
  return text.replace(REACTIVE_PLACEHOLDER_RE, (match, key: string, precision?: string) =>
    Object.hasOwn(state, key) ? formatReactiveValue(state[key], precision) : match,
  );
}

function closeIncompleteJsonString(input: string): string {
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    }
  }
  if (!inStr) return input;
  let repaired = escaped ? input.slice(0, -1) : input;
  const unicodeTail = /(\\+)u[0-9a-fA-F]{0,3}$/.exec(repaired);
  if (unicodeTail && unicodeTail[1]!.length % 2 === 1) {
    repaired = repaired.slice(0, repaired.length - (unicodeTail[0].length - unicodeTail[1]!.length + 1));
  }
  return `${repaired}"`;
}

function parsePartialJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || trimmed.length > 131_072) return undefined;
  try {
    const direct: unknown = JSON.parse(trimmed);
    return isRecord(direct) ? direct : undefined;
  } catch {
    // Recover partial JSON prefix below.
  }
  const closed = closeIncompleteJsonString(trimmed);
  const tokens: Array<{ readonly kind: 'punct' | 'str' | 'atom'; readonly text: string }> = [];
  const stack: Array<'{' | '['> = [];
  let i = 0;
  while (i < closed.length) {
    const ch = closed[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '{' || ch === '[') {
      if (stack.length >= 64) return undefined;
      stack.push(ch);
      tokens.push({ kind: 'punct', text: ch });
      i += 1;
    } else if (ch === '}' || ch === ']') {
      const open = stack.pop();
      if ((ch === '}' && open !== '{') || (ch === ']' && open !== '[')) return undefined;
      tokens.push({ kind: 'punct', text: ch });
      i += 1;
    } else if (ch === ':' || ch === ',') {
      tokens.push({ kind: 'punct', text: ch });
      i += 1;
    } else if (ch === '"') {
      let j = i + 1;
      let esc = false;
      while (j < closed.length) {
        const c = closed[j]!;
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') break;
        j += 1;
      }
      if (j >= closed.length) return undefined;
      tokens.push({ kind: 'str', text: closed.slice(i, j + 1) });
      i = j + 1;
    } else {
      let j = i;
      while (j < closed.length && !/[\s{}\[\]:,"]/.test(closed[j]!)) j += 1;
      tokens.push({ kind: 'atom', text: closed.slice(i, j) });
      i = j;
    }
  }
  while (tokens.length > 0) {
    const last = tokens[tokens.length - 1]!;
    if (last.kind === 'atom' && !VALID_JSON_ATOM_RE.test(last.text)) {
      tokens.pop();
      continue;
    }
    if (last.kind === 'punct' && last.text === ',') {
      tokens.pop();
      continue;
    }
    if (last.kind === 'punct' && last.text === ':') {
      tokens.pop();
      if (tokens[tokens.length - 1]?.kind === 'str') tokens.pop();
      continue;
    }
    const prev = tokens[tokens.length - 2];
    if (stack[stack.length - 1] === '{' && last.kind === 'str' && prev?.kind === 'punct' && (prev.text === '{' || prev.text === ',')) {
      tokens.pop();
      continue;
    }
    break;
  }
  if (!tokens.length) return undefined;
  let suffix = '';
  for (let k = stack.length - 1; k >= 0; k--) suffix += stack[k] === '{' ? '}' : ']';
  try {
    const parsed: unknown = JSON.parse(tokens.map(t => t.text).join('') + suffix);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function trimIncompleteHtmlTail(raw: string): string {
  const lastOpen = raw.lastIndexOf('<');
  if (lastOpen < 0) return raw;
  const lastClose = raw.lastIndexOf('>');
  if (lastOpen <= lastClose) return raw;
  return /^<[a-zA-Z/!?]/.test(raw.slice(lastOpen)) ? raw.slice(0, lastOpen) : raw;
}

function sanitizePreviewNode(raw: unknown, fallbackText: string): InteractiveNodeV2 | undefined {
  if (!isRecord(raw) || !nonEmpty(raw.id) || !nonEmpty(raw.kind)) return undefined;
  const kind = raw.kind === 'topology' ? 'graph' : raw.kind === 'linkedText' ? 'annotatedText' : raw.kind;
  if (!V2_NODE_KINDS.has(kind)) return undefined;
  const next: Record<string, unknown> = { ...raw, kind };
  const nodeLabel = nonEmpty(next.label) ? next.label : String(next.id);
  if (kind === 'text') return typeof next.text === 'string' ? (next as unknown as InteractiveNodeV2) : undefined;
  if (kind === 'steps') {
    const items = Array.isArray(next.items) ? next.items.filter((x): x is string => typeof x === 'string') : [];
    return items.length ? ({ ...next, items } as unknown as InteractiveNodeV2) : undefined;
  }
  if (kind === 'plot') {
    if (!isRecord(next.axes) || !Array.isArray(next.series)) return undefined;
    const series = next.series.filter(
      s => isRecord(s) && nonEmpty(s.id) && nonEmpty(s.label) && (nonEmpty(s.expr) || Array.isArray(s.data) || nonEmpty(s.fieldRef)),
    );
    if (!series.length) return undefined;
    const sliders = Array.isArray(next.sliders)
      ? next.sliders.filter(
          s => isRecord(s) && nonEmpty(s.id) && typeof s.min === 'number' && typeof s.max === 'number' && typeof s.initial === 'number',
        )
      : undefined;
    return { ...next, label: nodeLabel, series, ...(sliders ? { sliders } : {}) } as unknown as InteractiveNodeV2;
  }
  if (kind === 'graph') {
    if (!Array.isArray(next.nodes)) return undefined;
    const nodes = next.nodes.filter(n => isRecord(n) && nonEmpty(n.id) && nonEmpty(n.label) && !('x' in n) && !('y' in n));
    if (!nodes.length) return undefined;
    const edges = Array.isArray(next.edges) ? next.edges.filter(e => isRecord(e) && nonEmpty(e.from) && nonEmpty(e.to)) : [];
    const layout = next.layout === 'force' || next.layout === 'tree' ? next.layout : 'dag';
    return { ...next, label: nodeLabel, layout, nodes, edges } as unknown as InteractiveNodeV2;
  }
  if (kind === 'compare') {
    if (!Array.isArray(next.dimensions) || !Array.isArray(next.items)) return undefined;
    const dimensions = next.dimensions.filter(d => isRecord(d) && nonEmpty(d.id) && nonEmpty(d.label));
    const items = next.items.filter(it => isRecord(it) && nonEmpty(it.id) && nonEmpty(it.label) && isRecord(it.cells));
    return dimensions.length && items.length
      ? ({ ...next, label: nodeLabel, dimensions, items } as unknown as InteractiveNodeV2)
      : undefined;
  }
  if (kind === 'timeline') {
    const events = Array.isArray(next.events) ? next.events.filter(e => isRecord(e) && nonEmpty(e.id) && nonEmpty(e.title)) : [];
    return events.length ? ({ ...next, label: nodeLabel, events } as unknown as InteractiveNodeV2) : undefined;
  }
  if (kind === 'checklist') {
    const items = Array.isArray(next.items) ? next.items.filter(it => isRecord(it) && nonEmpty(it.id) && nonEmpty(it.title)) : [];
    return items.length ? ({ ...next, label: nodeLabel, items } as unknown as InteractiveNodeV2) : undefined;
  }
  if (kind === 'annotatedText') {
    const paragraphs = Array.isArray(next.paragraphs) ? next.paragraphs.filter((p): p is string => typeof p === 'string') : [];
    const segments = Array.isArray(next.segments) ? next.segments.filter(s => isRecord(s) && nonEmpty(s.spanId)) : [];
    const format = next.format === 'math' || next.format === 'code' || next.format === 'passage' ? next.format : 'prose';
    return paragraphs.length ? ({ ...next, label: nodeLabel, format, paragraphs, segments } as unknown as InteractiveNodeV2) : undefined;
  }
  if (kind === 'pivot_actions') {
    const actions = Array.isArray(next.actions)
      ? next.actions.filter(a => isRecord(a) && nonEmpty(a.id) && nonEmpty(a.label) && nonEmpty(a.actionKind) && isRecord(a.payload))
      : [];
    return actions.length ? ({ ...next, actions } as unknown as InteractiveNodeV2) : undefined;
  }
  if (kind === 'micro_canvas') {
    const cleanField = (v: unknown) => (typeof v === 'string' ? trimIncompleteHtmlTail(v) : undefined);
    const markupStr = cleanField(next.markup);
    const htmlStr = cleanField(next.html);
    const svgStr = cleanField(next.svg);
    const combined = [markupStr, htmlStr, svgStr].filter((v): v is string => typeof v === 'string').join('');
    if (!combined.trim() || hasForbiddenCanvasCode(combined)) return undefined;
    if (
      (typeof next.script === 'string' && hasForbiddenCanvasCode(next.script)) ||
      (typeof next.style === 'string' && hasForbiddenCanvasCode(next.style))
    )
      return undefined;
    const { script: _omitStreamingScript, ...rest } = next;
    return {
      ...rest,
      ...(markupStr !== undefined ? { markup: markupStr } : {}),
      ...(htmlStr !== undefined ? { html: htmlStr } : {}),
      ...(svgStr !== undefined ? { svg: svgStr } : {}),
      label: nodeLabel,
      fallback: nonEmpty(next.fallback) ? next.fallback : fallbackText,
    } as unknown as InteractiveNodeV2;
  }
  return next as unknown as InteractiveNodeV2;
}

export function extractStreamingArtifactPreview(rawArgs: string): InteractiveArtifactV2 | undefined {
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) return undefined;
  try {
    const parsed = parsePartialJsonObject(rawArgs);
    if (!parsed || hasKey(parsed, 'assessment_contract')) return undefined;
    const rawView = isRecord(parsed.view)
      ? parsed.view
      : !Object.hasOwn(parsed, 'view') && (nonEmpty(parsed.title) || Array.isArray(parsed.sections))
        ? parsed
        : undefined;
    if (!rawView) return undefined;
    const rawTitle = nonEmpty(rawView.title) ? rawView.title : undefined;
    const simpleSummary = nonEmpty(rawView.simpleSummary) ? rawView.simpleSummary : undefined;
    const rawFallback = nonEmpty(rawView.fallback) ? rawView.fallback : undefined;
    const fallbackText = rawFallback || simpleSummary || rawTitle || '正在流式生成交互模块…';
    const seenIds = new Set<string>();
    const sections: InteractiveSectionV2[] = [];
    if (Array.isArray(rawView.sections)) {
      for (const rawSec of rawView.sections) {
        if (!isRecord(rawSec) || !nonEmpty(rawSec.id) || seenIds.has(rawSec.id) || !Array.isArray(rawSec.nodes)) continue;
        const nodes: InteractiveNodeV2[] = [];
        for (const rawNode of rawSec.nodes) {
          const clean = sanitizePreviewNode(rawNode, fallbackText);
          if (!clean || seenIds.has(clean.id)) continue;
          seenIds.add(clean.id);
          nodes.push(clean);
        }
        if (!nodes.length) continue;
        seenIds.add(rawSec.id);
        sections.push({
          id: rawSec.id,
          title: nonEmpty(rawSec.title) ? rawSec.title : rawSec.id,
          ...(nonEmpty(rawSec.summary) ? { summary: rawSec.summary } : {}),
          ...(nonEmpty(rawSec.badge) ? { badge: rawSec.badge } : {}),
          layout: rawSec.layout === 'columns' ? 'columns' : 'stack',
          nodes,
        });
      }
    }
    const title = rawTitle ?? sections[0]?.title;
    if (!title) return undefined;
    if (!sections.length) {
      sections.push({
        id: 'streaming-init',
        title: '正在构建图解',
        layout: 'stack',
        nodes: [{ kind: 'text', id: 'streaming-hint', text: simpleSummary || rawFallback || '正在流式生成交互模块…' }],
      });
    }
    const presets = Array.isArray(rawView.presets)
      ? rawView.presets.filter((p): p is ArtifactPreset => isRecord(p) && nonEmpty(p.id) && nonEmpty(p.label) && isRecord(p.values))
      : [];
    const predictGate =
      isRecord(rawView.predictGate) && nonEmpty(rawView.predictGate.prompt)
        ? ({
            prompt: rawView.predictGate.prompt,
            skippable: true as const,
            ...(Array.isArray(rawView.predictGate.lockedLayerIds)
              ? { lockedLayerIds: rawView.predictGate.lockedLayerIds.filter((x): x is string => typeof x === 'string') }
              : {}),
          } satisfies PredictGateSpec)
        : undefined;
    const detents = Array.isArray(rawView.detents)
      ? rawView.detents.filter((d): d is number => typeof d === 'number' && Number.isFinite(d))
      : [];
    const visualMode: ArtifactVisualMode | undefined =
      rawView.visualMode === 'auto' || rawView.visualMode === 'rich' || rawView.visualMode === 'simple' ? rawView.visualMode : undefined;
    const sectionLayout = rawView.sectionLayout === 'tabs' || rawView.sectionLayout === 'split' ? rawView.sectionLayout : undefined;
    return {
      version: 2,
      id: nonEmpty(rawView.id) ? rawView.id : 'streaming-preview',
      revision: nonEmpty(rawView.revision) ? rawView.revision : 'stream',
      title,
      fallback: rawFallback || simpleSummary || title,
      streamingState: 'streaming',
      ...(simpleSummary ? { simpleSummary } : {}),
      ...(visualMode ? { visualMode } : {}),
      ...(sectionLayout ? { sectionLayout } : {}),
      ...(detents.length ? { detents } : {}),
      ...(presets.length ? { presets } : {}),
      ...(predictGate ? { predictGate } : {}),
      sections,
    };
  } catch {
    return undefined;
  }
}

const ARTIFACT_ANCHOR_RE = /\[\[artifact(?::([^\]\s]+))?\]\]/gi;
const HEADING_LINE_RE = /^#{1,6}\s/;
const STANDALONE_MATH_BLOCK_RE = /^(?:\$\$[\s\S]*\$\$|\\\[[\s\S]*\\\]|\$[^$\n]+\$)$/;
const CODE_FENCE_LINE_RE = /^\s*(?:```|~~~)/;
const DISPLAY_MATH_FENCE_RE = /^\s*\$\$\s*$/;

export type InterleavedArtifactRef = {
  readonly key: string;
  readonly matchIds: readonly string[];
  readonly isPractice?: boolean | undefined;
};

export type InterleavedSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'artifact'; readonly key: string };

export const stripArtifactAnchors = (text: string): string =>
  text.replace(ARTIFACT_ANCHOR_RE, '').replace(/\n{3,}/g, '\n\n').trim();

function trimTrailingPartialAnchor(text: string): string {
  const open = text.lastIndexOf('[[');
  if (open < 0 || text.indexOf(']]', open) >= 0) return text;
  const tail = text.slice(open + 2).toLowerCase();
  return 'artifact'.startsWith(tail) || tail.startsWith('artifact:') ? text.slice(0, open) : text;
}

function splitMarkdownBlocks(text: string): string[] {
  const blocks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let inMath = false;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!inMath && CODE_FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      buf.push(line);
    } else if (!inFence && DISPLAY_MATH_FENCE_RE.test(line)) {
      inMath = !inMath;
      buf.push(line);
    } else if (!inFence && !inMath && !line.trim()) {
      if (buf.length) {
        blocks.push(buf.join('\n'));
        buf = [];
      }
    } else {
      buf.push(line);
    }
  }
  if (buf.length) blocks.push(buf.join('\n'));
  return blocks;
}

function findLeadBlockEnd(blocks: readonly string[]): number {
  if (blocks.length < 2) return -1;
  let idx = 0;
  while (idx < blocks.length - 1 && HEADING_LINE_RE.test(blocks[idx]!.trim())) idx += 1;
  if (idx >= blocks.length - 1) return -1;
  if (idx + 1 < blocks.length && STANDALONE_MATH_BLOCK_RE.test(blocks[idx + 1]!.trim())) idx += 1;
  return idx < blocks.length - 1 ? idx : -1;
}

export function splitInterleavedTurn(
  rawMessage: string,
  items: readonly InterleavedArtifactRef[],
  options?: { readonly streaming?: boolean | undefined },
): InterleavedSegment[] {
  const cleaned = options?.streaming ? trimTrailingPartialAnchor(rawMessage) : rawMessage;
  if (!items.length) {
    const stripped = stripArtifactAnchors(cleaned);
    return stripped ? [{ kind: 'text', text: stripped }] : [];
  }
  if (!cleaned.trim()) return items.map(it => ({ kind: 'artifact', key: it.key }));

  const anchorRe = new RegExp(ARTIFACT_ANCHOR_RE.source, 'gi');
  const matches = [...cleaned.matchAll(anchorRe)];
  if (matches.length > 0) {
    const out: InterleavedSegment[] = [];
    const placed = new Set<string>();
    const pick = (id?: string) => {
      if (id) {
        const exact = items.find(it => !placed.has(it.key) && it.matchIds.includes(id));
        if (exact) return exact;
      }
      return items.find(it => !placed.has(it.key) && !it.isPractice) ?? items.find(it => !placed.has(it.key));
    };
    let cursor = 0;
    for (const m of matches) {
      const idx = m.index ?? 0;
      const before = cleaned.slice(cursor, idx).trim();
      if (before) out.push({ kind: 'text', text: before });
      const chosen = pick(m[1]);
      if (chosen) {
        placed.add(chosen.key);
        out.push({ kind: 'artifact', key: chosen.key });
      }
      cursor = idx + m[0].length;
    }
    const after = cleaned.slice(cursor).trim();
    if (after) out.push({ kind: 'text', text: after });
    for (const it of items) {
      if (!placed.has(it.key)) out.push({ kind: 'artifact', key: it.key });
    }
    return out;
  }

  const demos = items.filter(it => !it.isPractice);
  const practices = items.filter(it => it.isPractice);
  const blocks = splitMarkdownBlocks(cleaned);
  const leadEnd = demos.length > 0 ? findLeadBlockEnd(blocks) : -1;
  if (leadEnd < 0) {
    return [{ kind: 'text', text: cleaned }, ...items.map(it => ({ kind: 'artifact' as const, key: it.key }))];
  }

  const out: InterleavedSegment[] = [];
  let cursor = 0;
  let remaining = demos.length;
  for (let d = 0; d < demos.length; d++) {
    let splitAt = d === 0 ? leadEnd : cursor + Math.max(1, Math.floor((blocks.length - 1 - cursor) / (remaining + 1)));
    while (splitAt < blocks.length - 1 && HEADING_LINE_RE.test(blocks[splitAt]!.trim())) splitAt += 1;
    if (splitAt >= blocks.length - 1) {
      if (cursor < blocks.length) {
        out.push({ kind: 'text', text: blocks.slice(cursor).join('\n\n') });
        cursor = blocks.length;
      }
      for (let rest = d; rest < demos.length; rest++) out.push({ kind: 'artifact', key: demos[rest]!.key });
      break;
    }
    out.push({ kind: 'text', text: blocks.slice(cursor, splitAt + 1).join('\n\n') });
    out.push({ kind: 'artifact', key: demos[d]!.key });
    cursor = splitAt + 1;
    remaining -= 1;
  }
  if (cursor < blocks.length) out.push({ kind: 'text', text: blocks.slice(cursor).join('\n\n') });
  for (const p of practices) out.push({ kind: 'artifact', key: p.key });
  return out;
}
