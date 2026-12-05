// Forgiving GenUI 2.0 compiler, Epiphany Contract normalizer, 1-round self-heal diagnostics,
// and unified MangekyoBridge postMessage protocol validation.
import {
  MICRO_CANVAS_CSP,
  normalizeArtifact,
  verifyArtifactSecurityAndBindings,
  type ArtifactVisualMode,
  type InteractiveArtifact,
  type InteractiveArtifactV2,
  type InteractiveNodeV2,
  type InteractiveSectionV2,
  type PlotNodeV2,
  type SemanticTone,
} from '../../../kernel/src/presentation-contract.ts';
import { isRecord } from './schema.ts';

export type SelfHealHint = {
  readonly code: string;
  readonly path: string;
  readonly rule: string;
  readonly suggestion: string;
  readonly example?: string;
};

export type CompileArtifactResult =
  | { readonly ok: true; readonly view: InteractiveArtifact; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly error: string; readonly selfHeal: SelfHealHint };

const VALID_TONES = new Set<SemanticTone>(['primary', 'accent', 'warn', 'positive', 'negative', 'muted']);
const MAX_COUPLED_SLIDERS = 2;

const PLOT_ALLOWED_KEYS = new Set([
  'kind', 'id', 'label', 'presets', 'predictGate', 'axes', 'series', 'sliders',
  'regions', 'annotations', 'layers', 'predictSketch',
]);
const GRAPH_ALLOWED_KEYS = new Set(['kind', 'id', 'label', 'layout', 'invariants', 'nodes', 'edges']);
const ANNOTATED_ALLOWED_KEYS = new Set(['kind', 'id', 'label', 'format', 'paragraphs', 'breakMode', 'segments']);
const COMPARE_V2_ALLOWED_KEYS = new Set(['kind', 'id', 'label', 'dimensions', 'items']);
const TIMELINE_ALLOWED_KEYS = new Set(['kind', 'id', 'label', 'orientation', 'events']);
const CHECKLIST_ALLOWED_KEYS = new Set(['kind', 'id', 'label', 'items']);
const PIVOT_ALLOWED_KEYS = new Set(['kind', 'id', 'label', 'actions']);
const CANVAS_ALLOWED_KEYS = new Set([
  'kind', 'id', 'label', 'html', 'svg', 'markup', 'style', 'script',
  'height', 'calcHandles', 'initialState', 'fallback', 'csp',
]);

const NODE_ALLOWED_KEYS: Record<string, ReadonlySet<string>> = {
  plot: PLOT_ALLOWED_KEYS,
  graph: GRAPH_ALLOWED_KEYS,
  annotatedText: ANNOTATED_ALLOWED_KEYS,
  compare: COMPARE_V2_ALLOWED_KEYS,
  timeline: TIMELINE_ALLOWED_KEYS,
  checklist: CHECKLIST_ALLOWED_KEYS,
  pivot_actions: PIVOT_ALLOWED_KEYS,
  micro_canvas: CANVAS_ALLOWED_KEYS,
};

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeTone(value: unknown, fallback: SemanticTone = 'primary'): SemanticTone {
  return typeof value === 'string' && VALID_TONES.has(value as SemanticTone) ? (value as SemanticTone) : fallback;
}

function cleanDetents(raw: unknown, min?: number, max?: number): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const nums = raw
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    .filter((v) => (min === undefined || v >= min) && (max === undefined || v <= max));
  const unique = [...new Set(nums)].sort((a, b) => a - b);
  return unique.length ? unique : undefined;
}

function stripUnknownKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  nodeId: string,
  warnings: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (allowed.has(k)) {
      out[k] = v;
    } else {
      warnings.push(`stripped unknown node key ${nodeId}.${k}`);
    }
  }
  return out;
}

function normalizePredictGate(raw: unknown, path: string, warnings: string[]): unknown {
  if (!isRecord(raw) || !nonEmpty(raw.prompt)) return undefined;
  if (raw.skippable === false) return raw; // Let security verifier hard-reject explicit false
  if (raw.skippable !== true) {
    warnings.push(`auto-filled ${path}.skippable = true`);
  }
  return {
    prompt: raw.prompt.trim(),
    skippable: true as const,
    ...(Array.isArray(raw.lockedLayerIds)
      ? { lockedLayerIds: raw.lockedLayerIds.filter((s): s is string => nonEmpty(s)) }
      : {}),
  };
}

