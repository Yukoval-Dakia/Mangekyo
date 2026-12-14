// Single source of truth for the closed presentation schema, budgets, catalog,
// and interactive artifact protocol types. Pure ES2024 TS (zero external deps);
// runtime validators, normalizers and mkx parsing live in `@mangekyo/presentation-runtime`.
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

export type ArtifactPedagogicalRole = 'intuition_demo' | 'graded_practice';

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
/** Historical records only. New diagrams use mkx. */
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

/** GenUI 4.0. The version identifies the parsed document, independent of the stored Markdown source. */
export const MKX_VERSION = 1 as const;

export type MkxSlot = {
  readonly slotId: string;
  readonly schemaVersion?: string;
  readonly fields: readonly {
    readonly path: string;
    readonly kind: 'numeric' | 'text' | 'structured' | 'trace' | 'attachment';
    readonly hostTextFallback?: boolean;
  }[];
};

export interface MkxOptions {
  streaming?: boolean;
  mode?: 'presentation' | 'prompt' | 'assessment';
  declaredSlots?: readonly MkxSlot[];
}

export interface MkxMetadata {
  id?: string | undefined;
  title?: string | undefined;
  fallback?: string | undefined;
}

export type MkxSegment =
  | { kind: 'text'; text: string }
  | (MkxMetadata & { kind: 'mkx'; source: string; closed: boolean });

export interface MkxExpression {
  kind: 'expr';
  expr: string;
}

export type MkxAttribute = string | true | MkxExpression;
export interface MkxElement {
  kind: 'element';
  tag: string;
  attrs: Record<string, MkxAttribute>;
  children: MkxNode[];
  closed: boolean;
  selfClosing?: boolean;
  /** Only present on a closed Sim. Never inserted into the text tree. */
  raw?: string;
}
export type MkxNode = MkxElement | MkxExpression | { kind: 'text'; text: string };
export interface MkxDocument {
  readonly protocol: 'mkx';
  readonly version: typeof MKX_VERSION;
  children: MkxNode[];
  complete: boolean;
  errors: string[];
}

export type MkxValidation = { ok: true; doc: MkxDocument; skippable?: boolean } | { ok: false; error: string };

export type SymRoleTone = 'primary' | 'accent' | 'warn';
export type InlineNode =
  | { kind: 'text' | 'strong'; text: string }
  | { kind: 'literal'; text: string; fallback: string }
  | { kind: 'mark'; highlight: 'key' | 'condition' | 'trap'; text: string }
  | { kind: 'ink'; tone: SymRoleTone; text: string }
  | { kind: 'note'; number: number; text: string };

export type SimState = Record<string, string | number | boolean>;

/** Only the public capture contract crosses SSE. Grading criteria stay on the server. */
export type InteractionPrompt = {
  visualMode?: 'simple';
  checkId: string;
  promptMkx: string;
  fallback: string;
  slots: readonly MkxSlot[];
  skippable: boolean;
};
