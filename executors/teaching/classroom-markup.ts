import { mapDollarMath } from '@mangekyo/presentation-runtime/mkx';

// Markdown skips inline HTML but keeps the text between tags. Project
// at UTF-16 source offsets, including when a frame ends inside a comment.
// Use a different filler from link destinations and math because inline
// formatting does not introduce a boundary between two assertions.
const invisible = (width: number) => '\u200b'.repeat(width);

function inlineText(prose: string, streaming: boolean) {
  if (prose.includes('<')) {
    const html = /(?<!\\)<!--(?:[\s\S]*?)(?:-->|$)|(?<!\\)<\/?[a-z][\w-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/giu;
    prose = prose.replace(html, span => {
      if (!streaming && span.startsWith('<!--') && !span.endsWith('-->')) return span;
      return invisible(span.length);
    });
    // The exclamation mark of an opening comment can end a frame.
    if (streaming) prose = prose.replace(/(?<!\\)<(?:!-?|\/?[a-z][\w-]*\s[^<>]*)$/iu, span => invisible(span.length));
  }
  if (!prose.includes('&')) return prose;
  // Numeric references can encode any part of a Chinese word. Keep the
  // terminator at the end of the source token, never split an entity.
  return prose.replace(/(?<!\\)&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|nbsp|ensp|emsp|thinsp|ZeroWidthSpace|zwnj|zwj|Tab|NewLine);/gu,
    (span, decimal, hex) => {
      const value = hex ? parseInt(hex, 16) : Number(decimal);
      if (!decimal && !hex) return invisible(span.length);
      if (!value || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return span;
      return String.fromCodePoint(value).padStart(span.length, '\u200b');
    });
}

// Keep link text visible to the claim check, but hide the destination at
// its UTF-16 offsets. Word joiners disappear in practiceText and, unlike
// inline code, require separate prose before starting a new assertion.
function maskPracticeLinks(prose: string, streaming: boolean) {
  const opaque = (length: number) => '\u2060'.repeat(length);
  const link = /(?<!\\)\[([^[\]\r\n]*)(?:\]([\[(])|\](?!:)|$)/gu;
  let output = '', start = 0;
  for (let match; (match = link.exec(prose));) {
    const destination = match[2];
    // Shortcut definitions can arrive after this sentence has streamed.
    // Treat the brackets around a possible label as formatting in both
    // passes, without hiding any prose or punctuation inside the label.
    if (!destination && match[0].endsWith(']') && !(streaming && link.lastIndex === prose.length)) {
      if (!match[1]!.trim() || /^[xX]$/u.test(match[1]!)) continue; // task-list checkbox
      output += prose.slice(start, match.index) + invisible(1) + match[1] + invisible(1);
      start = link.lastIndex;
      continue;
    }
    if (!destination && !streaming) break;
    const close = destination === '[' ? ']' : ')';
    let depth = 1, end = link.lastIndex;
    while (depth && end < prose.length && !/[\r\n]/u.test(prose[end]!)) {
      const char = prose[end++];
      if (char === '\\' && end < prose.length) end++;
      else if (char === destination) depth++;
      else if (char === close) depth--;
    }
    link.lastIndex = end;
    if (depth && !(streaming && end === prose.length)) continue;
    // A frame can finish before the destination or reference ID arrives.
    const label = match[1]!.replace(/[。！？!?.，,；;、*_~]/gu, opaque(1));
    output += prose.slice(start, match.index) + opaque(1) + label + opaque(end - match.index - label.length - 1);
    start = end;
  }
  // Bare hosts, paths and query strings can contain sentence and clause
  // separators. Leave trailing prose punctuation outside the address.
  const address = /(?:https?:\/\/|(?:[a-z0-9-]{1,63}\.)+[a-z0-9-])[a-z0-9._~:@!$&+,;=%-]*(?:[/?#][\p{L}\p{M}\p{N}._~:/?#@!$&+,;=%-]*)?/giu;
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
  const linked = maskPracticeLinks(inlineText(prose, streaming), streaming);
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
// as supplied. Check the following material independently, including any later claim.
// Match only separators present in both source and projection, never a
// colon inside a code span, equation, URL or quoted example.
export function* exerciseMaterials(clauses: string[], source: string, isHandoff: (text: string) => boolean) {
  let offset = 0;
  for (const clause of clauses) {
    const raw = source.slice(offset, offset + clause.length);
    offset += clause.length;
    let start = 0;
    const boundary = /(?<=题|题目|练习|复测|测验|训练|变式)(?:[：:](?=[ \t]*[^ \t\r\n])|[ \t]+(?=[`*_~$\[]|\\[([]))/gu;
    const matches = [...raw.matchAll(boundary)].filter(match => clause.startsWith(match[0], match.index));
    for (const [i, match] of matches.entries()) {
      const end = match.index + match[0].length;
      // A time and omitted object can complete the delivery claim
      // after the colon. Keep that complement with its introduction.
      // Never discard an independent literal just because new prose
      // following the literal makes a second claim.
      const next = matches[i + 1]?.index;
      const literal = /^[ \t*_~]*`/u.test(raw.slice(end, next));
      if (!literal && isHandoff(clause.slice(end, next))) continue;
      yield { masked: clause.slice(start, end), material: match[0] };
      start = end;
    }
    yield { masked: clause.slice(start), material: '' };
  }
}
