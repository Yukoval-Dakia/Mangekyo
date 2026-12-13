import type { StructuredParagraphWire } from '../iqdb';

export type TextSpan = readonly [start: number, end: number];

export type MaterialTarget = {
  readonly paragraphId: string;
  readonly charSpan: TextSpan;
  readonly excerpt: string;
  readonly materialQuote?: string;
};

const sentenceDelimiter = /(?<=[。！？；!?;])\s*/u;
const softBreak = /\s*\n\s*/g;

function anchorSentences(paragraphAnchor: string, text: string): readonly { readonly anchor: string; readonly text: string }[] {
  const sentences: { anchor: string; readonly text: string }[] = [];
  for (const piece of text.split(sentenceDelimiter)) {
    if (!piece) continue;
    sentences.push({ anchor: `${paragraphAnchor}s${sentences.length + 1}`, text: piece });
  }
  return sentences;
}

export type ParagraphSource = { readonly text: string; readonly offset: number };
export type NumberedParagraph = StructuredParagraphWire & { readonly source: ParagraphSource };

export function numberParagraphs(text: string, options: { readonly start?: number; readonly scope?: string } = {}): readonly NumberedParagraph[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  const paragraphs: NumberedParagraph[] = [];
  const start = options.start ?? 1;
  const scope = options.scope ?? '';
  let offset = 0;
  for (const piece of normalized.split(/(\n{2,})/)) {
    const trimmed = piece.trim();
    const trimmedOffset = offset + piece.length - piece.trimStart().length;
    offset += piece.length;
    if (!trimmed) continue;
    const body = trimmed.replace(softBreak, '');
    const anchor = `${scope}p${String(start + paragraphs.length).padStart(2, '0')}`;
    paragraphs.push({
      number: start + paragraphs.length,
      text: body,
      anchor,
      sentences: anchorSentences(anchor, body),
      source: { text: trimmed, offset: trimmedOffset },
    });
  }
  return paragraphs;
}

export function numberPassages(pieces: readonly string[], scope = ''): readonly NumberedParagraph[] {
  const out: NumberedParagraph[] = [];
  for (const piece of pieces) out.push(...numberParagraphs(piece, { start: out.length + 1, scope }));
  return out;
}

export type LocatedAnchor = { readonly paragraph: StructuredParagraphWire; readonly span: TextSpan | null };
const normalize = (text: string) => text.replace(/\s+/g, '');

function keptIndexes(text: string): number[] {
  const indexes: number[] = [];
  let last = 0;
  for (let match = softBreak.exec(text); match; match = softBreak.exec(text)) {
    for (let index = last; index < match.index; index += 1) indexes.push(index);
    last = match.index + match[0].length;
  }
  for (let index = last; index < text.length; index += 1) indexes.push(index);
  softBreak.lastIndex = 0;
  return indexes;
}

function spanOf(paragraph: StructuredParagraphWire, excerpt: string, hint: TextSpan | null): TextSpan | null {
  const text = paragraph.text;
  if (hint) {
    const [start, end] = hint;
    if (start >= 0 && end > start && end <= text.length && text.slice(start, end) === excerpt) return [start, end];
  }
  if (!excerpt) return null;
  const direct = text.indexOf(excerpt);
  if (direct >= 0) return [direct, direct + excerpt.length];
  const source = (paragraph as Partial<NumberedParagraph>).source;
  if (!source) return null;
  const start = source.text.indexOf(excerpt);
  if (start < 0) return null;
  const map = keptIndexes(source.text);
  const from = map[start];
  const to = map[start + excerpt.length - 1];
  return from !== undefined && to !== undefined ? [from, to + 1] : null;
}

export function locateAnchor(
  paragraphs: readonly StructuredParagraphWire[],
  target: string | MaterialTarget,
  options: { readonly sameExcerptIndex?: number; readonly sameExcerptCount?: number } = {},
): LocatedAnchor | null {
  const { excerpt, paragraphId, charSpan } = typeof target === 'string'
    ? { excerpt: target, paragraphId: undefined, charSpan: null }
    : { excerpt: target.excerpt, paragraphId: target.paragraphId, charSpan: target.charSpan };
  const number = paragraphId?.match(/^p(\d+)$/)?.[1];
  const byId = paragraphs.find(paragraph => paragraph.anchor === paragraphId ||
    (number && paragraph.number === Number(number) && normalize(paragraph.text).includes(normalize(excerpt))));
  const located = (paragraph: StructuredParagraphWire): LocatedAnchor => {
    const span = spanOf(paragraph, excerpt, charSpan);
    const quote = typeof target === 'string' ? undefined : target.materialQuote?.replace(softBreak, '');
    if (span && quote) {
      const index = paragraph.text.slice(...span).indexOf(quote);
      if (index >= 0) return { paragraph, span: [span[0] + index, span[0] + index + quote.length] };
    }
    return { paragraph, span };
  };
  if (byId) return located(byId);
  const needle = normalize(excerpt);
  if (!needle) return null;
  const hits = paragraphs.filter(paragraph => normalize(paragraph.text).includes(needle));
  if (!hits.length) return null;
  const index = options.sameExcerptCount && options.sameExcerptCount > 1 ? Math.min(options.sameExcerptIndex ?? 0, hits.length - 1) : 0;
  const paragraph = hits[index]!;
  return located(paragraph);
}

export function splitForSpan(text: string, span: TextSpan | null): { readonly before: string; readonly mark: string; readonly after: string } {
  if (!span || span[0] < 0 || span[1] <= span[0] || span[1] > text.length) return { before: text, mark: '', after: '' };
  return { before: text.slice(0, span[0]), mark: text.slice(span[0], span[1]), after: text.slice(span[1]) };
}
