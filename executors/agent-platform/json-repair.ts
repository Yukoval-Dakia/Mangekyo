import { isRecord } from './sanitize-kit.ts';

const validJsonEscape = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const latexCommands = new Set([
  'beta', 'binom', 'begin', 'boxed', 'bullet', 'bowtie', 'bmod', 'bot', 'breve', 'bfseries',
  'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'biggl', 'biggr', 'Biggl', 'Biggr',
  'bigoplus', 'bigotimes', 'bigcup', 'bigcap', 'bigvee', 'bigwedge', 'bigsqcup', 'bigcirc',
  'frac', 'forall', 'flat', 'fbox', 'frown', 'footnote', 'footnotesize',
  'nabla', 'nearrow', 'newline', 'nleq', 'nmid', 'nonumber', 'notin', 'nwarrow',
  'rangle', 'rceil', 'rfloor', 'rgroup', 'right', 'rightarrow', 'Rightarrow', 'rightharpoondown', 'rightharpoonup',
  'rightleftharpoons', 'rightsquigarrow', 'rrbracket', 'rVert',
  'textbf', 'textit', 'textrm', 'textsc', 'textsf', 'textsl', 'texttt', 'tfrac',
  'therefore', 'theta', 'Theta', 'tilde', 'times', 'triangle', 'triangledown', 'triangleleft', 'triangleq', 'triangleright',
]);
const latexMathOnlyCommands = new Set([
  'bar', 'bf', 'nu', 'neg', 'neq', 'nexists', 'rho', 'rm', 'tan', 'tanh', 'tau',
  'text', 'to', 'top', 'tt', 'tiny', 'not', 'ni', 'ne', 'natural', 'null', 'Re', 'R',
]);

function isLatexEscapeAt(raw: string, slashIdx: number, inMath: boolean): boolean {
  const next = raw[slashIdx + 1];
  if (!next || !'bfnrt'.includes(next)) return false;
  const match = /^[a-zA-Z]+/.exec(raw.slice(slashIdx + 1));
  if (!match) return false;
  const cmd = match[0];
  if (latexCommands.has(cmd)) return true;
  if ((cmd === 'text' || cmd === 'bar') && raw[slashIdx + 1 + cmd.length] === '{') return true;
  return inMath && latexMathOnlyCommands.has(cmd);
}

/** Repair unescaped newlines and non-JSON backslashes (such as LaTeX commands) inside JSON string literals. */
export function repairInvalidJsonEscapes(raw: string): string {
  let out = '';
  let inString = false;
  let inMath = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (!inString) {
      if (ch === '"') {
        inString = true;
        inMath = false;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      inMath = false;
      out += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      out += ch === '\n' ? '\\n' : '\\r';
      continue;
    }
    if (ch === '$') {
      let backslashes = 0;
      for (let k = out.length - 1; k >= 0 && out[k] === '\\'; k--) backslashes++;
      if ((backslashes >> 1) % 2 === 1) {
        out += '$';
        continue;
      }
      inMath = !inMath;
      if (raw[i + 1] === '$') {
        out += '$$';
        i++;
      } else {
        out += '$';
      }
      continue;
    }
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === '$') {
      out += '\\\\$';
      i++;
      continue;
    }
    const marker = next === '\\' ? raw[i + 2] : next;
    if (marker === '(' || marker === '[') inMath = true;
    else if (marker === ')' || marker === ']') inMath = false;

    if (next !== undefined && validJsonEscape.has(next) && !isLatexEscapeAt(raw, i, inMath)) {
      out += '\\' + next;
      i++;
    } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += '\\u';
      i++;
    } else {
      out += '\\\\';
    }
  }
  return out;
}

const stripThinkAndWhitespace = (raw: string) => raw.trim().replace(/^(?:<think>[\s\S]*?<\/think>\s*)+/i, '');

function tryParseJson(candidate: string): unknown | undefined {
  try {
    return JSON.parse(candidate);
  } catch {
    try {
      return JSON.parse(repairInvalidJsonEscapes(candidate));
    } catch {
      return undefined;
    }
  }
}

/** Advance from an opening `"` to its matching closing `"` (or `source.length` if unterminated). */
function skipJsonString(source: string, openQuote: number): number {
  for (let i = openQuote + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"') return i;
  }
  return source.length;
}

function scanBalancedJson(source: string, allowArray: boolean): unknown | undefined {
  let start = -1;
  let openChar = '';
  let closeChar = '';
  let depth = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '"') {
      i = skipJsonString(source, i);
      continue;
    }
    if (depth === 0) {
      if (ch === '{' || (allowArray && ch === '[')) {
        start = i;
        openChar = ch;
        closeChar = ch === '{' ? '}' : ']';
        depth = 1;
      }
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar && --depth === 0 && start >= 0) {
      const parsed = tryParseJson(source.slice(start, i + 1));
      if (parsed !== undefined) return parsed;
      start = -1;
    }
  }
  return undefined;
}

