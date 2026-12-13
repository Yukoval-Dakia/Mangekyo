import { rewriteMkxFences, splitMkxSegments } from './parser.ts';
import { validateMkxSource } from './validator.ts';

export const MKX_SYM = /<Sym\s+id\s*=\s*(["'])([\w.:-]{1,64})\1\s*>([^<>\n]*)<\/Sym\s*>/g;
export const MKX_SYM_VALUE = new RegExp(
  String.raw`<SymVal\s+id\s*=\s*(["'])([\w.:-]{1,64})\1\s+fallback\s*=\s*` +
  String.raw`(?:"([^"<>\n]*)"|'([^'<>\n]*)')\s*(?:/>|>\s*</SymVal\s*>)`, 'g',
);

// Keep multi-backtick spans, tilde fences and unfinished streaming examples opaque.
export function outsideCode(source: string, transform: (part: string, last: boolean) => string) {
  const marker = /^[ \t]*(`{3,}|~{3,})[^\n]*|^ {4}[^\n]*|^\t[^\n]*|`+/gm;
  let start = 0;
  let result = '';
  for (let match; (match = marker.exec(source));) {
    const fence = match[1];
    if (fence) {
      const close = new RegExp('^[ \\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*\\r?$', 'gm');
      close.lastIndex = marker.lastIndex;
      marker.lastIndex = close.exec(source) ? close.lastIndex : source.length;
    } else if (match[0].startsWith('`')) {
      const end = new RegExp('(?<!`)' + match[0] + '(?!`)', 'g');
      end.lastIndex = marker.lastIndex;
      marker.lastIndex = end.exec(source) ? end.lastIndex : source.length;
    }
    result += transform(source.slice(start, match.index), false) + source.slice(match.index, marker.lastIndex);
    start = marker.lastIndex;
  }
  return result + transform(source.slice(start), true);
}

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
  const text = value?.trim();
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
  if (!markdown.includes('`') && !markdown.includes('<Sym') && !markdown.includes('\\sym')) return markdown;
  return splitMkxSegments(markdown, { streaming: true }).map(segment => {
    if (segment.kind === 'text') {
      if (!/<Sym|\\sym/.test(segment.text)) return segment.text;
      return outsideCode(segment.text, part => part
        .replace(MKX_SYM, '$3')
        .replace(MKX_SYM_VALUE, (_, _quote, _key, a, b) => a ?? b)
        .replace(/<SymVal(?=\s)[^<>\n]*?(?:\/>|>[^<>\n]*<\/SymVal\s*>)/g, plainSymValue)
        .replace(/<\/?Sym(?:Val)?\b[^<>\n]*(?:>|$)/g, '')
        .replace(/\\sym\s*\{[\w.:-]{1,64}\}\s*(?=\{)/g, ''));
    }
    return mkxSummary(segment.fallback) ?? mkxSummary(segment.title) ?? '（互动图解）';
  }).join('');
}
