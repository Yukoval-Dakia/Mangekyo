import { mapDollarMath } from '@mangekyo/presentation-runtime/mkx';

// Keep link text visible to the claim check, but hide the destination at
// its UTF-16 offsets. Word joiners disappear in practiceText and, unlike
// inline code, require separate prose before starting a new assertion.
function maskPracticeLinks(prose: string, streaming: boolean) {
  const opaque = (length: number) => '\u2060'.repeat(length);
  const link = /(?<!\\)\[([^[\]\r\n]*)(?:\]\(|\]?$)/gu;
  let output = '', start = 0;
  for (let match; (match = link.exec(prose));) {
    const destination = match[0].endsWith('](');
    if (!destination && !streaming) break;
    let depth = 1, end = link.lastIndex;
    while (depth && end < prose.length && !/[\r\n]/u.test(prose[end]!)) {
      const char = prose[end++];
      if (char === '\\' && end < prose.length) end++;
      else if (char === '(') depth++;
      else if (char === ')') depth--;
    }
    link.lastIndex = end;
    if (depth && !(streaming && end === prose.length)) continue;
    // A frame can finish inside the label, before "](" arrives.
    const label = match[1]!.replace(/[。！？!?.，,；;、*_~]/gu, opaque(1));
    output += prose.slice(start, match.index) + opaque(1) + label + opaque(end - match.index - label.length - 1);
    start = end;
  }
  // Bare hosts, paths and query strings can contain sentence and clause
  // separators. Leave trailing prose punctuation outside the address.
  const address = /(?:https?:\/\/|(?:[a-z0-9-]{1,63}\.)+[a-z0-9-])[a-z0-9._~:/?#@!$&+,;=%-]*/giu;
  return (output + prose.slice(start)).replace(address, (url: string, index: number) => {
    // A sentence followed immediately by the next option (tomorrow.B.)
    // is not a host. Keep both stops visible to the list parser.
    if (/^(?:e\.g|i\.e)\.?$/iu.test(url) || /^[a-z0-9-]+\.[a-z0-9]\.$/iu.test(url)) return url;
    let end = url.length;
    if (!streaming || index + end < prose.length) {
      while (end && /[.!?,;]/u.test(url[end - 1]!)) end--;
    }
    return opaque(end) + url.slice(end);
  });
}

// Keep equation punctuation out of both sentence and clause boundaries.
// Word joiners preserve UTF-16 offsets without separating a verb and noun.
export function maskPracticeMarkup(prose: string, streaming: boolean, onFormula?: (at: number, length: number) => void) {
  const linked = maskPracticeLinks(prose, streaming);
  if (!/[$\\]/u.test(linked)) return linked;
  // Keep prose in TeX text commands visible to the receipt check.
  const mask = (span: string, at: number) => {
    if (onFormula && /[^$\s\\[\]()]/u.test(span)) onFormula(at, span.length);
    return span.replace(/[^\p{Script=Han}]+/gu, part => '\u2060'.repeat(part.length));
  };
  // A frame ending in "$5!" can still continue as "$5!+n$". Defer the
  // price rule's end-of-input decision until the next frame or final text.
  // The shared price heuristic also accepts "$5!$" as a price. Its
  // factorial is not a full stop, even when rendered as plain text.
  const numeric = linked.replace(/(?<![\\$])\$\d+(?:\.\d+)?!\$(?!\d)/gu, mask);
  const source = streaming ? numeric + '\u2060' : numeric;
  const dollars = mapDollarMath(source, part => part, mask, streaming).join('').slice(0, linked.length);
  return dollars.replace(/(?<!\\)\\(?:\([^\n]*?(?:\\\)|(?=\n|$))|\[[\s\S]*?(?:\\\]|$))/gu, (span, at: number) => {
    const closed = span.endsWith(span[1] === '(' ? '\\)' : '\\]');
    return closed || (streaming && at + span.length === dollars.length) ? mask(span, at) : span;
  });
}

// Keep the separator on the introduction so the current exercise counts
// as supplied. Process its code and any following prose in their own span.
// Match only separators present in both source and projection, never a
// colon inside a code span, equation, URL or quoted example.
export function* exerciseMaterials(clauses: string[], source: string) {
  let offset = 0;
  for (const clause of clauses) {
    const raw = source.slice(offset, offset + clause.length);
    offset += clause.length;
    let start = 0;
    for (const match of raw.matchAll(/(?<=题|题目|练习|复测|测验|训练|变式)[：:](?=[ \t]*`)/gu)) {
      if (clause[match.index] !== match[0]) continue;
      const end = match.index + 1;
      yield { masked: clause.slice(start, end), material: match[0] };
      start = end;
    }
    yield { masked: clause.slice(start), material: '' };
  }
}
