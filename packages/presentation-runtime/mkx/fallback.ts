import { hasInline, outsideCode, stripInline } from './inline.ts';
import { rewriteMkxFences, splitMkxSegments } from './parser.ts';
import { validateMkxSource } from './validator.ts';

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

export function limitCompanionDiagrams(markdown: string) {
  if (!/`{3,}\s*mkx/i.test(markdown)) return markdown;
  let count = 0;
  return rewriteMkxFences(markdown, block => {
    if (++count <= MKX_MAX_BLOCKS && block.closed && validateMkxSource(block.source).ok) return;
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
