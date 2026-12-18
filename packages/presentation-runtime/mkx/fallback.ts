import { hasInline, outsideCode, stripInline } from './inline.ts';
import { rewriteMkxFences, scanMkx, splitMkxSegments } from './parser.ts';
import { validateMkxIllustration, validateMkxSource } from './validator.ts';

export const MKX_SYM = /<Sym\s+id\s*=\s*(["'])([\w.:-]{1,64})\1\s*>([^<>\n]*)<\/Sym\s*>/g;
export const MKX_SYM_VALUE = new RegExp(
  String.raw`<SymVal\s+id\s*=\s*(["'])([\w.:-]{1,64})\1\s+fallback\s*=\s*` +
  String.raw`(?:"([^"<>\n]*)"|'([^'<>\n]*)')\s*(?:/>|>\s*</SymVal\s*>)`, 'g',
);

// Wait for the complete inline directive before asking Markdown to render it.
// Ordinary comparisons and generic types are released as soon as the prefix differs.
export function stripPendingSymTail(text: string) {
  if (!text.includes('<')) return text;
  return outsideCode(text, (part, last) => {
    if (!last) return part;
    const start = part.lastIndexOf('<');
    if (start < 0) return part;
    const tail = part.slice(start);
    const partial = ['<SymVal', '</Sym'].some(tag => tag.startsWith(tail)) ||
      /^<\/?Sym(?:Val)?\s[^<>\n]*$/.test(tail);
    const visible = partial ? part.slice(0, start) : part;
    return visible.replace(/<Sym\s[^<>\n]*>[^<>\n]*$/, '');
  });
}

export function mkxSummary(value?: string): string | undefined {
  const text = value && stripInline(value).trim();
  if (!text || /[<>{}`]|\[\[artifact:/i.test(text)) return;
  return text;
}

export const MKX_MAX_BLOCKS = 2;

// A decorative colour outside the palette should not discard a valid model.
// Only touch parser-confirmed paint literals, never text, bindings, geometry,
// references, expressions or executable content. Recompile the whole result.
function recoverDiagramPaint(source: string, palette: readonly string[]) {
  const patches: { start: number; end: number; paint: string }[] = [];
  const reserved = new Set<string>();
  const doc = scanMkx(source, {}, (_tag, key, attr, start, end) => {
    if ((key !== 'fill' && key !== 'stroke') || typeof attr !== 'string') return;
    if (palette.includes(attr)) reserved.add(attr);
    else if (/^(?:[a-z][a-z-]{0,30}|#[0-9a-f]{3,8})$/iu.test(attr)) patches.push({ start, end, paint: attr });
  });
  if (!patches.length || !doc.complete || doc.errors.length || /<Sim\b/u.test(source)) return;
  const available = ['primary', 'accent', 'muted'].filter(token => !reserved.has(token));
  const paints = new Map<string, string>();
  let repaired = '', cursor = 0;
  for (const { start, end, paint } of patches) {
    const token = paints.get(paint) ?? available.shift();
    if (!token) return;
    paints.set(paint, token);
    repaired += source.slice(cursor, start) + JSON.stringify(token);
    cursor = end;
  }
  repaired += source.slice(cursor);
  return validateMkxIllustration(repaired).ok ? { source: repaired } : undefined;
}

// A model may revise only one failed illustration. Preserve the learner-visible
// prose, header, and fallback. Never accept a replacement for a graded prompt.
export function prepareDiagramRepair(markdown: string) {
  if (markdown.length > 4000 || !/`{3,}\s*mkx/i.test(markdown)) return;
  const parts = splitMkxSegments(markdown);
  const diagrams = parts.filter(p => p.kind === 'mkx');
  const diagram = diagrams[0];
  if (diagrams.length !== 1 || !diagram?.closed || /<(?:Sim|InputSlot)\b|\bbindSlot\s*=/u.test(diagram.source)) return;
  const validation = validateMkxIllustration(diagram.source);
  if (validation.ok) return;
  if (!validation.control && !/^(?:Unsupported mkx attribute|Invalid mkx attribute value): <[\w-]+ [\w-]+>$/u.test(validation.error)) return;
  if (splitMkxSegments(limitCompanionDiagrams(markdown)).some(p => p.kind === 'mkx')) return;
  const prefix = parts[0]?.kind === 'text' ? parts[0].text : '';
  const explanation = mkxSummary(diagram.fallback) ?? mkxSummary(diagram.title);
  const fallback = prefix + '图解暂时无法显示。' + (explanation ?? '');
  return {
    error: validation.error, fallback,
    accept(candidate: string) {
      if (candidate.length > 12_000) return fallback;
      const blocks = splitMkxSegments(limitCompanionDiagrams(candidate)).filter(part => part.kind === 'mkx');
      const revised = blocks[0];
      if (blocks.length !== 1 || !revised?.closed || /<(?:Sim|InputSlot)\b|\bbindSlot\s*=|\x60{3}/u.test(revised.source)) return fallback;
      if (/<Slider\b/u.test(diagram.source) && !/<Slider\b/u.test(revised.source)) return fallback;
      const combined = rewriteMkxFences(markdown, () => ({ source: revised.source }));
      return combined.length <= 12_000 && limitCompanionDiagrams(combined) === combined ? combined : fallback;
    },
  };
}

export function limitCompanionDiagrams(markdown: string) {
  if (!/`{3,}\s*mkx/i.test(markdown)) return markdown;
  let count = 0;
  return rewriteMkxFences(markdown, block => {
    if (++count <= MKX_MAX_BLOCKS && block.closed) {
      const result = validateMkxIllustration(block.source);
      if (result.ok) return;
      if (result.repair?.key === 'fill' || result.repair?.key === 'stroke') {
        const repaired = recoverDiagramPaint(block.source, result.repair.values);
        if (repaired) return repaired;
      }
    }
    return mkxSummary(block.fallback) ?? mkxSummary(block.title) ?? '（互动图解）';
  });
}

// Rich SymVal attributes may appear in any order. Never evaluate expressions during export.
function plainSymValue(source: string) {
  const result = validateMkxSource(source);
  const node = result.ok ? result.doc.children[0] : undefined;
  if (node?.kind !== 'element') return source;
  const { fallback, unit } = node.attrs;
  const inner = node.children.map(child => child.kind === 'text' ? child.text : '').join('');
  const value = typeof fallback === 'string' && fallback ? fallback : inner;
  return value && typeof unit === 'string' && unit ? `${value} ${unit}` : value;
}

export function stripMkxToFallback(markdown: string, options?: { preserveSymbols: boolean }): string {
  if (options?.preserveSymbols) {
    return rewriteMkxFences(markdown, block => mkxSummary(block.fallback) ?? mkxSummary(block.title) ?? '（互动图解）');
  }
  if (!hasInline(markdown) && !markdown.includes('`') && !/<Sym|\\sym/.test(markdown)) return markdown;
  return splitMkxSegments(markdown, { streaming: true }).map(segment => {
    if (segment.kind === 'text') {
      const text = stripInline(segment.text);
      if (!/<Sym|\\sym/.test(text)) return text;
      return outsideCode(text, part => part
        .replace(/<SymbolRole\b[^<>\n]*(?:>|$)/g, '')
        .replace(MKX_SYM, '$3')
        .replace(MKX_SYM_VALUE, (_, _quote, _key, a, b) => a ?? b)
        .replace(/<SymVal(?=\s)[^<>\n]*?(?:\/>|>[^<>\n]*<\/SymVal\s*>)/g, plainSymValue)
        .replace(/<\/?Sym(?:Val)?\b[^<>\n]*(?:>|$)/g, '')
        .replace(/\\sym\s*\{[\w.:-]{1,64}\}\s*(?=\{)/g, ''));
    }
    return mkxSummary(segment.fallback) ?? mkxSummary(segment.title) ?? '（互动图解）';
  }).join('');
}

/** Retired V2 placement markers have no visual or spoken content. Keep code examples opaque. */
export function stripArtifactAnchors(markdown: string) {
  if (!markdown.includes('[[')) return markdown;
  return outsideCode(markdown, (part, last) => {
    const text = part.replace(/\[\[artifact(?::[^\]\s]+)?\]\]/gi, '');
    if (!last) return text;
    const start = text.lastIndexOf('[[');
    if (start < 0 || text.includes(']]', start)) return text;
    const tail = text.slice(start + 2).toLowerCase();
    return 'artifact'.startsWith(tail) || tail.startsWith('artifact:') ? text.slice(0, start) : text;
  });
}

export function companionMarkdown(markdown: string) {
  return stripArtifactAnchors(stripMkxToFallback(markdown)).trim();
}

export function splitCompanionTurn(markdown: string, streaming = false) {
  let count = 0;
  return splitMkxSegments(stripArtifactAnchors(markdown), { streaming }).map(part => {
    if (part.kind !== 'mkx' || ++count <= MKX_MAX_BLOCKS) return part;
    return { kind: 'text' as const, text: mkxSummary(part.fallback) ?? mkxSummary(part.title) ?? '（互动图解）' };
  });
}