function extractJson(raw: string, accept: (value: unknown) => boolean, allowArray: boolean): unknown {
  try {
    const value: unknown = JSON.parse(raw);
    return accept(value) ? value : null;
  } catch {
    const cleaned = stripThinkAndWhitespace(raw);
    if (!cleaned) return null;
    const direct = tryParseJson(cleaned);
    if (accept(direct)) return direct;
    const fence = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
    if (fence?.[1]) {
      const value = tryParseJson(fence[1]);
      if (accept(value)) return value;
    }
    const value = scanBalancedJson(cleaned, allowArray);
    return accept(value) ? value : null;
  }
}

export function extractJsonValue(raw: string): unknown | null {
  return extractJson(raw, value => value !== undefined, true);
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const value = extractJson(raw, isRecord, false);
  return isRecord(value) ? value : null;
}

function stripLeadingFence(text: string): string {
  const cleaned = stripThinkAndWhitespace(text);
  const fenced = /^```(?:json|JSON)?\s*\r?\n?([\s\S]*?)(?:\r?\n?```)?$/.exec(cleaned);
  return fenced?.[1] ?? cleaned;
}

export type SalvageArrayOptions = {
  readonly warningKey?: string;
  readonly warningText?: (recoveredCount: number) => string;
};

/**
 * Recover fully closed object items from a truncated JSON array field (e.g. `"questions": [...]`)
 * when an LLM hits max output tokens mid-stream, preserving prefix fields and `defaults`.
 */
export function salvageTruncatedArray(
  rawText: string,
  arrayKey: string,
  defaults: Record<string, unknown> = {},
  options?: SalvageArrayOptions,
): Record<string, unknown> | null {
  const source = stripLeadingFence(rawText);
  let searchFrom = 0;

  while (searchFrom < source.length) {
    const objStart = source.indexOf('{', searchFrom);
    if (objStart < 0) return null;

    let depth = 0;
    let targetKeyStart = -1;
    let targetArrayStart = -1;
    let phase: 'scan' | 'colon' | 'array' = 'scan';
    let scanEnd = source.length;

    for (let i = objStart; i < source.length; i++) {
      const ch = source[i]!;
      if (phase === 'colon') {
        if (ch === ':') { phase = 'array'; continue; }
        if (/\s/.test(ch)) continue;
        phase = 'scan';
        targetKeyStart = -1;
      }
      if (phase === 'array') {
        if (ch === '[') { targetArrayStart = i; break; }
        if (/\s/.test(ch)) continue;
        phase = 'scan';
        targetKeyStart = -1;
      }
      if (ch === '"') {
        const end = skipJsonString(source, i);
        if (end < source.length && depth === 1 && source.slice(i + 1, end) === arrayKey) {
          targetKeyStart = i;
          phase = 'colon';
        }
        i = end;
        continue;
      }
      if (ch === '{' || ch === '[') depth++;
      else if ((ch === '}' || ch === ']') && --depth <= 0) {
        scanEnd = i + 1;
        break;
      }
    }

    if (targetArrayStart < 0 || targetKeyStart < 0) {
      searchFrom = scanEnd < source.length ? scanEnd : objStart + 1;
      continue;
    }

    const recovered: Record<string, unknown>[] = [];
    let itemDepth = 0;
    let itemStart = -1;
    for (let i = targetArrayStart + 1; i < source.length; i++) {
      const ch = source[i]!;
      if (ch === '"') {
        i = skipJsonString(source, i);
        continue;
      }
      if (ch === '{') {
        if (itemDepth === 0) itemStart = i;
        itemDepth++;
      } else if (ch === '}') {
        if (itemDepth === 0) break;
        if (--itemDepth === 0 && itemStart >= 0) {
          const parsedItem = tryParseJson(source.slice(itemStart, i + 1));
          if (isRecord(parsedItem)) recovered.push(parsedItem);
          itemStart = -1;
        }
      } else if (ch === ']' && itemDepth === 0) {
        break;
      }
    }

    if (!recovered.length) {
      searchFrom = scanEnd < source.length ? scanEnd : objStart + 1;
      continue;
    }

    let prefix: Record<string, unknown> = {};
    const rawPrefix = source.slice(objStart, targetKeyStart).replace(/,\s*$/, '').trim();
    if (rawPrefix.startsWith('{')) {
      const parsedPrefix = tryParseJson(`${rawPrefix}}`);
      if (isRecord(parsedPrefix)) prefix = parsedPrefix;
    }

    const merged: Record<string, unknown> = { ...defaults, ...prefix, [arrayKey]: recovered };
    if (options?.warningKey && options.warningText) merged[options.warningKey] = [options.warningText(recovered.length)];
    return merged;
  }

  return null;
}
