import { openArchivedTextRange, splitsUtf16Surrogate } from '@mangekyo/contracts/agent-harness';
import { isRecord } from '@mangekyo/kernel';

type Version = { readonly ref: string; readonly rev: number };
type Span = { readonly start: number; readonly end: number };
export type EvidencePart = Span & { readonly text: string };
export type EvidenceWindow = Version & {
  readonly totalChars: number;
  readonly parts: readonly EvidencePart[];
  readonly omitted: readonly Span[];
};
export type EvidenceLocator = Version & ({ start: number } | { query: string });

function windowFor(source: Version, length: number, parts: readonly EvidencePart[]): EvidenceWindow {
  const omitted: Span[] = [];
  let cursor = 0;
  for (const part of parts) {
    if (cursor < part.start) omitted.push({ start: cursor, end: part.start });
    cursor = part.end;
  }
  if (cursor < length) omitted.push({ start: cursor, end: length });
  return { ref: source.ref, rev: source.rev, totalChars: length, parts, omitted };
}

function excerpt(source: Version, text: string, start: number, length: number): EvidencePart {
  const result = openArchivedTextRange(source.ref, text, { start, length });
  if (!result.ok || result.end <= result.start) throw new RangeError('无法按指定位置展开。');
  return { start: result.start, end: result.end, text: result.text };
}

// Offsets are half-open UTF-16 ranges, just like archived tool results.
// The value returned to the model never contains the backing string.
export function previewEvidence(source: Version, text: string, limit: number): EvidenceWindow {
  if (!Number.isSafeInteger(limit) || limit < 4 || limit > 8000 || !text.length) throw new RangeError('无效的预览预算。');
  if (text.length <= limit) return windowFor(source, text.length, [excerpt(source, text, 0, limit)]);
  const prefix = excerpt(source, text, 0, Math.ceil(limit / 2));
  let tail = text.length - (limit - prefix.end);
  if (splitsUtf16Surrogate(text, tail)) tail++;
  return windowFor(source, text.length, [prefix, excerpt(source, text, tail, text.length - tail)]);
}

export function evidenceLocator(value: unknown, window: EvidenceWindow): EvidenceLocator {
  if (!isRecord(value) || value.ref !== window.ref || value.rev !== window.rev ||
      Object.keys(value).some(k => !['ref', 'rev', 'start', 'query'].includes(k)))
    throw new RangeError('仅能展开目录中本次获准的同一来源和版次。');
  const { start, query } = value;
  const ref = { ref: window.ref, rev: window.rev };
  if (start === undefined && typeof query === 'string' && query.trim() && query.isWellFormed() && query.length <= 200)
    return { ...ref, query };
  if (query === undefined && typeof start === 'number' && Number.isSafeInteger(start) &&
      window.omitted.some(gap => start >= gap.start && start < gap.end)) return { ...ref, start };
  throw new RangeError('提供一段原文查询，或一个落在 omitted 区间内的位置。');
}

/** Call only with a newly authorized read. A changed projection cannot reuse the previous offsets. */
export function expandEvidence(window: EvidenceWindow, text: string, locator: EvidenceLocator, totalBudget: number) {
  const request = evidenceLocator(locator, window);
  if (window.totalChars !== text.length || window.parts.some(part => part.text !== text.slice(part.start, part.end)))
    throw new RangeError('来源已变化，请重新打开。');
  const left = totalBudget - window.parts.reduce((n, part) => n + part.text.length, 0);
  if (left <= 0 || !Number.isSafeInteger(left)) throw new RangeError('本轮材料额度已用完。');
  for (const gap of window.omitted) {
    // The requested phrase can straddle a preview boundary. Charge and
    // return only the missing UTF-16 units, preserving prior part identity.
    let start: number;
    if ('query' in request) {
      const position = text.indexOf(request.query, Math.max(0, gap.start - request.query.length + 1));
      if (position < 0 || position >= gap.end) continue;
      const missing = Math.min(gap.end, position + request.query.length) - Math.max(gap.start, position);
      if (missing > left) continue;
      start = Math.max(gap.start, position - Math.min(left - missing, Math.floor(left / 4)));
    } else {
      if (request.start < gap.start || request.start >= gap.end || splitsUtf16Surrogate(text, request.start)) continue;
      start = request.start;
    }
    if (splitsUtf16Surrogate(text, start)) start++;
    const part = excerpt(window, text, start, Math.min(gap.end - start, left));
    const parts = [...window.parts, part].sort((a, b) => a.start - b.start);
    return windowFor(window, text.length, parts);
  }
  return window;
}

export function focusEvidence(source: Version, text: string, locator: EvidenceLocator, budget: number) {
  return expandEvidence(windowFor(source, text.length, []), text, locator, budget);
}

/** Optional field search. The query itself never becomes quoted evidence.
 * Prefer an exact occurrence. Otherwise all literal terms must fit inside a
 * single short passage on one line. Only the actual text is returned. */
export function searchEvidence(source: Version, text: string, locator: EvidenceLocator, budget: number) {
  const exact = focusEvidence(source, text, locator, budget);
  if (!('query' in locator) || exact.parts.length || !budget) return { window: exact, nearby: false };
  const terms = locator.query.trim().split(/\s+/u);
  if (terms.length < 2 || terms.length > 4 || new Set(terms).size !== terms.length)
    return { window: exact, nearby: false };
  // Advance only the leftmost occurrence. The scan has bounded state even
  // for highly repetitive long documents. Never join distinct records.
  const at = terms.map(term => text.indexOf(term));
  while (at.every(offset => offset >= 0)) {
    const first = Math.min(...at);
    const end = Math.max(...terms.map((term, i) => at[i]! + term.length));
    if (end - first <= Math.min(budget, 200)) {
      const passage = text.slice(first, end);
      if (!/[\r\n\u2028\u2029]/u.test(passage)) {
        const window = focusEvidence(source, text, { ...source, query: passage }, budget);
        return { window, nearby: true };
      }
    }
    const index = at.indexOf(first);
    at[index] = text.indexOf(terms[index]!, first + 1);
  }
  return { window: exact, nearby: false };
}

function continuousPassages(parts: readonly EvidencePart[]) {
  const passages: EvidencePart[] = [];
  for (const part of parts) {
    const last = passages.at(-1);
    if (last && last.end === part.start)
      passages[passages.length - 1] = { start: last.start, end: part.end, text: last.text + part.text };
    else passages.push(part);
  }
  return passages;
}

export function verifyEvidenceQuote(window: EvidenceWindow, value: unknown): EvidencePart | undefined {
  if (!isRecord(value) || value.ref !== window.ref || value.rev !== window.rev ||
      typeof value.quote !== 'string' || !value.quote.trim() || !value.quote.isWellFormed() || value.quote.length > 320) return;
  const quote = value.quote;
  let match: EvidencePart | undefined;
  for (const part of continuousPassages(window.parts)) {
    if (value.start !== undefined) {
      if (typeof value.start !== 'number' || !Number.isSafeInteger(value.start)) return;
      if (value.start < part.start || value.start + quote.length > part.end) continue;
      if (part.text.startsWith(quote, value.start - part.start))
        return { start: value.start, end: value.start + quote.length, text: quote };
      continue;
    }
    const offset = part.text.indexOf(quote);
    if (offset < 0) continue;
    if (match || offset !== part.text.lastIndexOf(quote)) return;
    match = { start: part.start + offset, end: part.start + offset + quote.length, text: quote };
  }
  return match;
}
