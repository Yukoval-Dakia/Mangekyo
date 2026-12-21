import type { InlineNode, SymRoleTone } from '@mangekyo/contracts/presentation';
import { mapDollarMath, scanDollar } from './dollar-math.ts';

// Keep multi-backtick spans, tilde fences and unfinished streaming examples opaque.
export function outsideCode(source: string, transform: (part: string, last: boolean) => string,
  code: (part: string) => string = part => part, mkx = false,
) {
  const marker = /^[ \t]*(`{3,}|~{3,})[^\n]*|^ {4}[^\n]*|^\t[^\n]*|`+/gm;
  let start = 0;
  let result = '';
  for (let match; (match = marker.exec(source));) {
    const fence = match[1];
    if (mkx && !fence && !match[0].startsWith('`')) {
      marker.lastIndex = match.index + 1;
      continue;
    }
    if (fence) {
      const close = new RegExp('^[ \\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*\\r?$', 'gm');
      close.lastIndex = marker.lastIndex;
      marker.lastIndex = close.exec(source) ? close.lastIndex : source.length;
    } else if (match[0].startsWith('`')) {
      const end = new RegExp('(?<!`)' + match[0] + '(?!`)', 'g');
      end.lastIndex = marker.lastIndex;
      marker.lastIndex = end.exec(source) ? end.lastIndex : source.length;
    }
    result += transform(source.slice(start, match.index), false) + code(source.slice(match.index, marker.lastIndex));
    start = marker.lastIndex;
  }
  return result + transform(source.slice(start), true);
}

const OPAQUE_TEX_CMD_RE = new RegExp(
  '^\\\\(text|textrm|textbf|textit|operatorname|mathrm|mathbf|mathit|mathsf|mathtt|mathbb|mathcal|' +
  'begin|end|ce|label|ref|htmlClass|htmlId|htmlData|sym|color|textcolor)\\*?(?:\\s*\\[[^\\]]*\\])?\\s*\\{',
);

function scanBraced(source: string, openBrace: number): { end: number; closed: boolean } {
  let depth = 1;
  let i = openBrace + 1;
  while (i < source.length && depth > 0) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === '{') depth++;
    else if (source[i] === '}') depth--;
    i++;
  }
  return { end: Math.min(i, source.length), closed: depth === 0 };
}

function matchesSymbolAt(source: string, index: number, body: string): boolean {
  if (!source.startsWith(body, index)) return false;
  const prev = index > 0 ? source[index - 1]! : '';
  const next = source[index + body.length] ?? '';
  if (body.startsWith('\\')) {
    if (prev === '_') return false;
  } else if (/[A-Za-z_\\]/.test(prev)) {
    return false;
  }
  if (/[A-Za-z0-9_]/.test(body[body.length - 1]!) && /[A-Za-z0-9_]/.test(next)) return false;
  return true;
}

