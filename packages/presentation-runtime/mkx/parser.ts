import { trimIncompleteSvgPath } from './svg-path.ts';
import { type MkxError, sanitizeSymKey, validateMkxDocument } from './validator.ts';

export interface MkxExpression {
  readonly kind: 'expression';
  readonly source: string;
}

export type MkxAttribute = string | true | MkxExpression;
export type MkxNode =
  | { readonly kind: 'text'; readonly value: string }
  | MkxExpression
  | MkxElement;

export interface MkxElement {
  readonly kind: 'element';
  readonly name: string;
  readonly attributes: Readonly<Record<string, MkxAttribute>>;
  readonly children: readonly MkxNode[];
  readonly closed: boolean;
  readonly script?: string;
}

export interface MkxDocument {
  readonly children: readonly MkxNode[];
}

export type MkxSegment =
  | { readonly kind: 'markdown'; readonly markdown: string }
  | {
    readonly kind: 'mkx';
    readonly id: string | null;
    readonly title: string | null;
    readonly fallback: string;
    readonly closed: boolean;
    readonly document: MkxDocument | null;
    readonly error: MkxError | null;
  };

interface MkxFence {
  readonly start: number;
  readonly end: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly info: string;
  readonly closed: boolean;
  readonly pending: boolean;
  readonly quoteDepth: number;
}

const DEFAULT_FALLBACK = '此处有一幅交互图解。';
const MAX_BLOCK_BYTES = 16_384;
const MAX_TAG_DEPTH = 64;
const PENDING = Symbol('incomplete mkx');
const INVALID = Symbol('invalid mkx');
const TAG = /[A-Za-z][A-Za-z0-9]*/y;
const ATTRIBUTE = /[A-Za-z_][A-Za-z0-9_:-]*/y;
const PATH_CHARS = /^[MLHVCSQTAZmlhvcsqtazEe0-9,.+\- \t\r\n]*$/;
const HTML_CONTROL = /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069<>`{}]/u;
const MARKDOWN_SUMMARY_SYNTAX = /\[[^\]]*\]\s*[[(]|^(?:#{1,6}\s|[-+*]\s|\d+[.)]\s)|\\/;

type MutableElement = Omit<MkxElement, 'closed' | 'children' | 'script'> & {
  closed: boolean;
  children: MkxNode[];
  script?: string;
};

function readQuoted(source: string, start: number): { value: string; end: number } {
  const quote = source[start];
  if (quote !== '"' && quote !== "'") throw INVALID;
  let value = '';
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i]!;
    if (char === quote) return { value, end: i + 1 };
    const next = source[i + 1];
    if (char === '\\' && (next === quote || next === '\\')) {
      value += next;
      i++;
    } else {
      value += char;
    }
  }
  throw PENDING;
}

function readHeader(info: string): {
  id: string | null;
  title: string | null;
  fallback: string;
  error: MkxError | null;
} {
  const fields: Record<string, string> = Object.create(null);
  const field = /\s+([A-Za-z]+)\s*=\s*/y;
  let cursor = 0;
  let error: MkxError | null = null;
  // Remove the language token and retain only complete, uniquely named quoted fields.
  const source = info.slice(3).trimEnd();
  while (cursor < source.length) {
    field.lastIndex = cursor;
    const match = field.exec(source);
    const name = match?.[1];
    if (!name || !['id', 'title', 'fallback'].includes(name) || Object.hasOwn(fields, name)) {
      if (name === 'fallback') delete fields.fallback;
      error = 'invalid-header';
      break;
    }
    try {
      const fieldValue = readQuoted(source, field.lastIndex);
      fields[name] = fieldValue.value.trim();
      cursor = fieldValue.end;
    } catch (reason) {
      if (reason !== PENDING && reason !== INVALID) throw reason;
      error = 'invalid-header';
      break;
    }
  }
  const id = sanitizeSymKey(fields.id);
  const title = safeSummary(fields.title);
  const fallback = safeSummary(fields.fallback) ?? DEFAULT_FALLBACK;
  if ((fields.id !== undefined && !id) || (fields.title !== undefined && !title)) error = 'invalid-header';
  return { id, title, fallback, error };
}

function safeSummary(value: string | undefined): string | null {
  if (!value || HTML_CONTROL.test(value) || MARKDOWN_SUMMARY_SYNTAX.test(value)) return null;
  if (/&(?:#|lt;|gt;|lbrace;|rbrace;|grave;)/i.test(value)) return null;
  if (new TextEncoder().encode(value).byteLength > MAX_BLOCK_BYTES) return null;
  return value;
}

function withoutQuotePrefix(line: string, maxDepth = Infinity): { content: string; depth: number } {
  let offset = 0;
  let depth = 0;
  const prefix = / {0,3}>[ \t]?/y;
  while (depth < maxDepth) {
    prefix.lastIndex = offset;
    if (!prefix.test(line)) break;
    offset = prefix.lastIndex;
    depth++;
  }
  return { content: line.slice(offset), depth };
}

/** Internal fence scanner shared with the plain-text fallback. Offsets refer to the original Markdown. */
export function* scanMkxFences(markdown: string, streaming: boolean): Generator<MkxFence> {
  const fencePattern = /^([ \t]*(?:[-+*][ \t]+|\d{1,9}[.)][ \t]+)?)(`{3,}|~{3,})([^\r\n]*)\r?(?:\n|$)/;
  let active: {
    marker: string;
    from: number;
    bodyStart: number;
    info: string;
    mkx: boolean;
    quoteDepth: number;
    indent: number;
  } | null = null;
  let previousLine: { start: number; content: string } | null = null;
  for (const match of markdown.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const start = match.index;
    const end = start + match[0].length;
    const line = withoutQuotePrefix(match[0]);
    if (active && line.depth < active.quoteDepth) {
      if (active.mkx) {
        yield {
          start: active.from, end: start, info: active.info, bodyStart: active.bodyStart, bodyEnd: start,
          closed: false, pending: false, quoteDepth: active.quoteDepth,
        };
      }
      active = null;
    }
    if (active) {
      const closer = withoutQuotePrefix(match[0], active.quoteDepth).content.match(/^([ \t]*)(`{3,}|~{3,})\s*$/);
      const marker = closer?.[2];
      const closes = marker && closer[1]!.length <= active.indent
        && marker[0] === active.marker[0] && marker.length >= active.marker.length;
      if (closes) {
        if (active.mkx) {
          yield {
            start: active.from, end, info: active.info, bodyStart: active.bodyStart, bodyEnd: start,
            closed: true, pending: false, quoteDepth: active.quoteDepth,
          };
        }
        active = null;
      } else {
        previousLine = { start, content: line.content };
      }
      continue;
    }
    const fence = fencePattern.exec(line.content);
    const openTail = streaming && end === markdown.length && !match[0].endsWith('\n');
    const marker = fence?.[2];
    const info = fence?.[3]?.trimStart() ?? '';
    if (openTail && (/^(?:m|mk)$/i.test(info) || /^[ \t]*(?:`+|~+)[ \t]*$/.test(line.content))) {
      yield {
        start, end, info: '', bodyStart: end, bodyEnd: end, closed: false, pending: true, quoteDepth: line.depth,
      };
      continue;
    }
    if (!fence || !marker) continue;
    const mkx = /^mkx\b/i.test(info);
    if (!mkx && marker[0] === '`' && info.includes('`')) continue;
    const prefix = fence[1]!;
    const indent = /\S/.test(prefix) || prefix.length > 3 ? prefix.length + 3 : 3;
    active = { marker, from: start, bodyStart: end, info, mkx, quoteDepth: line.depth, indent };
    previousLine = null;
  }
  if (active?.mkx) {
    let bodyEnd = markdown.length;
    if (previousLine && !previousLine.content.endsWith('\n')) {
      const fragment = previousLine.content.trim();
      if (fragment && active.marker.startsWith(fragment)) bodyEnd = previousLine.start;
    }
    yield {
      start: active.from, end: markdown.length, info: active.info, bodyStart: active.bodyStart, bodyEnd,
      closed: false, pending: false, quoteDepth: active.quoteDepth,
    };
  }
}