function normalizePlotNode(raw: Record<string, unknown>, warnings: string[]): Record<string, unknown> {
  const nodeId = String(raw.id);
  const out = stripUnknownKeys(raw, PLOT_ALLOWED_KEYS, nodeId, warnings);
  if (!nonEmpty(out.label)) {
    out.label = nodeId;
    warnings.push(`auto-filled ${nodeId}.label`);
  }
  const axes = isRecord(out.axes) ? out.axes : {};
  out.axes = {
    ...(nonEmpty(axes.xLabel) ? { xLabel: axes.xLabel } : { xLabel: 'x' }),
    ...(nonEmpty(axes.yLabel) ? { yLabel: axes.yLabel } : { yLabel: 'y' }),
    ...(Array.isArray(axes.xDomain) && axes.xDomain.length === 2 ? { xDomain: axes.xDomain } : {}),
    ...(Array.isArray(axes.yDomain) && axes.yDomain.length === 2 ? { yDomain: axes.yDomain } : {}),
  };
  const rawSeries = Array.isArray(out.series) ? out.series : [];
  const defaultTones: SemanticTone[] = ['primary', 'accent', 'warn', 'positive', 'negative', 'muted'];
  out.series = rawSeries
    .filter(isRecord)
    .map((s, idx) => ({
      ...s,
      id: nonEmpty(s.id) ? s.id : `${nodeId}_s${idx + 1}`,
      label: nonEmpty(s.label) ? s.label : `曲线 ${idx + 1}`,
      tone: normalizeTone(s.tone, defaultTones[idx % defaultTones.length]!),
    }));

  // Epiphany Contract: <= 2 coupled sliders; fold overflow into presets[]
  if (Array.isArray(out.sliders)) {
    const validSliders = out.sliders
      .filter(isRecord)
      .filter((s) => typeof s.min === 'number' && typeof s.max === 'number' && s.max > s.min)
      .map((s, idx) => {
        const min = Number(s.min);
        const max = Number(s.max);
        const rawInit = typeof s.initial === 'number' && Number.isFinite(s.initial) ? s.initial : (min + max) / 2;
        const initial = Math.min(max, Math.max(min, rawInit));
        const step = typeof s.step === 'number' && s.step > 0 ? s.step : Number(((max - min) / 100).toPrecision(2));
        const detents = cleanDetents(s.detents, min, max);
        return {
          id: nonEmpty(s.id) ? s.id : `${nodeId}_p${idx + 1}`,
          label: nonEmpty(s.label) ? s.label : `参数 ${idx + 1}`,
          min,
          max,
          step,
          initial,
          ...(nonEmpty(s.unit) ? { unit: s.unit } : {}),
          ...(detents ? { detents } : {}),
        };
      });

    if (validSliders.length > MAX_COUPLED_SLIDERS) {
      const kept = validSliders.slice(0, MAX_COUPLED_SLIDERS);
      const overflow = validSliders.slice(MAX_COUPLED_SLIDERS);
      const existingPresets = Array.isArray(out.presets) ? [...out.presets] : [];
      const baseValues: Record<string, number> = {};
      for (const s of kept) baseValues[s.id] = s.initial;
      for (const extra of overflow) {
        existingPresets.push({
          id: `preset_${extra.id}_lo`,
          label: `${extra.label}=${extra.min}${extra.unit ?? ''}`,
          values: { ...baseValues, [extra.id]: extra.min },
          tone: 'muted',
        });
        existingPresets.push({
          id: `preset_${extra.id}_hi`,
          label: `${extra.label}=${extra.max}${extra.unit ?? ''}`,
          values: { ...baseValues, [extra.id]: extra.max },
          tone: 'accent',
        });
      }
      out.sliders = kept;
      out.presets = existingPresets;
      warnings.push(`epiphany: folded ${overflow.length} overflow sliders on ${nodeId} into presets`);
    } else {
      out.sliders = validSliders;
    }
  }
  if (out.predictGate !== undefined) {
    out.predictGate = normalizePredictGate(out.predictGate, `${nodeId}.predictGate`, warnings);
  }
  return out;
}