// Both the renderer and the static receipt must consume the entire symbol
// annotation. Only the renderer can resolve live values or attach symbol keys.
export function projectMkxFormula(
  expr: string, syms: Readonly<Record<string, string>>, interpolate: (expr: string) => string | undefined,
  annotate?: (key: string, tex: string) => string,
) {
  const symbols = Object.entries(syms)
    .map(([key, tex]) => [key, tex.replace(/\\\\(?=[A-Za-z])/g, '\\')] as const)
    .filter(([, tex]) => tex.length)
    .sort((a, b) => b[1].length - a[1].length);
  // Scan once so a short symbol never rewrites another symbol's generated markup or TeX command.
  const source = expr.replace(/\\\\(?=[A-Za-z])/g, '\\').replace(/[\r\n]+/g, ' ');
  let result = '';
  let i = 0;
  while (i < source.length) {
    const tail = source.slice(i);
    const macro = /^\\sym\s*\{([^{}]*)\}\s*\{/.exec(tail);
    if (macro) {
      const start = i + macro[0].length;
      const { end, closed } = scanBraced(source, start - 1);
      const body = source.slice(start, closed ? end - 1 : end);
      result += annotate ? annotate(macro[1]!, body) : body;
      i = end;
      continue;
    }
    const dynamic = /^\{\{([^{}]+)\}\}/.exec(tail) ??
      (/[=+\-*/]/.test(source[i - 1] ?? '') ? /^\{([^{}]+)\}/.exec(tail) : null);
    const value = dynamic && interpolate(dynamic[1]!);
    if (dynamic && value != null) {
      result += value;
      i += dynamic[0].length;
      continue;
    }
    const opaque = OPAQUE_TEX_CMD_RE.exec(tail);
    if (opaque) {
      let { end } = scanBraced(source, i + opaque[0].length - 1);
      if (opaque[1] === 'htmlData') {
        const second = /^\s*\{/.exec(source.slice(end));
        if (second) end = scanBraced(source, end + second[0].length - 1).end;
      }
      const token = source.slice(i, end);
      const exact = symbols.find(([, body]) => body === token);
      result += exact ? (annotate ? annotate(exact[0], exact[1]) : exact[1]) : token;
      i = end;
      continue;
    }
    const symbol = symbols.find(([, body]) => matchesSymbolAt(source, i, body));
    if (symbol) {
      result += annotate ? annotate(symbol[0], symbol[1]) : symbol[1];
      i += symbol[1].length;
      continue;
    }
    const token = /^\\(?:[A-Za-z]+|.)/.exec(tail)?.[0] ?? source[i]!;
    result += token;
    i += token.length;
  }
  return result;
}

export function isSymRoleTone(value: unknown): value is SymRoleTone {
  return value === 'primary' || value === 'accent' || value === 'warn';
}

export function hasInline(source: string, streaming = false) {
  return /:(?:mark|ink|note)\[/.test(source) || (streaming && /:(?:m(?:a(?:rk?)?)?|i(?:nk?)?|n(?:o(?:te?)?)?)?$/.test(source));
}

// Scan paired delimiters once, including nested links. Never expand a directive inside another one.
function closePair(source: string, open: number, left: string, right: string, mkx?: { streaming: boolean }) {
  let depth = 1;
  let i = open + 1;
  for (; i < source.length && source[i] !== '\n'; i++) {
    // Raw MKX may contain comparisons inside math. The Markdown scan already masks equations.
    if (mkx) {
      if (source[i] === '<' || source[i] === '>') return open;
      if (source[i] === '$') {
        i = scanDollar(source, i, mkx.streaming).end - 1;
        continue;
      }
    }
    if (source[i] === left) depth++;
    if (source[i] === right && !--depth) break;
  }
  return i;
}

function plainLabel(text: string) {
  return text.replace(/:(?:mark|ink|note)\[|\](?:\{[^{}\n]*\})?/g, '');
}

// Keep directive attributes in a single mkx text node. Ordinary {expressions} still go through the math validator.
export function inlineEnd(source: string, start: number, streaming = false) {
  const opening = /:(mark|ink|note)\[/y;
  opening.lastIndex = start;
  if (!opening.test(source)) return start;
  const close = closePair(source, opening.lastIndex - 1, '[', ']', { streaming });
  if (close === opening.lastIndex - 1) return start;
  if (source[close] !== ']') return close;
  if (source[close + 1] !== '{') return close + 1;
  const end = closePair(source, close + 1, '{', '}', { streaming });
  if (end === close + 1) return start;
  return end + Number(source[end] === '}');
}

export function parseInline(source: string, { streaming = false, mkx = false, fallback = false } = {},
  count = { marks: 0, notes: 0 },
): InlineNode[] {
  if (!hasInline(source, streaming)) return [{ kind: 'text', text: source }];
  const nodes: InlineNode[] = [];
  // Preserve UTF-16 offsets so opaque code can be copied verbatim, even inside links or quotes.
  const prose = outsideCode(source, part => part, code => code.replace(/[^\n]/g, '\0'), mkx);
  const scan = mapDollarMath(prose, part => part, part => '~'.repeat(part.length), streaming).join('');
  const tokens = new RegExp([
    /^ {0,3}>[^\n]*|^ {0,3}\[[^\]\n]+\]:[^\n]*/.source,
    /\n[ \t\r]*\n|\\[$:]|\\[[(]|\[|:(mark|ink|note)\[|:[a-z]*$|https?:\/\/[^\s<>]+/.source,
  ].join('|'), 'gm');
  let start = 0;
  function flush(end: number) {
    if (end > start) nodes.push({ kind: 'text', text: source.slice(start, end) });
  }
  const callout = fallback && /^>\s*\[!(?:example|check|pitfall|intuition)\]/im.test(scan);
  for (let match; (match = tokens.exec(scan));) {
    const [token, tag] = match;
    const at = match.index;
    if (callout && token.trimStart().startsWith('>')) {
      tokens.lastIndex = at + token.indexOf('>') + 1;
      continue;
    }
    if (token === '[') {
      let end = closePair(scan, at, '[', ']');
      if (scan[end + 1] === '(') end = closePair(scan, end + 1, '(', ')');
      tokens.lastIndex = end + 1;
      continue;
    }
    if (token === '\\[' || token === '\\(') {
      const close = token === '\\[' ? '\\]' : '\\)';
      const end = scan.indexOf(close, tokens.lastIndex);
      if (end < 0) break;
      tokens.lastIndex = end + close.length;
      continue;
    }
    if (!tag) {
      if (token.startsWith('\n')) count.marks = 0;
      if (streaming && token.startsWith(':') && at + token.length === scan.length && hasInline(token, true)) {
        flush(at);
        return nodes;
      }
      continue;
    }
    const body = tokens.lastIndex;
    const close = closePair(scan, body - 1, '[', ']');
    const label = source.slice(body, close);
    const attrs = scan[close + 1] === '{' && scan[close] === ']';
    const last = attrs ? closePair(scan, close + 1, '{', '}') : close;
    const complete = scan[close] === ']' && (attrs ? scan[last] === '}' : tag === 'note');
    const end = Math.min(scan.length, last + Number(scan[last] === (attrs ? '}' : ']')));
    flush(at);
    if (!complete && streaming && end === scan.length) return nodes;
    const attr = attrs ? scan.slice(close + 2, last) : '';
    const plain = complete && label.trim() && !/[\0\r\n<>[\]{}`$]|https?:\/\/|href\s*=/i.test(scan.slice(body, close));
    const kind = /^kind=(key|condition|trap)$/.exec(attr)?.[1];
    const tone = /^tone=(\w+)$/.exec(attr)?.[1];
    if (plain && tag === 'mark' && (kind === 'key' || kind === 'condition' || kind === 'trap')) {
      if (count.marks < 2 && [...label].length <= 14) {
        count.marks++;
        nodes.push({ kind: 'mark', highlight: kind, text: label });
      } else {
        nodes.push({ kind: 'strong', text: label });
      }
    } else if (plain && tag === 'ink' && isSymRoleTone(tone) && [...label].length <= 64) {
      nodes.push({ kind: 'ink', tone, text: label });
    } else if (plain && tag === 'note' && !attrs && [...label].length <= 120) {
      nodes.push({ kind: 'note', number: ++count.notes, text: label });
    } else {
      nodes.push({ kind: 'literal', text: source.slice(at, end), fallback: plainLabel(label) });
    }
    start = tokens.lastIndex = end;
  }
  flush(source.length);
  return nodes;
}

export function stripInline(text: string, mkx = false): string {
  if (!hasInline(text)) return text;
  return parseInline(text, { fallback: true, mkx })
    .map(n => n.kind === 'literal' ? n.fallback : n.kind === 'note' ? '（' + n.text + '）' : n.text).join('');
}
