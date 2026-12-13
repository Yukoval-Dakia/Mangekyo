import { stableId } from '@mangekyo/kernel';
import { restrictedReadingPreset } from './mastered-transfer-bridge.ts';
import { hasPurpose } from './parse.ts';
import { buildReadingPreflight, verifyVerbatimGrounding } from './reading-preflight.ts';
import { selectReadingSource } from './source-reconciler.ts';
import type { TextbookPage } from './textbook-page.ts';

type Grant = { purpose: readonly string[]; purposePreset?: unknown };
type Original = { id: string; title: string; text: string; grants: readonly Grant[] };
export type SourceBook = { id: string; rev: number; page: TextbookPage };

export function canInterrogate(grants: readonly Grant[]) {
  return grants.length > 0 && grants.every(({ purpose, purposePreset }) =>
    hasPurpose(purpose, 'teaching') && !purpose.some(restrictedReadingPreset) && !restrictedReadingPreset(purposePreset));
}

const quotePrefix = (sourceId: string) => `quote-${sourceId}-`;
const isSourceSliceBlock = (blockId: string, sourceId: string) =>
  blockId.startsWith(quotePrefix(sourceId)) || blockId === `intake-${sourceId}`;

/** Count live citations, never suggestions or page revisions. Legacy page-level imports have no retired/moved slice history. */
export function borrowedSlices(pages: readonly TextbookPage[]) {
  const counts = new Map<string, number>();
  for (const page of pages) {
    if (page.archived) continue;
    const ids = new Set(page.basis?.map(source => source.id));
    for (const { body } of page.blocks) if (body.kind === 'reference') ids.add(body.target.fact.id);
    const removed = [...(page.retiredBlockIds ?? []), ...(page.movedBlocks ?? []).map(move => move.blockId)];
    for (const id of ids) {
      const blocks = page.blocks.filter(block =>
        isSourceSliceBlock(block.id, id) || (block.body.kind === 'reference' && block.body.target.fact.id === id));
      const count = blocks.length > 0 ? blocks.length
        : removed.some(blockId => isSourceSliceBlock(blockId, id)) ? 0 : 1;
      if (count > 0) counts.set(id, (counts.get(id) ?? 0) + count);
    }
  }
  return counts;
}

export function quietShelfEntry(id: string, counts: ReadonlyMap<string, number>, lastOpenedAt: string | null) {
  return { borrowedSliceCount: counts.get(id) ?? 0, lastOpenedAt };
}

const heading = /^(?:#{1,6}\s+|第[一二三四五六七八九十百\d]+[章节讲部]|chapter\s+\d+|附录|查表)/iu;
const detail = /^(?:附录|拓展|例题|证明|参考|查表|细节|appendix\b|references\b)/iu;

function paragraphs(text: string) {
  const rows: { start: number; end: number; heading: string; isHeading: boolean }[] = [];
  let previousBlank = true;
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)) {
    const line = match[0].trim();
    if (!line) {
      previousBlank = true;
      continue;
    }
    const start = match.index + match[0].indexOf(line);
    const end = start + line.length;
    const last = rows.at(-1);
    const isHeading = heading.test(line);
    if (!previousBlank && last && !isHeading && !last.isHeading) last.end = end;
    else rows.push({ start, end, heading: line.replace(/^#{1,6}\s+/u, '').slice(0, 60).toWellFormed(), isHeading });
    previousBlank = false;
  }
  return rows;
}

/** Offsets address the unchanged source string, including CRLF and repeated paragraphs. */
export function sourceInterrogationView(source: Original) {
  if (!canInterrogate(source.grants)) return null;
  const rows = paragraphs(source.text);
  const hasHeadings = rows.some(row => row.isHeading);
  const sections = rows.flatMap((row, i) => {
    if (hasHeadings && i && !row.isHeading) return [];
    const next = rows[i + 1];
    const target = row.isHeading && next && !next.isHeading ? next : row;
    return [{
      id: String(target.start), heading: row.heading, density: 'high' as const, coreClaim: row.heading,
      optionalDetail: detail.test(row.heading) || (!hasHeadings && i > 0),
    }];
  });
  const { skimRoute } = buildReadingPreflight({ materialId: source.id, title: source.title, sections });
  return {
    paragraphs: rows.map(({ start, end }) => ({ start, end })),
    skimRoute: skimRoute.map(({ sectionId, heading, action }) => ({
      start: Number(sectionId), heading, label: action === 'reference_only' ? '细节查表' : '主干',
    })),
  };
}

export function groundedSlice(source: Original, start: unknown, quote: unknown, mode: 'sentence' | 'passage' = 'sentence') {
  if (!canInterrogate(source.grants) || typeof start !== 'number' || !Number.isSafeInteger(start) ||
      typeof quote !== 'string' || !quote.trim() || quote.length > 4000 || !quote.isWellFormed()) return null;
  if (mode === 'sentence' && (quote.length > 500 || /[。！？!?].|\.\s+\S|[\r\n]/u.test(quote))) return null;
  const row = paragraphs(source.text).find(row => start >= row.start && start + quote.length <= row.end);
  if (!row || !verifyVerbatimGrounding(quote, source.text.slice(row.start, row.end)).grounded ||
      source.text.slice(start, start + quote.length) !== quote) return null;
  return {
    blockId: quotePrefix(source.id) + stableId(String(start), quote),
    body: { kind: 'text' as const, text: quote },
  };
}

export function allocateQuoteBlockId(page: TextbookPage, baseBlockId: string): string | null {
  if (page.blocks.some(block => block.id === baseBlockId || block.id.startsWith(`${baseBlockId}-`))) return null;
  const used = new Set([
    ...page.blocks.map(b => b.id), ...(page.retiredBlockIds ?? []), ...(page.movedBlocks ?? []).map(m => m.blockId),
  ]);
  if (!used.has(baseBlockId)) return baseBlockId;
  for (let n = 2; ; n++) {
    const candidate = `${baseBlockId}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Keep an explicit source link ahead of a title match. Ambiguous pages need a learner choice. */
export function matchSourceBook(source: Original, quote: string, books: readonly SourceBook[]) {
  const linked = books.filter(book => book.page.basis?.some(ref => ref.id === source.id));
  const candidates = linked.length ? linked : books;
  if (candidates.length === 1) return candidates[0];
  return selectReadingSource(candidates.flatMap(book => [source.title, quote].map(heading => ({
    book, heading, alignedHeading: book.page.title, material: { kind: 'textbook' as const }, key: book.id,
  }))))?.book;
}

export function parallelPassage(book: SourceBook, quote: string) {
  const texts = book.page.blocks.flatMap(({ id, body }) =>
    body.kind === 'text' && !id.startsWith('quote-') ? [{ key: id, heading: body.text.slice(0, 4000) }] : []);
  const matched = selectReadingSource(texts.map(item => ({
    ...item, alignedHeading: quote, material: { kind: 'textbook' as const },
  })));
  return matched?.heading ?? (texts.length === 1 ? texts[0]!.heading : null);
}