function normalizeV2Node(raw: InteractiveNodeV2, warnings: string[]): InteractiveNodeV2 {
  const rec = raw as unknown as Record<string, unknown>;
  const kind = String(rec.kind);
  const nodeId = String(rec.id);
  if (kind === 'plot') return normalizePlotNode(rec, warnings) as unknown as PlotNodeV2;
  const allowed = NODE_ALLOWED_KEYS[kind];
  if (!allowed) return raw;
  // V1 compare node uses learnerCurve/verifiedCurve; keep intact if so
  if (kind === 'compare' && !Array.isArray(rec.dimensions)) return raw;
  const out = stripUnknownKeys(rec, allowed, nodeId, warnings);
  if (kind === 'graph') {
    if (!['dag', 'force', 'tree'].includes(String(out.layout))) {
      out.layout = 'dag';
      warnings.push(`auto-filled ${nodeId}.layout = dag`);
    }
    if (!nonEmpty(out.label)) out.label = nodeId;
    if (!Array.isArray(out.nodes)) out.nodes = [];
    if (!Array.isArray(out.edges)) out.edges = [];
  } else if (kind === 'annotatedText') {
    if (!['prose', 'math', 'code', 'passage'].includes(String(out.format))) {
      out.format = 'prose';
      warnings.push(`auto-filled ${nodeId}.format = prose`);
    }
    if (!nonEmpty(out.label)) out.label = nodeId;
    if (!Array.isArray(out.paragraphs)) out.paragraphs = [];
    if (!Array.isArray(out.segments)) out.segments = [];
  } else if (kind === 'timeline') {
    if (out.orientation !== 'horizontal' && out.orientation !== 'vertical') {
      out.orientation = 'vertical';
    }
    if (!nonEmpty(out.label)) out.label = nodeId;
    if (!Array.isArray(out.events)) out.events = [];
  } else if (kind === 'checklist') {
    if (!nonEmpty(out.label)) out.label = nodeId;
    if (!Array.isArray(out.items)) out.items = [];
  } else if (kind === 'pivot_actions') {
    if (!Array.isArray(out.actions)) out.actions = [];
  } else if (kind === 'micro_canvas') {
    if (!nonEmpty(out.label)) out.label = nodeId;
    if (out.csp !== undefined && out.csp !== MICRO_CANVAS_CSP) {
      warnings.push(`overrode custom csp on ${nodeId} with strict MICRO_CANVAS_CSP`);
    }
    out.csp = MICRO_CANVAS_CSP;
    if (typeof out.height === 'number') {
      out.height = Math.min(720, Math.max(120, Math.round(out.height)));
    }
  }
  return out as unknown as InteractiveNodeV2;
}

export function buildSelfHealHint(error: string): SelfHealHint {
  if (/assessment_contract/i.test(error)) {
    return {
      code: 'FORBIDDEN_ASSESSMENT_CONTRACT',
      path: 'view.assessment_contract',
      rule: 'assessment_contract is strictly server-only and must never appear in client artifacts.',
      suggestion: 'Remove assessment_contract from view; use capture.slots for public input declarations.',
      example: '{ "version": 2, "capture": { "slots": [{ "id": "ans", "label": "结论", "kind": "quantity" }] } }',
    };
  }
  if (/CSP or sandbox security/i.test(error)) {
    return {
      code: 'MICRO_CANVAS_SECURITY_VIOLATION',
      path: 'sections[].nodes[].micro_canvas',
      rule: 'micro_canvas forbids external URLs, fetch/XHR/WebSocket, cookies, localStorage/sessionStorage, eval, and new Function.',
      suggestion: 'Use inline SVG/Canvas + window.MangekyoBridge.setState() and window.MangekyoCalc snapshots instead of network or storage calls.',
      example: '{ "kind": "micro_canvas", "id": "sim", "label": "模拟", "markup": "<svg id=\\"s\\"></svg>", "fallback": "文字说明" }',
    };
  }
  if (/hardcode x\/y/i.test(error)) {
    return {
      code: 'GRAPH_HARDCODED_COORDS',
      path: 'sections[].nodes[].nodes[]',
      rule: 'graph nodes must not hardcode x/y coordinates; the host auto-layouts topology.',
      suggestion: 'Remove x and y properties from every graph node and rely on layout: "dag" | "tree" | "force".',
      example: '{ "kind": "graph", "id": "g1", "label": "论证结构", "layout": "dag", "nodes": [{ "id": "n1", "label": "前提" }], "edges": [] }',
    };
  }
  if (/predictGate must declare skippable: true/i.test(error)) {
    return {
      code: 'PREDICT_GATE_NOT_SKIPPABLE',
      path: 'predictGate.skippable',
      rule: 'Epiphany Contract requires predictGate.skippable === true so learners are never blocked.',
      suggestion: 'Set "skippable": true on predictGate.',
      example: '{ "prompt": "先猜一下临界角会如何变化？", "skippable": true }',
    };
  }
  if (/unbound @calc handle|invalid @calc handle/i.test(error)) {
    return {
      code: 'CALC_BINDING_MISMATCH',
      path: 'calcBindings',
      rule: 'Every @calc_* handle referenced in micro_canvas must match ^@calc_[a-zA-Z0-9_-]{1,64}$ and exist in calcBindings.',
      suggestion: 'Declare the matching frozen binding in calcBindings or remove unused calcHandles.',
    };
  }
  if (/duplicate ID/i.test(error)) {
    return {
      code: 'DUPLICATE_ID',
      path: 'sections[].nodes[].id',
      rule: 'Every section, node, and graph node ID must be globally unique within the artifact.',
      suggestion: 'Give each section and node a distinct lowercase ID (e.g., sec_1, plot_1, n_1).',
    };
  }
  return {
    code: 'ARTIFACT_SCHEMA_ERROR',
    path: 'view',
    rule: error,
    suggestion: 'Provide a valid GenUI 2.0 object with { version: 2, id, title, fallback, sections: [{ id, title, layout: "stack", nodes: [...] }] }.',
    example: '{ "version": 2, "id": "demo-1", "revision": "r1", "title": "交互图解", "fallback": "核心结论", "sections": [{ "id": "s1", "title": "图解", "layout": "stack", "nodes": [] }] }',
  };
}

