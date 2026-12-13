// Forgiving GenUI 2.0 compiler, Epiphany Contract normalizer, 1-round self-heal diagnostics,
// and unified MangekyoBridge postMessage protocol validation.
import {
  isRecord, MICRO_CANVAS_CSP, type ArtifactVisualMode, type InteractiveArtifact, type InteractiveArtifactV2,
  type InteractiveNodeV2, type InteractiveSectionV2, type PlotNodeV2, type SemanticTone,
} from '../../../packages/contracts/presentation.ts';
import { lintArtifactPedagogy } from '../../../packages/presentation-runtime/pedagogy-linter.ts';
import { normalizeArtifact, verifyArtifactSecurityAndBindings } from '../../../packages/presentation-runtime/normalize.ts';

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
    .filter(v => (min === undefined || v >= min) && (max === undefined || v <= max));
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
  out.series = rawSeries.filter(isRecord).map((s, idx) => ({
      ...s,
      id: nonEmpty(s.id) ? s.id : `${nodeId}_s${idx + 1}`,
      label: nonEmpty(s.label) ? s.label : `曲线 ${idx + 1}`,
      tone: normalizeTone(s.tone, defaultTones[idx % defaultTones.length]!),
    }));

  // Epiphany Contract: <= 2 coupled sliders; fold overflow into presets[]
  if (Array.isArray(out.sliders)) {
    const validSliders = out.sliders
      .filter(isRecord)
      .filter(s => typeof s.min === 'number' && typeof s.max === 'number' && s.max > s.min)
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
      out.height = Math.min(1600, Math.max(120, Math.round(out.height)));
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
  if (/requires non-empty html, svg, or markup/i.test(error)) {
    return {
      code: 'MICRO_CANVAS_EMPTY',
      path: 'sections[].nodes[].micro_canvas',
      rule: 'micro_canvas must supply inline html, svg, or markup.',
      suggestion: 'Put your inline SVG or HTML structure inside the "html" or "svg" field (using M3E CSS vars like var(--on-surface) and var(--primary)).',
      example: '{ "kind": "micro_canvas", "id": "mc1", "label": "结构图解", "html": "<svg viewBox=\\"0 0 400 180\\">...</svg>", "fallback": "核心结论" }',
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

const KIND_ALIASES: Readonly<Record<string, string>> = {
  canvas: 'micro_canvas',
  html: 'micro_canvas',
  svg: 'micro_canvas',
  diagram: 'micro_canvas',
  interactive: 'micro_canvas',
  table: 'compare',
  comparison: 'compare',
  chart: 'plot',
  markdown: 'text',
  paragraph: 'text',
  callout: 'text',
};

function stripNullish(value: unknown, depth = 0): unknown {
  if (depth > 24 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(item => stripNullish(item, depth + 1));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'assessment_contract') {
      out[k] = v;
      continue;
    }
    if (v === null || v === undefined) continue;
    out[k] = stripNullish(v, depth + 1);
  }
  return out;
}

function sanitizeV2Node(rawNode: unknown, si: number, ni: number, warnings: string[]): unknown {
  if (!isRecord(rawNode)) return rawNode;
  const n: Record<string, unknown> = { ...rawNode };
  if (!nonEmpty(n.id)) {
    n.id = `n_${si + 1}_${ni + 1}`;
    warnings.push(`auto-filled node id ${n.id}`);
  }
  if (typeof n.kind === 'string' && Object.hasOwn(KIND_ALIASES, n.kind)) {
    const mapped = KIND_ALIASES[n.kind]!;
    warnings.push(`normalized node ${n.id}: ${n.kind} -> ${mapped}`);
    n.kind = mapped;
  }
  const kind = String(n.kind ?? '');
  if (kind === 'text') {
    if (!nonEmpty(n.text)) {
      const alt = n.content ?? n.body ?? n.markdown;
      if (nonEmpty(alt)) {
        n.text = alt;
        warnings.push(`normalized ${n.id}.text from alias`);
      }
    }
  } else if (kind === 'micro_canvas') {
    if (!nonEmpty(n.label) && nonEmpty(n.title)) n.label = n.title;
    if (!nonEmpty(n.markup) && !nonEmpty(n.html) && !nonEmpty(n.svg)) {
      if (nonEmpty(n.code)) n.html = n.code;
      else if (nonEmpty(n.body)) n.html = n.body;
    }
    if (!nonEmpty(n.style) && nonEmpty(n.css)) n.style = n.css;
    if (!nonEmpty(n.script) && nonEmpty(n.js)) n.script = n.js;
  } else if (kind === 'compare' && !isRecord(n.learnerCurve)) {
    if (!nonEmpty(n.label) && nonEmpty(n.title)) n.label = n.title;
    if (!Array.isArray(n.dimensions) && Array.isArray(n.columns)) n.dimensions = n.columns;
    if (!Array.isArray(n.items) && Array.isArray(n.rows)) n.items = n.rows;
    if (Array.isArray(n.dimensions)) {
      n.dimensions = n.dimensions.map((d, idx) => {
        if (typeof d === 'string') return { id: `d${idx + 1}`, label: d };
        if (!isRecord(d)) return d;
        return {
          ...d,
          id: nonEmpty(d.id) ? d.id : `d${idx + 1}`,
          label: nonEmpty(d.label) ? d.label : nonEmpty(d.title) ? d.title : nonEmpty(d.name) ? d.name : `维度 ${idx + 1}`,
        };
      });
    }
    const dimIds = Array.isArray(n.dimensions)
      ? n.dimensions.filter(isRecord).map(d => String(d.id))
      : [];
    if (Array.isArray(n.items)) {
      n.items = n.items.map((item, idx) => {
        if (!isRecord(item)) return item;
        let cells = item.cells;
        if (Array.isArray(cells)) {
          const rec: Record<string, string> = {};
          cells.forEach((c, ci) => {
            const dimId = dimIds[ci] ?? `d${ci + 1}`;
            rec[dimId] = typeof c === 'string' ? c : String(c ?? '');
          });
          cells = rec;
        }
        return {
          ...item,
          id: nonEmpty(item.id) ? item.id : `item_${idx + 1}`,
          label: nonEmpty(item.label) ? item.label : nonEmpty(item.title) ? item.title : nonEmpty(item.name) ? item.name : `项目 ${idx + 1}`,
          cells: isRecord(cells) ? cells : {},
        };
      });
    }
  } else if (kind === 'graph') {
    if (!nonEmpty(n.label) && nonEmpty(n.title)) n.label = n.title;
    if (Array.isArray(n.nodes)) {
      n.nodes = n.nodes.map((gn, idx) => {
        if (!isRecord(gn)) return gn;
        return {
          ...gn,
          id: nonEmpty(gn.id) ? gn.id : `gn_${si + 1}_${ni + 1}_${idx + 1}`,
          label: nonEmpty(gn.label) ? gn.label : nonEmpty(gn.title) ? gn.title : nonEmpty(gn.text) ? gn.text : `节点 ${idx + 1}`,
        };
      });
    }
    if (Array.isArray(n.edges)) {
      n.edges = n.edges.map(ed => {
        if (!isRecord(ed)) return ed;
        return {
          ...ed,
          from: nonEmpty(ed.from) ? ed.from : ed.source,
          to: nonEmpty(ed.to) ? ed.to : ed.target,
        };
      });
    }
  } else if (kind === 'timeline') {
    if (!nonEmpty(n.label) && nonEmpty(n.title)) n.label = n.title;
    if (!Array.isArray(n.events)) {
      if (Array.isArray(n.steps)) n.events = n.steps;
      else if (Array.isArray(n.items)) n.events = n.items;
    }
    if (Array.isArray(n.events)) {
      n.events = n.events.map((ev, idx) => {
        if (!isRecord(ev)) return ev;
        const detail = nonEmpty(ev.detail) ? ev.detail : nonEmpty(ev.description) ? ev.description : nonEmpty(ev.content) ? ev.content : undefined;
        return {
          ...ev,
          id: nonEmpty(ev.id) ? ev.id : `ev_${idx + 1}`,
          title: nonEmpty(ev.title) ? ev.title : nonEmpty(ev.label) ? ev.label : nonEmpty(ev.name) ? ev.name : `阶段 ${idx + 1}`,
          ...(detail !== undefined ? { detail } : {}),
        };
      });
    }
  } else if (kind === 'checklist') {
    if (!nonEmpty(n.label) && nonEmpty(n.title)) n.label = n.title;
    if (Array.isArray(n.items)) {
      n.items = n.items.map((item, idx) => {
        if (typeof item === 'string') return { id: `chk_${idx + 1}`, title: item };
        if (!isRecord(item)) return item;
        const detail = nonEmpty(item.detail) ? item.detail : nonEmpty(item.description) ? item.description : undefined;
        return {
          ...item,
          id: nonEmpty(item.id) ? item.id : `chk_${idx + 1}`,
          title: nonEmpty(item.title) ? item.title : nonEmpty(item.label) ? item.label : nonEmpty(item.text) ? item.text : `要点 ${idx + 1}`,
          ...(detail !== undefined ? { detail } : {}),
        };
      });
    }
  } else if (kind === 'annotatedText') {
    if (!nonEmpty(n.label) && nonEmpty(n.title)) n.label = n.title;
    if (!Array.isArray(n.paragraphs) && nonEmpty(n.text)) n.paragraphs = [n.text];
    if (!Array.isArray(n.segments)) {
      if (Array.isArray(n.annotations)) n.segments = n.annotations;
      else if (Array.isArray(n.highlights)) n.segments = n.highlights;
    }
    if (Array.isArray(n.segments)) {
      n.segments = n.segments.map((seg, idx) => {
        if (!isRecord(seg)) return seg;
        return {
          ...seg,
          spanId: nonEmpty(seg.spanId) ? seg.spanId : nonEmpty(seg.id) ? seg.id : `sp_${idx + 1}`,
        };
      });
    }
  } else if (kind === 'plot') {
    if (!nonEmpty(n.label) && nonEmpty(n.title)) n.label = n.title;
  } else if (kind === 'pivot_actions' && Array.isArray(n.actions)) {
    n.actions = n.actions.map((act, idx) => {
      if (!isRecord(act)) return act;
      return {
        ...act,
        id: nonEmpty(act.id) ? act.id : `act_${idx + 1}`,
        payload: isRecord(act.payload) ? act.payload : {},
      };
    });
  }
  return n;
}

function sanitizeRawArtifact(raw: unknown, warnings: string[]): unknown {
  const cleaned = stripNullish(raw);
  if (!isRecord(cleaned)) return cleaned;
  if (cleaned.version === 1) return cleaned;
  if (cleaned.version !== undefined && cleaned.version !== 2) return cleaned;

  const out: Record<string, unknown> = { ...cleaned };
  if (!nonEmpty(out.id)) {
    out.id = 'artifact_1';
    warnings.push('auto-filled default artifact id');
  }
  if (!Array.isArray(out.sections) && Array.isArray(out.nodes)) {
    const fallbackTitle = nonEmpty(out.title) ? out.title : nonEmpty(out.label) ? out.label : '交互图解';
    out.sections = [{ id: 'sec_1', title: fallbackTitle, layout: 'stack', nodes: out.nodes }];
    delete out.nodes;
    warnings.push('wrapped top-level nodes into default section');
  }
  if (!nonEmpty(out.title)) {
    const firstSecTitle = Array.isArray(out.sections) && isRecord(out.sections[0]) && nonEmpty(out.sections[0].title)
      ? out.sections[0].title
      : undefined;
    if (nonEmpty(out.label)) out.title = out.label;
    else if (nonEmpty(out.name)) out.title = out.name;
    else if (firstSecTitle) out.title = firstSecTitle;
  }
  if (Array.isArray(out.sections)) {
    out.sections = out.sections.map((rawSec, si) => {
      if (!isRecord(rawSec)) return rawSec;
      const sec: Record<string, unknown> = { ...rawSec };
      if (!nonEmpty(sec.id)) {
        sec.id = `sec_${si + 1}`;
        warnings.push(`auto-filled section id ${sec.id}`);
      }
      if (!nonEmpty(sec.title)) {
        sec.title = nonEmpty(sec.label) ? sec.label : nonEmpty(out.title) ? out.title : `图解 ${si + 1}`;
      }
      if (!Array.isArray(sec.nodes) && isRecord(sec.node)) {
        sec.nodes = [sec.node];
        delete sec.node;
      }
      if (Array.isArray(sec.nodes)) {
        sec.nodes = sec.nodes.map((rawNode, ni) => sanitizeV2Node(rawNode, si, ni, warnings));
      }
      return sec;
    });
  }
  return out;
}

function checkMicroCanvasDefenseInDepth(view: InteractiveArtifactV2): string | undefined {
  for (const sec of view.sections) {
    for (const node of sec.nodes) {
      if (node.kind !== 'micro_canvas') continue;
      const parts = [node.markup ?? '', node.html ?? '', node.svg ?? '', node.style ?? '', node.script ?? ''];
      if (parts.some(part => FORBIDDEN_CANVAS_TAG_RE.test(part))) {
        return `micro_canvas ${node.id} violates CSP or sandbox security rules: forbidden HTML tag`;
      }
      if (![node.markup, node.html, node.svg, node.script].some(p => typeof p === 'string' && p.trim().length > 0)) {
        return `micro_canvas ${node.id} requires non-empty html, svg, or markup`;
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
  const preWarnings: string[] = [];
  const sanitized = sanitizeRawArtifact(raw, preWarnings);
  const normalized = normalizeArtifact(sanitized);
  if (!normalized.ok) {
    return { ok: false, error: normalized.error, selfHeal: buildSelfHealHint(normalized.error) };
  }
  if (normalized.view.version === 1) {
    const verified = verifyArtifactSecurityAndBindings(normalized.view);
    if (!verified.ok) {
      return { ok: false, error: verified.error, selfHeal: buildSelfHealHint(verified.error) };
    }
    return { ok: true, view: normalized.view, warnings: [...preWarnings, ...normalized.warnings] };
  }

  const warnings = [...preWarnings, ...normalized.warnings];
  const v2 = normalized.view;
  const sections: InteractiveSectionV2[] = v2.sections.map(sec => ({
    ...sec,
    nodes: sec.nodes.map(node => normalizeV2Node(node, warnings)),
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
  const lint = lintArtifactPedagogy(compiled);
  if (!lint.ok) return { ok: false, error: lint.error, selfHeal: lint.selfHeal };
  return { ok: true, view: lint.view, warnings: [...warnings, ...lint.warnings] };
}

export function artifactRequiresSubmission(view: InteractiveArtifact): boolean {
  if (view.version === 2 && view.capture && view.capture.slots.length > 0) return true;
  return view.sections.some(sec => sec.nodes.some(n => n.kind === 'action' && n.intent === 'submit'));
}

export function artifactNodes(
  view: InteractiveArtifact,
): readonly (import('../../../packages/contracts/presentation.ts').ViewNode | InteractiveNodeV2)[] {
  const out: (import('../../../packages/contracts/presentation.ts').ViewNode | InteractiveNodeV2)[] = [];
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
  | { readonly type: 'mangekyo:math'; readonly nonce: string; readonly id: string; readonly tex: string; readonly display?: boolean }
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
      return { type: 'mangekyo:height', nonce: expectedNonce, height: Math.min(6000, Math.max(120, Math.round(raw.height))) };
    case 'mangekyo:math':
      if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 64 || typeof raw.tex !== 'string' || !raw.tex.trim()) return undefined;
      return { type: 'mangekyo:math', nonce: expectedNonce, id: raw.id, tex: raw.tex.slice(0, 2048), display: Boolean(raw.display) };
    case 'mangekyo:error':
      return {
        type: 'mangekyo:error', nonce: expectedNonce,
        message: typeof raw.message === 'string' ? raw.message.slice(0, 320) : 'Micro-Canvas runtime error',
      };
    default:
      return undefined;
  }
}
