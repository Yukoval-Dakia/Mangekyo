/**
 * Pure block-splitting & streaming markdown auto-closure ("remend") helpers.
 * Zero React/DOM dependencies so unit tests and streaming renderers share one source of truth.
 */

import { dollarMathPattern, mapDollarMath } from '@mangekyo/presentation-runtime/mkx';

const ODD_TEX_CMD = /(?<!\\)(?:\\\\)*\\[A-Za-z]{2,}/;
const EVEN_TEX_CMD = /(?<!\\)(?:\\\\)+[A-Za-z]{2,}/;
const DOUBLED_TEX_BLOCK = /(?<!\\)(?:\\\\\[[\s\S]*?\\\\\]|\\\\\([^\n]*?\\\\\))/g;

function foldTexBody(tex: string): string {
  if (!tex.includes('\\\\')) return tex;
  if (ODD_TEX_CMD.test(tex) || !EVEN_TEX_CMD.test(tex)) return tex;
  return tex.replace(/\\\\/g, '\\');
}

function foldOutsideDollar(chunk: string): string {
  if (!chunk.includes('\\\\')) return chunk;
  let out = '';
  let last = 0;
  for (const match of chunk.matchAll(DOUBLED_TEX_BLOCK)) {
    out += foldTexBody(chunk.slice(last, match.index));
    const token = match[0];
    out += `\\${token[2]}${foldTexBody(token.slice(3, -3))}\\${token.at(-1)}`;
    last = match.index + token.length;
  }
  return out + foldTexBody(chunk.slice(last));
}

export function foldTexEscapes(text: string): string {
  if (!text.includes('\\\\')) return text;
  return mapDollarMath(text, foldOutsideDollar, span => {
    const width = span.startsWith('$$') ? 2 : 1;
    return span.slice(0, width) + foldTexBody(span.slice(width, -width)) + span.slice(-width);
  }).join('');
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
const TEX_LENGTH = /^(?:[+-]\s*)?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:pt|pc|in|bp|cm|mm|dd|cc|sp|em|ex|mu)$/i;

/** Only for parsed TeX bodies. Separate a new row's [Na^+] from the optional \\[4pt] spacing argument. */
export function normalizeMathLineBreaks(tex: string): string {
  return tex.replace(/(?<!\\)(\\\\\*?)\s*\[([^[\]]*)\]/g, (match, command: string, value: string) =>
    TEX_LENGTH.test(value.trim()) ? match : `${command}{}[${value}]`,
  );
}

/**
 * Splits markdown into alternating [plain, fencedCode, plain, fencedCode, ...] segments,
 * honoring both ``` and ~~~ fences (including an unclosed trailing fence).
 */
function splitByFences(text: string): { parts: string[]; unclosedFence: string | null } {
  const lines = text.split(/(?<=\n)/);
  const parts: string[] = [];
  let buf: string[] = [];
  let activeFence: { char: string; len: number } | null = null;

  for (const line of lines) {
    const m = FENCE_OPEN_RE.exec(line);
    if (activeFence === null) {
      if (m) {
        parts.push(buf.join(''));
        buf = [line];
        activeFence = { char: m[1]![0]!, len: m[1]!.length };
        continue;
      }
      buf.push(line);
    } else {
      buf.push(line);
      const trimmed = line.trim();
      if (trimmed.startsWith(activeFence.char.repeat(activeFence.len)) && trimmed.replaceAll(activeFence.char, '') === '') {
        parts.push(buf.join(''));
        buf = [];
        activeFence = null;
      }
    }
  }
  parts.push(buf.join(''));
  return { parts, unclosedFence: activeFence ? activeFence.char.repeat(activeFence.len) : null };
}

const completeDollarMath = new RegExp('^(?:' + dollarMathPattern + ')$');

