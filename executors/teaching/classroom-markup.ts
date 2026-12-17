import { INLINE_CITE_ID_PATTERN } from '@mangekyo/presentation-runtime/inline-citations';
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
    // Keep every label atomic, including punctuation in a shortcut.
    const shortcut = !destination && match[0].endsWith(']');
    if (shortcut && (!match[1]!.trim() || /^[xX]$/u.test(match[1]!))) continue;
    if (!destination && !shortcut && !streaming) break;
    const close = destination === '[' ? ']' : ')';
    let depth = shortcut ? 0 : 1, end = link.lastIndex;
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
    // A decimal in math is not a host. Consuming its closing dollar
    // would pair the opener with the next formula across ordinary prose.
    if (/^\d+\.\d+\$*$/u.test(url)) return url;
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

// Keep quantities and times in prose, including mixed Chinese and digits
// inside TeX commands. Equation operands do not count as prose quantities.
export function formulaProjection(body: string) {
  const blank = (part: string) => ' '.repeat(part.length);
  const visible = body.replace(/\\sym\s*\{[^{}]*\}|\\[a-zA-Z]+|\\[,;! ]|[{}]/gu, blank);
  // A single value can take its unit from the surrounding sentence
  // (e.g. a time after t=3). Do not concatenate unrelated operands.
  const numbers = /[0-9０-９]+(?:[:：][0-9０-９]{2}|[.．][0０]+)?/gu;
  const atom = visible.match(numbers)?.length === 1;
  const hidden = (part: string) => '\u2060'.repeat(part.length);
  // Inspect each quantity in context so an operator elsewhere in the
  // formula cannot hide a time or count embedded in a text command.
  return visible.replace(/[0-9０-９]+(?:[:：][0-9０-９]{2}|[.．][0０]+)?|[^0-9０-９\p{Script=Han}]+/gu, (part, at) => {
    if (!/^[0-9０-９]/u.test(part)) return hidden(part);
    const following = visible.slice(at + part.length).trimStart();
    const preceding = visible.slice(0, at).trimEnd();
    if (!atom && !/^[\p{Script=Han}]/u.test(following) && !/\p{Script=Han}$/u.test(preceding)) return hidden(part);
    return part.replace(/[.．][0０]+/u, hidden);
  });
}

