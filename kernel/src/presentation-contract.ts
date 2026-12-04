// Single source of truth for the closed presentation schema, budgets, catalog,
// bindings, and interactive artifact validation. Pure ES2024 TS (zero Node/DB imports)
// so browser bundles (`surfaces/web`), runtime hosts, and executors share one contract.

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
export const list = <T>(items: Schema<T>, maxItems: number, minItems = 1): Schema<T[]> =>
  ({ type: 'array', items, minItems, maxItems });
export const obj = <T extends Record<string, Schema>>(properties: T): Schema<{ [K in keyof T]: Wire<T[K]> }> =>
  ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
export const union = <T extends Schema[]>(...oneOf: T): Schema<Wire<T[number]>> => ({ oneOf });

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function checkShape(schema: Schema, value: unknown, path: string): string | undefined {
  const invalid = (reason: string) => path + ' ' + reason;
  if (schema.oneOf) {
    const kind = isRecord(value) ? value.kind : undefined;
    const branch = schema.oneOf.find((s) => s.properties?.kind?.const === kind && kind !== undefined);
    if (branch) return checkShape(branch, value, path);
    if (!schema.oneOf.some((s) => !checkShape(s, value, path))) return invalid('does not match a supported variant');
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
      typeof value !== 'string' || value.length < schema.minLength! || value.length > schema.maxLength! ||
      (schema.pattern && !new RegExp(schema.pattern).test(value))
    ) {
      return invalid('invalid text');
    }
  }
  return undefined;
}

// Count instances, including repeated uses of one asset. The resolver's byte
// ceiling and the number of slots together bound simultaneous blob URLs.
export const artifactLimits = {
  nodes: 128,
  objects: 512,
  points: 4096,
  values: 24576,
  textUnits: 131072,
  assets: 4,
  bytesPerAsset: 16 * 1024 * 1024,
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
          (isRecord(v.learnerCurve) && Array.isArray(v.learnerCurve.values) ? v.learnerCurve.values.length : 0) +
          (isRecord(v.verifiedCurve) && Array.isArray(v.verifiedCurve.values) ? v.verifiedCurve.values.length : 0);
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
  obj({ kind: literal('compare'), id, label, source: id, unit: label, learnerCurve: curveSeries, verifiedCurve: curveSeries, lockPrediction: literal(true) }),
  obj({ kind: literal('selection'), id, label, layout: choice('passage', 'beats'), items: list(obj({ id, label }), 128), tail: { ...word(32), minLength: 0 }, selected: list(id, 128, 0) }),
  obj({ kind: literal('stepControl'), id, label, target: id }),
  obj({ kind: literal('note'), id, label }),
  obj({ kind: literal('listen'), id, label, lanes: list(id, 4), bpm: num(40, 200) }),
  obj({ kind: literal('asset'), id, label, assetId: id, media: choice('image', 'audio') }),
  shadowNode,
  obj({ kind: literal('action'), id, label, inputs: list(id, 128, 0), intent: choice('explore', 'saveDraft', 'submit', 'requestHelp', 'requestReveal') }),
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

const samples = (target: Drawing) =>
  target.kind !== 'rect' ? [] : [target.x, target.y, target.height].filter((v) => typeof v !== 'number');

/** Only a fully public, read-only line can participate in a turn drawing. */
export function drawingStroke(view: Artifact) {
  const scene = view.sections[0]?.nodes[0];
  const line = scene?.kind === 'scene' ? scene.objects[0] : undefined;
  if (
    !view.drawingId || view.interaction || view.sections.length !== 1 || view.sections[0]!.nodes.length !== 1 ||
    scene?.kind !== 'scene' || scene.objects.length !== 1 || line?.kind !== 'line' || line.stroke === 'none'
  ) {
    return;
  }
  return { scene, line };
}

function checkBindings(view: Artifact): string | undefined {
  const nodes = view.sections.flatMap((s) => s.nodes);
  if (view.drawingId && !drawingStroke(view)) return 'drawingId requires one scene containing one visible line';
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const stepTargets = new Set(
    nodes.flatMap((n) => (n.kind === 'scene' ? n.objects.filter((o) => o.kind === 'stepTarget').map((o) => o.id) : [])),
  );
  const seen = new Set<string>();
  const ids = [
    ...view.sections,
    ...nodes,
    ...nodes.flatMap((n) =>
      n.kind === 'scene' ? n.objects.map((o) => o.id) : n.kind === 'selection' ? n.items.map((i) => i.id) : [],
    ),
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
    if (domains.size !== inputs.length || inputs.some((input) => domains.get(input.id)!.size !== input.values.length)) {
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
      valid = new Set(n.inputs).size === n.inputs.length && n.inputs.every((inputId) => {
        const target = byId.get(inputId);
        return target?.kind === 'range' || target?.kind === 'selection' || target?.kind === 'note';
      });
    }
    if (n.kind === 'curve') valid = range(n.source, n.values.length);
    if (n.kind === 'compare') {
      const gate = gated.get(n.id);
      valid = range(n.source, n.learnerCurve.values.length) &&
        n.verifiedCurve.values.length === n.learnerCurve.values.length &&
        n.learnerCurve.values.some((v, i) => v !== n.verifiedCurve.values[i]) &&
        gate !== undefined && (domains.get(gate)?.size ?? 0) >= 2;
    }
    if (n.kind === 'selection') {
      valid = new Set(n.selected).size === n.selected.length && n.selected.every((selId) => n.items.some((i) => i.id === selId));
    }
    if (n.kind === 'scene') {
      valid = n.objects.every(
        (o) =>
          (!('source' in o) || range(o.source)) &&
          samples(o).every((s) => range(s.source, s.values.length)) &&
          (o.kind !== 'rect' || (typeof o.height === 'number' ? o.height >= 0 : o.height.values.every((v) => v >= 0))),
      );
    }
    if (n.kind === 'listen') {
      const lanes = n.lanes.map((laneId) => byId.get(laneId));
      const first = lanes[0];
      valid = new Set(n.lanes).size === lanes.length && first?.kind === 'selection' &&
        lanes.every((l) => l?.kind === 'selection' && l.layout === 'beats' && l.items.length === first.items.length);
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
  const nodes = view.sections.flatMap((entry) => entry.nodes);
  const byId = new Map(nodes.map((entry) => [entry.id, entry]));
  const answerable = new Set(nodes.filter((entry) => entry.kind === 'selection' || entry.kind === 'range').map((entry) => entry.id));
  if (!answerable.size) return false;
  return nodes.some(
    (entry) => entry.kind === 'action' && entry.intent === 'submit' && entry.inputs.some((inputId) => answerable.has(inputId) && byId.has(inputId)),
  );
}

export type ArtifactPedagogicalRole = 'intuition_demo' | 'graded_practice';

/** 区分交互作品的课堂教学职责：`intuition_demo`（无 submit 演示）与 `graded_practice`（含 submit 练习）。 */
export function classifyArtifactPedagogicalRole(artifact: Artifact): ArtifactPedagogicalRole {
  const hasSubmit = artifact.sections.some((sectionEntry) =>
    sectionEntry.nodes.some((entry) => entry.kind === 'action' && entry.intent === 'submit'),
  );
  return hasSubmit ? 'graded_practice' : 'intuition_demo';
}

/** Validate one Generative UI interaction artifact against the exact v1 wire contract. */
export function validateInteractiveArtifactV1(
  input: unknown,
): { ok: true; view: InteractiveArtifactV1 } | { ok: false; error: string } {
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
