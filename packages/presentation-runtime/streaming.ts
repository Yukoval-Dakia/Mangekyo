// Incremental partial-JSON streaming preview extractor for GenUI artifacts.
import {
  isRecord,
  type ArtifactPreset,
  type ArtifactVisualMode,
  type InteractiveArtifactV2,
  type InteractiveNodeV2,
  type InteractiveSectionV2,
  type PredictGateSpec,
} from '@mangekyo/contracts/presentation';
import { hasForbiddenCanvasCode, hasKey, nonEmpty, V2_NODE_KINDS } from './normalize.ts';

const VALID_JSON_ATOM_RE = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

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
      (typeof next.script === 'string' && hasForbiddenCanvasCode(next.script))
      || (typeof next.style === 'string' && hasForbiddenCanvasCode(next.style))
    ) {
      return undefined;
    }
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