// Keep equation punctuation out of both sentence and clause boundaries.
// Word joiners preserve UTF-16 offsets without separating a verb and noun.
export function maskPracticeMarkup(prose: string, streaming: boolean, onFormula?: (at: number, length: number) => void) {
  // A citation is metadata, not a shortcut link. Keep offsets intact so
  // untouched prose still carries the original reference.
  const cited = prose.replace(INLINE_CITE_ID_PATTERN, tag => invisible(tag.length));
  const linked = maskPracticeLinks(inlineText(cited, streaming), streaming);
  if (!/[$\\]/u.test(linked)) return linked;
  // Keep prose in TeX text commands visible to the receipt check.
  const mask = (span: string, at: number) => {
    if (onFormula && /[^$\s\\[\]()]/u.test(span)) onFormula(at, span.length);
    return formulaProjection(span.replace(/\$|\\[()[\]]/gu, mark => ' '.repeat(mark.length)));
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
export function* exerciseMaterials(
  clauses: string[], source: string,
  isHandoff: (text: string, lead: string) => boolean, stemStart: RegExp,
) {
  let offset = 0;
  for (const clause of clauses) {
    const raw = source.slice(offset, offset + clause.length);
    offset += clause.length;
    let start = 0;
    const boundary = /(?<=题|题目|练习|复测|测验|训练|变式)(?:[：:](?=[ \t]*[^ \t\r\n])|[ \t]+)/gu;
    const matches = [...raw.matchAll(boundary)].filter(match => {
      if (!clause.startsWith(match[0], match.index)) return false;
      if (match[0].trim()) return true;
      const end = match.index + match[0].length;
      return /^[`*_~$\[]|^\\[([]/u.test(raw.slice(end)) || stemStart.test(clause.slice(end));
    });
    for (const [i, match] of matches.entries()) {
      const end = match.index + match[0].length;
      // A time and omitted object can complete the delivery claim
      // after the colon. Keep that complement with its introduction.
      // Never discard an independent literal just because new prose
      // following the literal makes a second claim.
      const next = matches[i + 1]?.index;
      const literal = /^[ \t*_~]*`/u.test(raw.slice(end, next));
      if (!literal && isHandoff(clause.slice(end, next), clause.slice(start, end))) continue;
      yield { masked: clause.slice(start, end), material: match[0] };
      start = end;
    }
    yield { masked: clause.slice(start), material: '' };
  }
}

// Use the same sentence offsets for streaming and final correction. A dot
// after a digit needs lookahead: the next frame may start with a fraction.
export function* sentenceEnds(text: string, start = 0, streaming = false) {
  const punctuation = /[。！？!?.]/gu;
  punctuation.lastIndex = start;
  let previous = start;
  for (const match of text.matchAll(punctuation)) {
    const end = match.index + 1;
    if (match[0] === '.') {
      if (/\d/u.test(text[end - 2] ?? '') && (end === text.length || /\d/u.test(text[end] ?? ''))) continue;
      // An ordered list marker belongs to the task that follows it.
      if (/[ \t]/u.test(text[end] ?? '') && /(?:^|[\n。！？])\s*\d+\.$/u.test(text.slice(Math.max(0, end - 16), end))) continue;
      const token = text.slice(Math.max(0, end - 10), end);
      if (/\b(?:Dr|Mr|Mrs|Ms|Prof|Jr|Sr|Fig|Eq|No|vs|etc|[ei]|e\.g|i\.e)\.$/iu.test(token)) continue;
    }
    // Only consume a matching outer delimiter. A run after a plain
    // sentence (including the synthetic streaming stop) opens the next.
    let boundary = end;
    while (boundary < text.length && /[”」’』】"）)]/u.test(text[boundary]!)) boundary++;
    if ((streaming && boundary === text.length) || /[*_~]/u.test(text[boundary] ?? '')) {
      const body = text.slice(previous, end).trimStart();
      const outer = /^[*_~]{1,3}(?=\S)/u.exec(body)?.[0];
      if (outer && !body.includes(outer, outer.length)) {
        if (text.startsWith(outer, boundary)) boundary += outer.length;
        // A split closer must not become the next assertion's opener.
        else if (streaming && outer.startsWith(text.slice(boundary))) return;
      }
    }
    previous = boundary;
    yield boundary;
  }
}

// Check only the incoming frame and a dot that needed one more character.
// Only a candidate hidden inside code should back off the full scan.
export function hasPracticeBoundary(tail: string, frame: string) {
  const start = Math.max(0, tail.length - frame.length);
  if (/[。！？!?.][*_~]{0,2}$/u.test(tail.slice(Math.max(0, start - 3), start))) return true;
  return !sentenceEnds(tail, tail[start - 1] === '.' ? start - 1 : start).next().done;
}

// A closing wrapper belongs to the original sentence but cannot change
// whether its last clause introduces an exercise in the next sentence.
export function sentenceBody(sentence: string, source = sentence) {
  // Projected backticks look like spaces. Only trim actual whitespace.
  return sentence.slice(0, source.trimEnd().length).replace(/(?<=[。！？!?.])[”」’』】"）)*_~]+$/u, '');
}

// Indented prose can open a quotation that spans unindented lines. Both
// projections must see that opener. Unfinished code can still close later,
// so only the final projection may inspect its contents as prose.
export function indentedLine(code: string) {
  return /^(?: {4}|\t)/u.test(code) && !/^[ \t]*(?:`{3,}|~{3,})/u.test(code);
}

// Escaped backticks render as literal punctuation. They cannot open
// code, and their source positions must still line up with the reply.
export function codeProjection(message: string) {
  return message.replace(/(?<!\\)(?:\\\\)*\\`/gu, run => ' '.repeat(run.length));
}

// Indentation may be a paragraph continuation. An unmatched delimiter is
// also ambiguous until the last frame. Protect recognizable source lines
// and leave natural-language lines in the surrounding sentence.
export function maskExampleLines(code: string, maskPracticeCode: (span: string, closed: boolean) => string) {
  const program = /^(?:[a-zA-Z_$][\w.$]*\s*[=(]|(?:const|let|var|return|yield|throw|print|echo)\b|\/\/|\/\*|#\s|["'])/u;
  return code.replace(/[^\r\n]+/gu, line => {
    const span = /^(\s*)(`+)([^`]+)\2(?!`)/u.exec(line);
    if (span) {
      const code = span[0].slice(span[1]!.length);
      return span[1] + maskPracticeCode(code, true) + line.slice(span[0].length);
    }
    const body = line.trimStart().replace(/^`+/u, '').trimStart();
    return program.test(body) ? '\0'.repeat(line.length) : line.replace(/`/gu, ' ');
  });
}

export const markdownPrefix = /^\s*(?:(?:[-+*]|>+|\d+[.)]|\[[ xX]\]|#{1,6})[ \t]+)*/u;

export function practiceCorrection(part: string, replacement: string, clockRange: RegExp): string {
  const prefix = part.match(markdownPrefix)![0];
  const body = part.slice(prefix.length).trimEnd();
  const trailing = part.slice(prefix.length + body.length);
  // Keep outer delimiters even when a terminator or newline puts their
  // matching half into the next frame.
  const opening = body.match(/^[“「‘『【"（(*_~]{1,12}/u)?.[0] ?? '';
  const punctuation = body.match(/(?:[。！？!?.]|…{1,2}|——)$/u)?.[0].replace(/[？?]/u, '。') ?? '';
  const core = body.slice(0, body.length - punctuation.length);
  const closing = core.match(/[”」’』】"）)*_~]{1,12}$/u)?.[0] ?? '';
  // Keep wrappers around the claim, not the end of a discarded aside.
  const pairs: Record<string, string> = { '”': '“', '」': '「', '’': '‘', '』': '『', '】': '【', '"': '"', '）': '（', ')': '(' };
  const end = [...closing].filter(mark => pairs[mark] && opening.includes(pairs[mark])).join('');
  const suffix = emphasisEnd(core.replace(clockRange, '$1至'), opening) + end;
  // When the quote has its own closing mark, the punctuation belongs
  // outside it in the next span. Do not invent a second stop inside.
  return prefix + opening + replacement + (punctuation || end ? suffix + punctuation : '。' + suffix) + trailing;
}

// Collapse internal emphasis with the words it decorated. An unmatched
// run may pair with a marker outside this clause or in an earlier frame.
function emphasisEnd(body: string, opening: string) {
  const marks = body.match(/\*+|_+|~+/gu) ?? [];
  const first = opening.match(/[*_~]+/u)?.[0] ?? '';
  if (marks.length % 2 === 0) return first;
  return first ? '' : marks.at(-1)!;
}

// A line wrap does not close a quotation. Keep the opening context until
// the matching delimiter arrives, even if a sentence ended on another line.
export const quoteEnds = new Map([['“', '”'], ['「', '」'], ['『', '』'], ['‘', '’'], ['"', '"']]);
export const quotes = new RegExp([...quoteEnds].map(([open, close]) =>
  open + '[^' + close + ']*(?:' + close + '|$)').join('|'), 'gu');

export function clauseLines(sentence: string, premise: (lead: string) => boolean) {
  // Soft wraps within a predicate or its object are not clause boundaries.
  // Keep an attribution separate so a correction inside its quotation
  // cannot consume the speaker or the opening delimiter.
  const parts = sentence.split(/(?<=[，；;、])|(?<=,)(?!\d)|(?=但|不过|而是)|(?<=说|写道|补充道|提到|回答|表示|回复|提醒|[：:])(?=[ \t]*[“「‘『"【])/u)
    .flatMap(part => {
      const end = part.search(/[：:]/u) + 1;
      if (!end || end === part.length || !premise(part.slice(0, end))) return [part];
      return [part.slice(0, end), part.slice(end)];
    });
  // Keep table delimiters outside the replaceable text. Pipes in
  // inline code, formulas and link destinations are already masked.
  return parts.flatMap(part => part.split(/(?<=\n|先看(?:思路|讲解)(?:[之以]?后)?[：:]|先看(?:思路|讲解)[之以]?后)(?![，,；;：:])/u))
    .flatMap(line => /(?<!\\)\|/u.test(line) ? line.split(/(?<!\\)(?=\|)|(?<=(?<!\\)\|)/u) : [line]);
}

export function splitPauses(clauses: string[], isClaim: (fragment: string) => boolean) {
  // An ellipsis can pause a single predicate anywhere. Only separate
  // already complete assertions, without dividing a verb from its object.
  return clauses.flatMap(clause => {
    if (!clause.includes('……')) return [clause];
    const spans: string[] = [];
    let start = 0, previous = 0;
    // Both sides must support a boundary. A complete verb to the left
    // can still take a complement or object on the right (关……掉).
    for (const match of clause.matchAll(/……(?=[\s*_~]*(?:我|你|他|她|系统|讲师|然后|接着|现在|下面|接下来|再看|先看|请|[【“「]))/gu)) {
      const end = match.index + match[0].length;
      const fragment = clause.slice(previous, match.index);
      previous = end;
      if (!isClaim(fragment)) continue;
      spans.push(clause.slice(start, end));
      start = end;
    }
    if (start < clause.length) spans.push(clause.slice(start));
    return spans;
  });
}

// Isolate quoted assertions from their attribution and following narration.
// A quoted noun alone still belongs to the surrounding delivery clause.
export function* assertionSpans(sentence: string, isAssertion: (quote: string) => boolean) {
  let start = 0;
  for (const match of sentence.matchAll(quotes)) {
    const quote = match[0];
    if (!isAssertion(quote)) continue;
    if (match.index > start) yield sentence.slice(start, match.index);
    yield quote;
    start = match.index + quote.length;
    // The closing emphasis belongs to the quoted assertion. Never let a
    // second assertion consume it as its own opening delimiter.
    const opening = /[*_~]+$/u.exec(sentence.slice(0, match.index))?.[0];
    if (opening) {
      // Adjacent emphasized spans can share a run of delimiters.
      let end = start;
      while (end - start < opening.length && sentence[end] === opening[opening.length - 1 - (end - start)]) end++;
      if (end > start) yield sentence.slice(start, end);
      start = end;
    }
  }
  if (start < sentence.length) yield sentence.slice(start);
}

// In “A”和“B”原样输出, the instruction follows the last object. Resolve
// the shared context once, including a final quote that is still streaming.
export function coordinatedQuotes(prose: string, introducesPair: (intro: string) => boolean) {
  const groups = new Map<number, { start: number; end: number }>();
  let previous: RegExpMatchArray | undefined;
  for (const span of prose.matchAll(quotes)) {
    if (previous) {
      const start = previous.index!;
      const gap = prose.slice(start + previous[0].length, span.index).replace(/[\s*_~]/gu, '');
      const linePair = !gap && !groups.has(start) && introducesPair(prose.slice(Math.max(0, start - 40), start).trimEnd());
      if (linePair || /^[）)]?(?:[，,]?(?:和|以及|或[是者]?|与|及)|、)[（(]?$/u.test(gap)) {
        const group = groups.get(start) ?? { start, end: 0 };
        group.end = span.index + span[0].length;
        groups.set(start, group);
        groups.set(span.index, group);
      }
    }
    previous = span;
  }
  return groups;
}

// Keep the heading and its enumerated material together across stream
// boundaries. Only the first sentence of each marked item is an example.
const exampleMarker = /(?:[-+*①-⑳]|(?:[A-Za-z]|\d{1,3})[.、)）]|[（(](?:[A-Za-z]|\d{1,3})[)）])/u;
// Consume each marker before looking for a terminator. A new item may
// be on the same line, but unnumbered prose starts a fresh assertion.
const exampleItem = new RegExp(
  String.raw`\s*` + exampleMarker.source +
  String.raw`(?:(?![ \t](?:[A-Z]|\d{1,3})[.)）、])[^；;。！？!?.\r\n])*(?:[；;。！？!?.][”」’』"]?)?`, 'uy',
);
// Keep indented commentary in the same streaming batch as the list.
// The final pass checks its assertions separately from the example items.
const continuation = /\s*?\n(?: {2}|\t)[ \t]*\S[^\r\n]*/uy;
export function maskExampleLists(prose: string, headings: RegExp, streaming: boolean) {
  headings.lastIndex = 0;
  let output = '', start = 0;
  for (let heading; (heading = headings.exec(prose));) {
    const first = headings.lastIndex;
    let cursor = first;
    while (cursor < prose.length) {
      exampleItem.lastIndex = cursor;
      if (exampleItem.test(prose)) {
        const from = cursor === first ? heading.index : cursor;
        const end = exampleItem.lastIndex;
        output += prose.slice(start, from) + '\0'.repeat(end - from - 1) + '；';
        start = cursor = end;
      } else {
        if (cursor === first) break;
        continuation.lastIndex = cursor;
        if (!continuation.test(prose)) break;
        cursor = continuation.lastIndex;
        if (streaming) {
          output += '\0'.repeat(cursor - start);
          start = cursor;
        }
      }
    }
    headings.lastIndex = cursor;
  }
  return output + prose.slice(start);
}