const FORBIDDEN_CANVAS_TAG_RE = /<\s*(?:iframe|object|embed|meta)\b/i;

function checkMicroCanvasDefenseInDepth(view: InteractiveArtifactV2): string | undefined {
  for (const sec of view.sections) {
    for (const node of sec.nodes) {
      if (node.kind !== 'micro_canvas') continue;
      const parts = [node.markup ?? '', node.html ?? '', node.svg ?? '', node.style ?? '', node.script ?? ''];
      if (parts.some((part) => FORBIDDEN_CANVAS_TAG_RE.test(part))) {
        return `micro_canvas ${node.id} violates CSP or sandbox security rules: forbidden HTML tag`;
      }
    }
  }
  return undefined;
}

/**
 * Forgiving GenUI 2.0 compiler: wraps frozen kernel `normalizeArtifact` +
 * `verifyArtifactSecurityAndBindings`, applies Epiphany Contract normalization,
 * and emits actionable 1-round self-heal hints on failure.
 */
export function compileArtifact(raw: unknown): CompileArtifactResult {
  const normalized = normalizeArtifact(raw);
  if (!normalized.ok) {
    return { ok: false, error: normalized.error, selfHeal: buildSelfHealHint(normalized.error) };
  }
  if (normalized.view.version === 1) {
    const verified = verifyArtifactSecurityAndBindings(normalized.view);
    if (!verified.ok) {
      return { ok: false, error: verified.error, selfHeal: buildSelfHealHint(verified.error) };
    }
    return { ok: true, view: normalized.view, warnings: normalized.warnings };
  }

  const warnings = [...normalized.warnings];
  const v2 = normalized.view;
  const sections: InteractiveSectionV2[] = v2.sections.map((sec) => ({
    ...sec,
    nodes: sec.nodes.map((node) => normalizeV2Node(node, warnings)),
  }));
  const detents = cleanDetents(v2.detents);
  const predictGate = v2.predictGate !== undefined
    ? (normalizePredictGate(v2.predictGate, 'predictGate', warnings) as InteractiveArtifactV2['predictGate'])
    : undefined;
  const visualMode: ArtifactVisualMode | undefined =
    v2.visualMode === 'auto' || v2.visualMode === 'rich' || v2.visualMode === 'simple'
      ? v2.visualMode
      : undefined;

  const compiled: InteractiveArtifactV2 = {
    ...v2,
    ...(visualMode ? { visualMode } : {}),
    ...(detents ? { detents } : {}),
    ...(predictGate ? { predictGate } : {}),
    sections,
  };

  const verified = verifyArtifactSecurityAndBindings(compiled);
  if (!verified.ok) {
    return { ok: false, error: verified.error, selfHeal: buildSelfHealHint(verified.error) };
  }
  const tagErr = checkMicroCanvasDefenseInDepth(compiled);
  if (tagErr) {
    return { ok: false, error: tagErr, selfHeal: buildSelfHealHint(tagErr) };
  }
  return { ok: true, view: compiled, warnings };
}