function parseBody(source: string, streaming: boolean): MkxDocument {
  let cursor = 0;
  const children: MkxNode[] = [];
  const stack: MutableElement[] = [];

  function consume(text: string): boolean {
    if (!source.startsWith(text, cursor)) return false;
    cursor += text.length;
    return true;
  }

  function space(): void {
    while (/\s/.test(source[cursor] ?? '')) cursor++;
  }

  function name(pattern: RegExp): string {
    pattern.lastIndex = cursor;
    const result = pattern.exec(source)?.[0];
    if (!result) throw cursor === source.length ? PENDING : INVALID;
    cursor = pattern.lastIndex;
    return result;
  }

  function expression(): MkxExpression {
    const start = cursor;
    let depth = 1;
    while (cursor < source.length) {
      const char = source[cursor++]!;
      if (char === '"' || char === "'") {
        cursor = readQuoted(source, cursor - 1).end;
      } else if (char === '{') {
        if (++depth > MAX_TAG_DEPTH) throw INVALID;
      } else if (char === '}' && --depth === 0) {
        return { kind: 'expression', source: source.slice(start, cursor - 1).trim() };
      }
    }
    throw PENDING;
  }

  function attributeValue(): MkxAttribute {
    if (consume('{')) return expression();
    const field = readQuoted(source, cursor);
    cursor = field.end;
    return field.value;
  }

  function add(node: MkxNode): void {
    (stack.at(-1)?.children ?? children).push(node);
  }

  function open(): void {
    const tag = name(TAG);
    const attributes: Record<string, MkxAttribute> = Object.create(null);
    const node: MutableElement = { kind: 'element', name: tag, attributes, children: [], closed: false };
    while (cursor < source.length) {
      const before = cursor;
      space();
      const closed = consume('/>');
      if (closed || consume('>')) {
        node.closed = closed;
        add(node);
        if (!closed) stack.push(node);
        return;
      }
      if (cursor === source.length || source.slice(cursor) === '/') throw PENDING;
      if (before === cursor) throw INVALID;
      const key = name(ATTRIBUTE);
      if (Object.hasOwn(attributes, key)) throw INVALID;
      const afterName = cursor;
      space();
      if (consume('=')) {
        space();
        if (cursor === source.length) throw PENDING;
        try {
          const value = attributeValue();
          attributes[key] = streaming && tag === 'Path' && key === 'd' && typeof value === 'string' && PATH_CHARS.test(value)
            ? trimIncompleteSvgPath(value)
            : value;
        } catch (reason) {
          if (reason === PENDING && streaming && tag === 'Path' && key === 'd' && /["']/.test(source[cursor] ?? '')) {
            const value = source.slice(cursor + 1);
            if (PATH_CHARS.test(value)) {
              attributes.d = trimIncompleteSvgPath(value, { openNumber: true });
              if (attributes.d) add(node);
            }
          }
          throw reason;
        }
      } else {
        attributes[key] = true;
        cursor = afterName;
      }
    }
    throw PENDING;
  }

  function close(): void {
    const tag = name(TAG);
    space();
    if (!consume('>')) throw cursor === source.length ? PENDING : INVALID;
    const node = stack.pop();
    if (node?.name !== tag) throw INVALID;
    node.closed = true;
  }

  while (cursor < source.length) {
    const parent = stack.at(-1);
    try {
      if (parent?.name === 'Sim') {
        const closeAt = source.indexOf('</Sim>', cursor);
        if (closeAt < 0) throw PENDING;
        parent.script = source.slice(cursor, closeAt);
        cursor = closeAt + 6;
        parent.closed = true;
        stack.pop();
      } else if (consume('</')) {
        close();
      } else if (consume('<')) {
        if (stack.length === MAX_TAG_DEPTH) throw INVALID;
        open();
      } else if (consume('{')) {
        add(expression());
      } else {
        const start = cursor;
        while (cursor < source.length && source[cursor] !== '<' && source[cursor] !== '{') cursor++;
        const value = source.slice(start, cursor);
        if (parent || value.trim()) add({ kind: 'text', value });
      }
    } catch (reason) {
      if (reason === PENDING && streaming) break;
      throw reason;
    }
  }
  if (stack.length && !streaming) throw INVALID;
  return { children };
}

function readBlock(markdown: string, fence: MkxFence, streaming: boolean): MkxSegment {
  const base = { kind: 'mkx' as const, closed: fence.closed };
  const header = readHeader(fence.info.slice(0, MAX_BLOCK_BYTES));
  const oversized = fence.end - fence.start > MAX_BLOCK_BYTES
    || new TextEncoder().encode(markdown.slice(fence.start, fence.end)).byteLength > MAX_BLOCK_BYTES;
  if (oversized) return { ...base, ...header, document: null, error: 'block-too-large' };
  if (header.error) return { ...base, ...header, document: null };
  if (fence.pending) return { ...base, ...header, fallback: '', document: null };
  if (!fence.closed && !streaming) return { ...base, ...header, document: null, error: 'incomplete-block' };

  const body = markdown.slice(fence.bodyStart, fence.bodyEnd);
  const source = fence.quoteDepth
    ? body.split('\n').map(line => withoutQuotePrefix(line, fence.quoteDepth).content).join('\n')
    : body;
  try {
    const document = parseBody(source, streaming && !fence.closed);
    const error = validateMkxDocument(document);
    return { ...base, ...header, document: error ? null : document, error };
  } catch (reason) {
    if (reason !== PENDING && reason !== INVALID) throw reason;
    return { ...base, ...header, document: null, error: 'invalid-syntax' };
  }
}

export function splitMkxSegments(
  markdown: string,
  { streaming = false }: { readonly streaming?: boolean } = {},
): MkxSegment[] {
  const segments: MkxSegment[] = [];
  let cursor = 0;
  for (const fence of scanMkxFences(markdown, streaming)) {
    if (cursor < fence.start) segments.push({ kind: 'markdown', markdown: markdown.slice(cursor, fence.start) });
    segments.push(readBlock(markdown, fence, streaming));
    cursor = fence.end;
  }
  if (cursor < markdown.length) segments.push({ kind: 'markdown', markdown: markdown.slice(cursor) });
  return segments;
}

export function readMkxFallback(fence: MkxFence): string {
  return fence.pending ? '' : readHeader(fence.info.slice(0, MAX_BLOCK_BYTES)).fallback;
}
