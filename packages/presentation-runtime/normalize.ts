// GenUI 2.0/3.x artifact normalization, security verification, and @calc binding validation.
import {
  isRecord,
  MICRO_CANVAS_MAX_BYTES,
  MICRO_CANVAS_MAX_NODES,
  MICRO_CANVAS_SCRIPT_MAX_BYTES,
  MICRO_CANVAS_STYLE_MAX_BYTES,
  type InteractiveArtifact,
  type InteractiveArtifactV2,
  type InteractiveNodeV2,
  type InteractiveSectionV2,
} from '@mangekyo/contracts/presentation';
import { checkBudget, validateArtifact } from './validator.ts';

const V2_TOP_KEYS = new Set([
  'version', 'id', 'revision', 'title', 'fallback', 'sectionLayout', 'visualMode', 'streamingState', 'simpleSummary',
  'specimenId', 'baseRevision', 'detents', 'presets', 'predictGate', 'calcBindings', 'calcSnapshots',
  'capture', 'interaction', 'sections',
]);

export const V2_NODE_KINDS: ReadonlySet<string> = new Set([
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

// V2 still supports DOM markup. Sim accepts only synchronous computation and Canvas2D.
const forbiddenSim = new RegExp([
  /\b(?:window|document|globalThis|self|parent|top|frames|opener|location|history|navigator|postMessage|origin)\b/,
  /\b(?:(?:inner|outer|insertAdjacent|set|parse)HTML|createElement\w*|querySelector\w*|shadowRoot|canvas)\b/,
  /\b(?:ownerDocument|defaultView|getElementById|getElementsBy\w+|DOMParser|Node|HTMLElement|customElements)\b/,
  /\b(?:fetch|eval|import|export|Worker|SharedWorker|MessageChannel|BroadcastChannel|WebTransport|RTCPeerConnection)\b/,
  /\b(?:caches|cookieStore|storage|Image|Audio|URL|Blob|FileReader|WebAssembly|XMLHttpRequest|WebSocket|EventSource)\b/,
  /\b(?:setTimeout|setInterval|requestAnimationFrame|queueMicrotask|addEventListener|dispatchEvent|async|await|Promise)\b/,
  /\b(?:__proto__|constructor|prototype|__defineGetter__|__defineSetter__|arguments|caller|__mkRegister|Proxy|Reflect)\b/,
  /\\u|<\/script/i,
].map(pattern => pattern.source).join('|'), 'i');

export const SIM_FORBIDDEN_CODE = new RegExp(
  [FORBIDDEN_CANVAS_CI_RE.source, forbiddenSim.source].join('|'), 'i',
);
export const SIM_FORBIDDEN_FUNCTION = /\bFunction\b/;

export const hasForbiddenCanvasCode = (text: string, mode?: 'sim'): boolean => {
  if (mode === 'sim') return SIM_FORBIDDEN_CODE.test(text) || SIM_FORBIDDEN_FUNCTION.test(text);
  const scrubbed = text.replace(SAFE_SVG_XMLNS_RE, ' ');
  return FORBIDDEN_CANVAS_CI_RE.test(scrubbed) || FORBIDDEN_CANVAS_CS_RE.test(scrubbed);
};

const CALC_HANDLE_RE = /^@calc_[a-zA-Z0-9_-]{1,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

export const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

export const hasKey = (v: unknown, key: string, depth = 0): boolean =>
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
          hasForbiddenCanvasCode(markup)
          || (n.script && hasForbiddenCanvasCode(n.script))
          || (n.style && hasForbiddenCanvasCode(n.style))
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