export function isArtifactV2(view: InteractiveArtifact): view is InteractiveArtifactV2 {
  return view.version === 2;
}

export function artifactRequiresSubmission(view: InteractiveArtifact): boolean {
  if (view.version === 2 && view.capture && view.capture.slots.length > 0) return true;
  return view.sections.some((sec) =>
    sec.nodes.some((n) => n.kind === 'action' && n.intent === 'submit'),
  );
}

export function artifactNodes(view: InteractiveArtifact): readonly (import('../../../kernel/src/presentation-contract.ts').ViewNode | InteractiveNodeV2)[] {
  const out: (import('../../../kernel/src/presentation-contract.ts').ViewNode | InteractiveNodeV2)[] = [];
  for (const section of view.sections) {
    for (const node of section.nodes) out.push(node);
  }
  return out;
}

export function normalizeVisualMode(raw: unknown): ArtifactVisualMode {
  if (raw === 'rich' || raw === 'simple' || raw === 'auto') return raw;
  if (raw === 'off') return 'simple';
  if (raw === 'native_only') return 'auto';
  return 'auto';
}

// --- Unified MangekyoBridge postMessage Protocol Validation ---
export type BridgeInboundMessage =
  | { readonly type: 'mangekyo:ready'; readonly nonce: string }
  | { readonly type: 'mangekyo:setState'; readonly nonce: string; readonly patch: Readonly<Record<string, unknown>> }
  | { readonly type: 'mangekyo:submit'; readonly nonce: string; readonly capturePayload: Readonly<Record<string, unknown>> }
  | { readonly type: 'mangekyo:height'; readonly nonce: string; readonly height: number }
  | { readonly type: 'mangekyo:error'; readonly nonce: string; readonly message: string };

const MAX_BRIDGE_PAYLOAD_BYTES = 16_384;
const FORBIDDEN_BRIDGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeBridgePayload(value: unknown, maxBytes = MAX_BRIDGE_PAYLOAD_BYTES): boolean {
  if (!isRecord(value)) return false;
  const seen = new Set<object>();
  function visit(node: unknown, depth: number): boolean {
    if (depth > 24) return false;
    if (node === null || typeof node === 'string' || typeof node === 'boolean') return true;
    if (typeof node === 'number') return Number.isFinite(node);
    if (typeof node !== 'object') return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        if (!visit(item, depth + 1)) return false;
      }
      seen.delete(node);
      return true;
    }
    const keys = Object.getOwnPropertyNames(node);
    for (const key of keys) {
      if (FORBIDDEN_BRIDGE_KEYS.has(key)) return false;
      if (!visit((node as Record<string, unknown>)[key], depth + 1)) return false;
    }
    seen.delete(node);
    return true;
  }
  if (!visit(value, 0)) return false;
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength <= maxBytes;
  } catch {
    return false;
  }
}

export function validateBridgeMessage(raw: unknown, expectedNonce: string): BridgeInboundMessage | undefined {
  if (typeof expectedNonce !== 'string' || !expectedNonce) return undefined;
  if (!isRecord(raw) || raw.nonce !== expectedNonce || typeof raw.type !== 'string') return undefined;
  switch (raw.type) {
    case 'mangekyo:ready':
      return { type: 'mangekyo:ready', nonce: expectedNonce };
    case 'mangekyo:setState':
      if (!isSafeBridgePayload(raw.patch)) return undefined;
      return { type: 'mangekyo:setState', nonce: expectedNonce, patch: raw.patch as Record<string, unknown> };
    case 'mangekyo:submit':
      if (!isSafeBridgePayload(raw.capturePayload)) return undefined;
      return { type: 'mangekyo:submit', nonce: expectedNonce, capturePayload: raw.capturePayload as Record<string, unknown> };
    case 'mangekyo:height':
      if (typeof raw.height !== 'number' || !Number.isFinite(raw.height)) return undefined;
      return {
        type: 'mangekyo:height',
        nonce: expectedNonce,
        height: Math.min(720, Math.max(120, Math.round(raw.height))),
      };
    case 'mangekyo:error':
      return {
        type: 'mangekyo:error',
        nonce: expectedNonce,
        message: typeof raw.message === 'string' ? raw.message.slice(0, 320) : 'Micro-Canvas runtime error',
      };
    default:
      return undefined;
  }
}
