import type { MkxSlot } from './assessment.ts';
import { inlineEnd } from './inline.ts';
import { scanDollar } from './dollar-math.ts';
import { sanitizeStreamingSvgPath } from './svg-path.ts';

export interface MkxOptions {
  streaming?: boolean;
  mode?: 'presentation' | 'prompt' | 'assessment';
  declaredSlots?: readonly MkxSlot[];
}

export type MkxSegment =
  | { kind: 'text'; text: string }
  | { kind: 'mkx'; id?: string; title?: string; fallback?: string; source: string; closed: boolean };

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
  children: MkxNode[];
  complete: boolean;
  errors: string[];
}

export const MKX_MAX_BYTES = 16 * 1024;
export const MKX_SYM_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
export function exceedsMkxBudget(source: string, mode?: MkxOptions['mode']): boolean {
  const limit = mode === 'prompt' ? 8 * 1024 : MKX_MAX_BYTES;
  return source.length > limit || new TextEncoder().encode(source).length > limit;
}

function readHeader(header: string) {
  const fields: { id?: string; title?: string; fallback?: string } = {};
  const pair = /\s+([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/y;
  let match;
  while ((match = pair.exec(header))) {
    const key = match[1];
    if (key === 'id' || key === 'title' || key === 'fallback') {
      fields[key] = (match[2] ?? match[3]!).replace(/\\(["'\\])/g, '$1');
    }
  }
  return fields;
}

/** Pass the accumulated Markdown prefix on each update. Only text segments are Markdown. */
export function splitMkxSegments(markdown: string, { streaming = false }: MkxOptions = {}): MkxSegment[] {
  return scanMarkdown(markdown, streaming);
}

type Block = Extract<MkxSegment, { kind: 'mkx' }>;

export function rewriteMkxFences(markdown: string, replace: (block: Block) => string | undefined) {
  let result = '';
  let cursor = 0;
  scanMarkdown(markdown, false, (block, start, end) => {
    const text = replace(block);
    if (text === undefined) return;
    result += markdown.slice(cursor, start) + text;
    cursor = end;
  });
  return result + markdown.slice(cursor);
}

function scanMarkdown(markdown: string, streaming: boolean, visit?: (block: Block, start: number, end: number) => void) {
  const segments: MkxSegment[] = [];
  let openingStart = 0;
  function emit(block: Block, end: number) {
    visit?.(block, openingStart, end);
    segments.push(block);
  }
  let textStart = 0;
  let fence: { marker: string; start: number; header?: string } | undefined;
  function flushText(end: number) {
    if (end > textStart) segments.push({ kind: 'text', text: markdown.slice(textStart, end) });
  }

  for (const line of markdown.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    const content = line[0].replace(/[\r\n]+$/, '');
    const trimmed = content.trimStart();
    const end = line.index + line[0].length;
    if (fence) {
      const close = trimmed.trimEnd();
      if (close.startsWith(fence.marker) && /^(?:`+|~+)$/.test(close)) {
        if (fence.header !== undefined) {
          const source = markdown.slice(fence.start, line.index);
          emit({ kind: 'mkx', ...readHeader(fence.header), source, closed: true }, line.index + content.length);
          textStart = line.index + content.length;
        }
        fence = undefined;
      }
      continue;
    }
    const opening = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    const pending = streaming && end === markdown.length && content === line[0] && /^(?:`{1,2}|`{3,}\s*(?:m|mk)?)$/.test(trimmed);
    if (pending) {
      flushText(line.index);
      return segments;
    }
    if (!opening) continue;
    const info = opening[2]!.trimStart();
    fence = { marker: opening[1]!, start: end };
    if (fence.marker.startsWith('`') && /^mkx(?:\s|$)/i.test(info)) {
      flushText(line.index);
      openingStart = line.index;
      fence.header = info.slice(3);
    }
  }
  if (fence?.header !== undefined) {
    const source = markdown.slice(fence.start).replace(/(^|[\r\n])[ \t]*`{1,2}$/, '$1');
    emit({ kind: 'mkx', ...readHeader(fence.header), source, closed: false }, markdown.length);
  } else {
    flushText(markdown.length);
  }
  return segments;
}

// Scan quotes and balanced braces without interpreting the enclosed code.
function delimitedEnd(source: string, start: number): number {
  let quote = source[start] === '{' ? '' : source[start];
  let depth = quote ? 0 : 1;
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) {
        if (!depth) return i;
        quote = '';
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}' && --depth === 0) {
      return i;
    }
  }
  return -1;
}

export function parseMkx(source: string, { streaming = false, mode }: MkxOptions = {}): MkxDocument {
  const doc: MkxDocument = { children: [], complete: false, errors: [] };
  const stack: MkxElement[] = [];
  let pos = 0;
  function stop(message: string, incomplete = false) {
    if (!streaming || !incomplete) doc.errors.push(message);
    return doc;
  }
  if (exceedsMkxBudget(source, mode)) return stop(mode === 'prompt' ? 'mkx exceeds 8 KiB' : 'mkx exceeds 16 KiB');

  function skipSpace() {
    while (pos < source.length && /\s/.test(source[pos]!)) pos++;
  }
  function name() {
    const pattern = /[A-Za-z_][\w:.-]*/y;
    pattern.lastIndex = pos;
    const token = pattern.exec(source)?.[0];
    if (token) pos += token.length;
    return token;
  }
  function value(): MkxAttribute | undefined {
    const ch = source[pos];
    if (ch !== '"' && ch !== "'" && ch !== '{') return;
    const end = delimitedEnd(source, pos);
    if (end < 0) {
      pos = source.length;
      return;
    }
    const inner = source.slice(pos + 1, end);
    pos = end + 1;
    return ch === '{' ? { kind: 'expr', expr: inner } : inner.replace(/\\(["'])/g, '$1');
  }

  while (pos < source.length) {
    const parent = stack.at(-1);
    const children = parent?.children ?? doc.children;
    if (parent?.tag === 'Sim') {
      const end = source.indexOf('</Sim>', pos);
      if (end < 0) return stop('Unclosed Sim', true);
      parent.raw = source.slice(pos, end);
      parent.closed = true;
      stack.pop();
      pos = end + 6;
      continue;
    }
    if (source[pos] === '{') {
      const expr = value();
      if (typeof expr !== 'object') return stop('Unclosed interpolation', true);
      children.push(expr);
      continue;
    }
    if (source[pos] !== '<') {
      const start = pos;
      while (pos < source.length && source[pos] !== '<' && source[pos] !== '{') {
        if (source[pos] === '$') {
          pos = scanDollar(source, pos, streaming).end;
          continue;
        }
        if (source[pos] === ':') {
          const end = inlineEnd(source, pos, streaming);
          if (end > pos) {
            pos = end;
            continue;
          }
        }
        pos++;
      }
      children.push({ kind: 'text', text: source.slice(start, pos) });
      continue;
    }

    pos++;
    const closing = source[pos] === '/';
    if (closing) pos++;
    const tag = name();
    if (!tag) return stop('Expected tag name', pos === source.length);
    skipSpace();
    if (closing) {
      if (pos === source.length) return stop('Unclosed end tag', true);
      if (source[pos] !== '>' || tag !== parent?.tag) return stop('Mismatched end tag');
      parent.closed = true;
      stack.pop();
      pos++;
      continue;
    }

    const attrs: Record<string, MkxAttribute> = Object.create(null);
    const stopTag = (message: string) => {
      // Path is the only previewable incomplete tag. Publish only validated geometry.
      if (streaming && pos === source.length && tag === 'Path' && stack.length < 64 && typeof attrs.d === 'string') {
        const d = sanitizeStreamingSvgPath(attrs.d, { streaming });
        if (d) children.push({ kind: 'element', tag, attrs: { ...attrs, d }, children: [], closed: false });
      }
      return stop(message, pos === source.length);
    };
    while (pos < source.length && source[pos] !== '>' && source[pos] !== '/') {
      if (!/\s/.test(source[pos - 1]!)) return stop('Missing attribute separator');
      const key = name();
      if (!key || Object.hasOwn(attrs, key)) return stop('Invalid or duplicate attribute');
      skipSpace();
      if (source[pos] === '=') {
        pos++;
        skipSpace();
        const start = pos;
        const attr = value();
        if (attr === undefined) {
          const quoted = source[start] === '"' || source[start] === "'";
          if (key === 'd' && quoted) attrs.d = source.slice(start + 1);
          return stopTag('Invalid attribute value');
        }
        attrs[key] = attr;
        skipSpace();
      } else {
        attrs[key] = true;
      }
    }
    const closed = source[pos] === '/';
    if (closed) pos++;
    if (source[pos] !== '>') return stopTag('Unclosed tag');
    pos++;
    if (stack.length >= 64) return stop('Excessive nesting');
    const element: MkxElement = { kind: 'element', tag, attrs, children: [], closed };
    if (closed) element.selfClosing = true;
    children.push(element);
    if (!closed) stack.push(element);
  }
  if (stack.length) return stop('Unclosed element', true);
  doc.complete = true;
  return doc;
}