// A terminal partial reply must never use streaming's synthetic closing delimiters.
export function interruptedMathTail(text: string): string {
  const { parts, unclosedFence } = splitByFences(text);
  if (unclosedFence) return '';
  const tail = parts.at(-1)!.replace(/(`+)[^\n]*?\1/g, code => ' '.repeat(code.length));
  let start = tail.length;
  const plain = mapDollarMath(tail, s => s, (span, at) => {
    if (!completeDollarMath.test(span)) start = at;
    return ' '.repeat(span.length);
  }, true).join('');
  for (const [open, close] of [['\\[', '\\]'], ['\\(', '\\)']] as const) {
    const at = plain.lastIndexOf(open);
    if (at > plain.lastIndexOf(close) && plain[at - 1] !== '\\') start = Math.min(start, at);
  }
  return text.slice(text.length - tail.length + start);
}

/**
 * Auto-closes unclosed markdown & math delimiters while a reply is actively streaming,
 * preventing raw `**`, `` ` ``, `$`, `$$`, or `[text](url` flicker between frames.
 */
export function remendStreamingMarkdown(text: string): string {
  if (!text) return text;
  const { parts: fenceParts, unclosedFence } = splitByFences(text);

  // 1. Unclosed fenced code block (``` or ~~~): close immediately without touching code content.
  if (unclosedFence) {
    return `${text}\n${unclosedFence}`;
  }

  let out = text;
  // Collect non-fenced text and strip complete inline code spans from it.
  const nonFenced: string[] = [];
  for (let i = 0; i < fenceParts.length; i += 2) nonFenced.push(fenceParts[i]!);
  const nonFencedJoined = nonFenced.join('\n');
  const inlineParts = nonFencedJoined.split(/(`[^`\n]+`)/g);
  const plainParts: string[] = [];
  for (let i = 0; i < inlineParts.length; i += 2) plainParts.push(inlineParts[i]!);
  const tail = inlineParts[inlineParts.length - 1] ?? '';

  // 2. Unclosed inline code backtick in trailing non-code segment.
  if (inlineParts.length % 2 === 1 && (tail.match(/`/g) ?? []).length % 2 === 1) {
    return `${out}\``;
  }

  const plain = plainParts.join('');
  let plainWithClosedMath = plain;

  // 3. Unclosed display math delimiters.
  if ((plain.match(/\$\$/g) ?? []).length % 2 === 1) {
    out += '\n$$';
    plainWithClosedMath += '\n$$';
  }
  if ((plain.match(/\\\[/g) ?? []).length > (plain.match(/\\\]/g) ?? []).length) {
    out += '\\]';
    plainWithClosedMath += '\\]';
  }
  if ((plain.match(/\\\(/g) ?? []).length > (plain.match(/\\\)/g) ?? []).length) {
    out += '\\)';
    plainWithClosedMath += '\\)';
  }

  // 4. Unclosed single inline `$` math delimiter (excluding `$$` and `\$`).
  // Close inline `$` BEFORE checking `**`/`*` so math expressions like `$a ** b` never get trailing `**`.
  const withoutDisplayMath = plainWithClosedMath.replace(/\$\$[\s\S]*?(?:\$\$|$)/g, '').replace(/\\\$/g, '');
  let closedInlineMath = false;
  if ((withoutDisplayMath.match(/\$/g) ?? []).length % 2 === 1) {
    out += '$';
    closedInlineMath = true;
  }

  // 5. Unclosed markdown link `[text](url` at tail (only when not inside math).
  if (!closedInlineMath && /\[[^\]\n]+\]\([^)\n]*$/.test(tail)) {
    out += ')';
  }

  // 6. Unclosed emphasis (`**` bold, then `*` italic) outside code and ALL math (including newly closed inline `$`).
  const mathStripped = (closedInlineMath ? `${withoutDisplayMath}$` : withoutDisplayMath)
    .replace(/\$[^$\n]*\$/g, '')
    .replace(/\\\[[\s\S]*?\\\]/g, '')
    .replace(/\\\([^\n]*?\\\)/g, '');
  const boldCount = (mathStripped.match(/\*\*/g) ?? []).length;
  if (boldCount % 2 === 1) {
    out += '**';
  } else {
    const withoutBoldAndBullets = mathStripped
      .replace(/\*\*/g, '')
      .replace(/^\s*\*\s+/gm, '')
      .replace(/\\\*/g, '');
    const italicCount = (withoutBoldAndBullets.match(/\*/g) ?? []).length;
    if (italicCount % 2 === 1 && /\*[^\s*][^*\n]*$/.test(withoutBoldAndBullets)) {
      out += '*';
    }
  }

  return out;
}

