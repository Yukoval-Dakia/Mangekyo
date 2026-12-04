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
  if (!next || (next !== 'b' && next !== 'f' && next !== 'n' && next !== 'r' && next !== 't')) return false;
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
    if (ch === '\n') {
      out += '\\n';
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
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
    if (next === '(' || next === '[') inMath = true;
    else if (next === ')' || next === ']') inMath = false;
    else if (next === '\\') {
      const after = raw[i + 2];
      if (after === '(' || after === '[') inMath = true;
      else if (after === ')' || after === ']') inMath = false;
    }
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

function stripThinkAndWhitespace(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function tryParseJson(candidate: string): unknown | undefined {
  try {
    return JSON.parse(repairInvalidJsonEscapes(candidate));
  } catch {
    try {
      return JSON.parse(candidate);
    } catch {
      return undefined;
    }
  }
}

function scanBalancedJson(source: string, allowArray: boolean): unknown | undefined {
  let start = -1;
  let openChar = '';
  let closeChar = '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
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
    else if (ch === closeChar) {
      depth--;
      if (depth === 0 && start >= 0) {
        const parsed = tryParseJson(source.slice(start, i + 1));
        if (parsed !== undefined) return parsed;
        start = -1;
      }
    }
  }
  return undefined;
}

/** Extract any JSON value (object, array, primitive) from LLM text with <think>, Markdown fence, and LaTeX escape repair. */
export function extractJsonValue(raw: string): unknown | null {
  const cleaned = stripThinkAndWhitespace(raw);
  if (!cleaned) return null;

  const direct = tryParseJson(cleaned);
  if (direct !== undefined) return direct;

  const fenceMatch = /```(?:json|JSON)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  if (fenceMatch?.[1]) {
    const fromFence = tryParseJson(fenceMatch[1].trim());
    if (fromFence !== undefined) return fromFence;
  }

  const scanned = scanBalancedJson(cleaned, true);
  return scanned !== undefined ? scanned : null;
}

/** Extract a JSON plain object from LLM text with <think>, Markdown fence, and LaTeX escape repair. */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripThinkAndWhitespace(raw);
  if (!cleaned) return null;

  const direct = tryParseJson(cleaned);
  if (isRecord(direct)) return direct;

  const fenceMatch = /```(?:json|JSON)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  if (fenceMatch?.[1]) {
    const fromFence = tryParseJson(fenceMatch[1].trim());
    if (isRecord(fromFence)) return fromFence;
  }

  const scanned = scanBalancedJson(cleaned, false);
  return isRecord(scanned) ? scanned : null;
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

    let inString = false;
    let escaped = false;
    let depth = 0;
    let targetKeyStart = -1;
    let targetArrayStart = -1;
    let expectingColon = false;
    let expectingArray = false;
    let stringStart = -1;
    let scanEnd = source.length;

    for (let i = objStart; i < source.length; i += 1) {
      const ch = source[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inString = false;
          if (depth === 1 && stringStart >= 0 && source.slice(stringStart + 1, i) === arrayKey) {
            targetKeyStart = stringStart;
            expectingColon = true;
          }
          stringStart = -1;
        }
        continue;
      }
      if (expectingColon) {
        if (ch === ':') {
          expectingColon = false;
          expectingArray = true;
          continue;
        }
        if (/\s/.test(ch)) continue;
        expectingColon = false;
        targetKeyStart = -1;
      }
      if (expectingArray) {
        if (ch === '[') {
          targetArrayStart = i;
          depth += 1;
          break;
        }
        if (/\s/.test(ch)) continue;
        expectingArray = false;
        targetKeyStart = -1;
      }
      if (ch === '"') {
        inString = true;
        stringStart = i;
        continue;
      }
      if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth <= 0) {
          scanEnd = i + 1;
          break;
        }
      }
    }

    if (targetArrayStart < 0 || targetKeyStart < 0) {
      searchFrom = scanEnd < source.length ? scanEnd : objStart + 1;
      continue;
    }

    const recovered: Record<string, unknown>[] = [];
    inString = false;
    escaped = false;
    let itemDepth = 0;
    let itemStart = -1;

    for (let i = targetArrayStart + 1; i < source.length; i += 1) {
      const ch = source[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') {
        if (itemDepth === 0) itemStart = i;
        itemDepth += 1;
        continue;
      }
      if (ch === '}') {
        if (itemDepth === 0) break;
        itemDepth -= 1;
        if (itemDepth === 0 && itemStart >= 0) {
          const parsedItem = tryParseJson(source.slice(itemStart, i + 1));
          if (isRecord(parsedItem)) recovered.push(parsedItem);
          itemStart = -1;
        }
        continue;
      }
      if (ch === ']' && itemDepth === 0) break;
    }

    if (recovered.length === 0) {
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
    if (options?.warningKey && options.warningText) {
      merged[options.warningKey] = [options.warningText(recovered.length)];
    }
    return merged;
  }

  return null;
}