export type ParsedMarkdownTable = {
  readonly headers: readonly string[];
  readonly alignments: readonly ('left' | 'center' | 'right')[];
  readonly rows: readonly (readonly string[])[];
};

const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/;

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return null;
  let body = trimmed;
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  let inMath = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '\\' && i + 1 < body.length) {
      const next = body[i + 1]!;
      if (next === '|') {
        cur += '|';
        i++;
        continue;
      }
      cur += ch + next;
      i++;
      continue;
    }
    if (ch === '`' && !inMath) {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '$' && !inCode) {
      inMath = !inMath;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode && !inMath) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells.length >= 2 ? cells : null;
}

function parseTableAlignments(line: string): ('left' | 'center' | 'right')[] | null {
  const cells = splitTableRow(line);
  if (!cells || !cells.every(c => TABLE_SEP_CELL_RE.test(c))) return null;
  return cells.map(c => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

export function parseMarkdownTable(block: string): ParsedMarkdownTable | null {
  const lines = block
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const headers = splitTableRow(lines[0]!);
  const alignments = parseTableAlignments(lines[1]!);
  if (!headers || !alignments || headers.length !== alignments.length) return null;
  const rows: string[][] = [];
  for (let i = 2; i < lines.length; i++) {
    const row = splitTableRow(lines[i]!);
    if (!row) return null;
    rows.push(row);
  }
  return { headers, alignments, rows };
}

function lastUnescapedTexDelimiter(text: string, close: boolean): number {
  const re = close ? /(?<!\\)(?:\\\\)*\\\]/g : /(?<!\\)(?:\\\\)*\\\[/g;
  let last = -1;
  for (const match of text.matchAll(re)) last = match.index + match[0].length - 2;
  return last;
}

/**
 * Splits markdown into stable top-level blocks on blank lines while keeping
 * fenced code blocks, multi-line `$$...$$` / `\[...\]` display math, and pipe tables intact.
 */
export function splitMarkdownBlocks(source: string, separateHeadings = false): string[] {
  if (!source) return [];
  const lines = source.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence: { char: string; len: number } | null = null;
  let inDisplayMath: '$$' | '\\[' | null = null;

  const flush = () => {
    const joined = current.join('\n').trim();
    if (joined) blocks.push(joined);
    current = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!inDisplayMath) {
      const fenceMatch = FENCE_OPEN_RE.exec(line);
      if (fenceMatch) {
        const char = fenceMatch[1]![0]!;
        const len = fenceMatch[1]!.length;
        if (inFence === null) inFence = { char, len };
        else if (inFence.char === char && trimmed.startsWith(char.repeat(inFence.len)) && trimmed.replaceAll(char, '') === '')
          inFence = null;
        current.push(line);
        continue;
      }
    }
    if (inFence === null && (inDisplayMath === null || inDisplayMath === '$$') && trimmed.startsWith('$$')) {
      const count = (trimmed.match(/\$\$/g) ?? []).length;
      if (count === 1) inDisplayMath = inDisplayMath === '$$' ? null : '$$';
      current.push(line);
      continue;
    }
    if (inFence === null && (inDisplayMath === null || inDisplayMath === '\\[')) {
      const scan = inDisplayMath === null ? line.replace(/`[^`\n]*`/g, '') : line;
      const lastOpen = lastUnescapedTexDelimiter(scan, false);
      const lastClose = lastUnescapedTexDelimiter(scan, true);
      if (inDisplayMath === null && lastOpen > lastClose) {
        inDisplayMath = '\\[';
        current.push(line);
        continue;
      }
      if (inDisplayMath === '\\[' && lastClose !== -1) {
        if (lastOpen <= lastClose) inDisplayMath = null;
        current.push(line);
        continue;
      }
    }
    if (separateHeadings && inFence === null && !inDisplayMath &&
        /^(?:#{1,6}\s+|第[一二三四五六七八九十百\d]+[章节讲部]|chapter\s+\d+|附录|查表)/iu.test(trimmed)) {
      flush();
      blocks.push(trimmed);
      continue;
    }
    if (inFence === null && !inDisplayMath && trimmed === '') {
      flush();
      continue;
    }
    if (inFence === null && !inDisplayMath && i + 1 < lines.length && splitTableRow(line) && parseTableAlignments(lines[i + 1]!)) {
      const headerCols = splitTableRow(line)!.length;
      const alignCols = parseTableAlignments(lines[i + 1]!)!.length;
      if (headerCols === alignCols) {
        flush();
        const tableLines = [line, lines[i + 1]!];
        i += 2;
        while (i < lines.length && lines[i]!.trim() !== '' && splitTableRow(lines[i]!)) {
          tableLines.push(lines[i]!);
          i++;
        }
        i--;
        blocks.push(tableLines.join('\n').trim());
        continue;
      }
    }
    current.push(line);
  }
  flush();
  return blocks;
}

// Only repair textbook prose. Other surfaces may be quoting the learner's source verbatim.
const greek = /\\(?:tau|varepsilon|epsilon|alpha|beta|gamma|Delta|delta|sigma|mu|lambda|theta|pi|rho|phi|omega)(?![a-zA-Z])/;
const group = /\{(?:[^{}$\n]|\{[^{}$\n]*\})+\}/.source;
const command = `(?:${greek.source}|\\\\frac${group}${group}|\\\\sqrt${group})`;
const script = `(?:[_^](?:${group}|[a-zA-Z0-9])){0,2}`;
const atom = `(?:${command}|[a-zA-Z]|[0-9]+)${script}`;
const expression = new RegExp(
  `(?<![a-zA-Z0-9_\\\\/])${atom}(?:[ \\t]*[=+*/−-][ \\t]*${atom})*(?![a-zA-Z0-9_\\\\/])`, 'g',
);
function wrapBareMath(prose: string) {
  return prose.replace(expression, value => {
    if (!value.includes('\\') && !/^[A-Z]_(?:[a-z0-9]|\{[a-z0-9]+\})/.test(value)) return value;
    return `$${value}$`;
  });
}

// Preserve code spans, links, paths, escapes and existing math before recognizing any bare symbols.
const protectedSpan = [
  /(`+)[\s\S]*?\1/.source,
  /(?:[a-z][a-z0-9+.-]{0,31}:\/\/|[a-z]:\\|\\\\|www\.)[^\s<>]+/i.source,
  /\]\([^\n)]*\)|\\\$/.source,
  dollarMathPattern,
  /\\\[[\s\S]*?\\\]|\\\([^\n]*?\\\)/.source,
  /^(?: {4}|\t).*/.source,
].join('|');

export const textbookRecordPath =
  /(?<![\w/])\/materials\/records\/[0-9A-HJKMNP-TV-Z]{26}(?![\w/])(?:\?[\w.~%+=&/-]*[\w~%+=&/-])?(?:#[\w.~%+=&:/-]*[\w~%+=&:/-])?/g;

export function normalizeMathDelimiters(text: string, textbook = false) {
  const { parts } = splitByFences(text);
  const prose = (part: string) => {
    if (!textbook) return part;
    let out = '', start = 0;
    for (const match of part.matchAll(textbookRecordPath)) {
      out += wrapBareMath(part.slice(start, match.index));
      out += `[查看关联材料](${match[0]})`;
      start = match.index + match[0].length;
    }
    return out + wrapBareMath(part.slice(start));
  };
  return parts.map((part, i) => {
    if (i % 2) return part;
    let out = '', start = 0;
    for (const match of part.matchAll(new RegExp(protectedSpan, 'gim'))) {
      const token = match[0];
      out += prose(part.slice(start, match.index));
      if (token.startsWith('\\[')) out += `\n\n$$\n${token.slice(2, -2)}\n$$\n\n`;
      else if (token.startsWith('\\(')) out += `$${token.slice(2, -2)}$`;
      else out += token;
      start = match.index + token.length;
    }
    return out + prose(part.slice(start));
  }).join('');
}
