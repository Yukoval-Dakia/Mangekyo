import {
  factId, FactReadDeniedError, stableId, readable, listFactIds, listFactsStatus, listLiveFactRows, readAvailable, readEdgeDirectory,
  readObjectCatalog, snapshotFactReaders,
  type FactId, type FactSnapshot, type LiveFactRow, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { studyAttachment } from '@mangekyo/module-activity/views/turn-values';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { readingPositionId, readReadingPosition } from '@mangekyo/module-content/views/reading-position';
import {
  allocateQuoteBlockId, borrowedSlices, canInterrogate, groundedSlice, matchSourceBook, parallelPassage,
  quietShelfEntry, sourceInterrogationView, type SourceBook,
} from '@mangekyo/module-content/views/source-interrogation-view';
import type { TextbookRevision } from '@mangekyo/module-content/views/textbook-edits';
import { intakeTextOf, materialTextOf } from '../core/reading.ts';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { parseTextbookPage, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { compareReadingPassages } from '@mangekyo/module-content/views/source-reconciler';
import { openReceiptSource } from '../core/capture-receipt.ts';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { intakeIdFor, RequestError, storageRead, teachingRead } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { readingGrant, readMaterialText } from '../core/reading.ts';
import { readKnowledgeGraph, resolveSource } from './source-read.ts';

async function openOriginal(tx: ReadTransaction, id: string) {
  const material = await readMaterialText(tx, id);
  if (!material) throw new RequestError(404, '找不到这份材料。');
  const { fact, textFact } = material.sourceRef;
  const read = storageRead(tx);
  const facts = await Promise.all([fact, ...(textFact ? [textFact] : [])].map(ref =>
    read.fact(factId(ref.id), { mode: 'following' })));
  const authorized = await readable(() => Promise.all(facts.map(row => teachingRead(tx).fact(row.ref.id, { mode: 'following' }))));
  const grants = authorized?.map(readingGrant) ?? [];
  return { material, facts, source: { id, title: material.title, text: material.text, grants } };
}

function parseLiveBooks(rows: readonly LiveFactRow[]) {
  return rows.flatMap(row => {
    const page = trySync(() => parseTextbookPage(row.data));
    return !page || page.archived || !canInterrogate([row]) ? [] : [{ id: row.id, rev: row.currentRev, page }];
  });
}

async function liveBooks(tx: ReadTransaction, pageId?: unknown) {
  if (pageId !== undefined) {
    const id = typeof pageId === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(pageId) ? factId(pageId) : null;
    if (!id) return [];
    const rows = await listLiveFactRows(tx, { types: [textbookPageType], purpose: 'teaching', ids: [id] });
    return parseLiveBooks(rows);
  }
  const rows = await readObjectCatalog(tx, { types: [textbookPageType], purpose: 'teaching', order: 'changed_desc' });
  return parseLiveBooks(rows);
}

/** One batch for the shelf. Do not fetch or split every intake's full text. */
export async function sourceShelf(tx: ReadTransaction, ids: readonly FactId[]) {
  if (!ids.length) return async () => ({ learningUse: false, borrowedSliceCount: 0, lastOpenedAt: null });
  const read = snapshotFactReaders(tx)('storage', fact => fact.ref.learner === tx.learner);
  const anchors = [...ids, ...ids.map(intakeIdFor)];
  const books = parseLiveBooks(await readEdgeDirectory(tx, {
    anchors, direction: 'in', relations: ['basis', 'references'], state: 'structural',
    sourceTypes: [textbookPageType], purpose: 'teaching', order: 'changed_desc',
  }));
  const references = books.flatMap(book => book.page.basis ?? []);
  const status = await listFactsStatus(tx, [...new Set([...ids.map(intakeIdFor), ...references.map(ref => ref.id)])]);
  const byId = new Map(status.map(row => [row.id, row]));
  const permitted = new Set(await listFactIds(tx, {
    types: [materialType, intakeFactType, captureSourceType], purpose: 'teaching',
  }));
  const saved = new Set(await listFactIds(tx, { types: [intakeFactType], jsonField: ['purposePreset', 'save_only'] }));
  const originals = new Map(ids.map(id => [intakeIdFor(id), id]));
  const counts = borrowedSlices(books.flatMap(({ page }) => {
    const current = page.basis?.every(ref => {
      const row = byId.get(ref.id);
      return row?.retractedRev === null && row.type === ref.type && row.accessEpoch === ref.epoch;
    });
    if (current === false) return [];
    // Receipt patches historically used the intake document alone as their basis.
    const basis = page.basis?.map(ref => ({ ...ref, id: originals.get(ref.id) ?? ref.id }));
    return [{ ...page, ...(basis && { basis }) }];
  }));
  await read.preloadFollowing(ids.map(readingPositionId));
  return async (fact: FactSnapshot) => {
    const id = fact.ref.id;
    const document = intakeIdFor(id);
    const learningUse = permitted.has(id) && canInterrogate([readingGrant(fact)]) &&
      (!byId.has(document) || (permitted.has(document) && !saved.has(document)));
    const position = await readReadingPosition(read, id);
    return { learningUse, ...quietShelfEntry(id, learningUse ? counts : new Map(), position?.updatedAt ?? null) };
  };
}

export async function sourceReading(tx: ReadTransaction, id: string, forCompanion: boolean) {
  const { material, facts, source } = await openOriginal(tx, id);
  const shelf = await sourceShelf(tx, [factId(id)]);
  const entry = await shelf(facts[0]!);
  const learningUse = entry.learningUse && canInterrogate(source.grants);
  if (forCompanion && !learningUse && !facts.some(row => readingGrant(row).purposePreset === 'turn_only'))
    throw new RequestError(403, '这份原件尚未授权学习。');
  const interrogation = learningUse && facts[0]?.type === materialType ? sourceInterrogationView(source) : null;
  return { ...material, ...entry, learningUse, interrogation };
}

export async function interrogateSource(tx: ReadTransaction, id: string, input: Record<string, unknown>) {
  const { material, facts, source } = await openOriginal(tx, id);
  const { fact, textFact } = material.sourceRef;
  if (fact.type !== materialType || !canInterrogate(source.grants) || (await readCarePauseStatus(tx)).active)
    throw new RequestError(403, '这份原件当前不能用于教学。');
  if (input.materialRev !== fact.rev || (input.intakeRev ?? null) !== (textFact?.rev ?? null))
    throw new RequestError(409, '原件已更新，请重新选段。', 'source_revision_changed');
  const slice = groundedSlice(source, input.start, input.quote, input.action === 'quote' ? 'sentence' : 'passage');
  if (!slice) throw new RequestError(422, '选段未逐字命中原文，请重新选择同一段中的原话，摘入时仅限一句。');
  const quote = slice.body.text;
  if (input.action === 'premise') {
    const { scope, start } = input;
    if (scope !== 'selection-only' && scope !== 'authorized') throw new RequestError(400, '请确认追问范围。');
    const inquiry = { scope, start, materialRev: fact.rev, intakeRev: textFact?.rev };
    const attachment = studyAttachment({ id, title: source.title, text: quote, mode: 'ask', inquiry });
    return { kind: 'premise' as const, attachment };
  }
  if (input.action !== 'compare' && input.action !== 'quote') throw new RequestError(400, '追问方式无效。');
  const receipt = textFact && source.grants[1]?.purposePreset === 'learning'
    ? await openReceiptSource(tx, factId(id), textFact.rev) : undefined;
  const conceptId = receipt?.link && receipt.receipt.matchedConcept?.id;
  const graph = conceptId && await readKnowledgeGraph(tx, {
    conceptId, hops: 1, edgeKinds: ['explains', 'maps_to_chapter'], direction: 'both',
  }, { recipient: 'workspace', maySend: row => row.ref.learner === tx.learner }, (_source, f) => f);
  const links = new Set<string>(graph ? graph.results.filter(f => f.type === textbookPageType).map(f => f.ref.id) : []);
  const target = receipt?.target?.book;
  const books: SourceBook[] = [];
  for (const book of await liveBooks(tx, input.pageId)) {
    if (input.pageId !== undefined && book.id !== input.pageId) continue;
    const resolved = await readAvailable(() => resolveSource(tx, book.id, {
      recipient: 'workspace', maySend: row => row.ref.learner === tx.learner, rootType: textbookPageType,
    }));
    if (resolved) books.push(book);
  }
  const explicit = input.pageId !== undefined;
  const book = explicit ? books[0] : matchSourceBook(source, quote, books, links, textFact?.id);
  const aligned = book && links.has(book.id) && target?.id === book.id && target.rev === book.rev;
  if (explicit && (!book || input.pageRev !== book.rev))
    throw new RequestError(409, '教材已更新或不可用，请重新选择。', 'target_revision_changed');
  if (!book) return {
    kind: 'choose' as const,
    pages: books.flatMap(({ id, rev, page }) => {
      const last = page.blocks.at(-1);
      if (input.action === 'quote' && !last) return [];
      return [{ id, rev, title: page.title, position: quotePosition(page.blocks, last?.id) }];
    }),
  };
  const title = book.page.title;
  if (input.action === 'compare') {
    const block = aligned ? book.page.blocks.find(item => item.id === target?.blockId) : undefined;
    const passage = block?.body.kind === 'text' ? block.body.text : parallelPassage(book, quote);
    const difference = conceptId && aligned && passage
      ? compareReadingPassages({ conceptId, quote }, { conceptId, quote: passage }) : null;
    return { kind: 'compare' as const, title, passage, difference, pageId: book.id, pageRev: book.rev };
  }
  const last = book.page.blocks.at(-1);
  const blockId = last ? allocateQuoteBlockId(book.page, slice.blockId) : null;
  if (!last || !blockId) throw new RequestError(409, '教材已变化或已有这句原话。');
  const basis = facts.map(({ ref, type, accessEpoch }) => ({ id: ref.id, rev: ref.rev, type, epoch: accessEpoch }));
  const afterId = !explicit && aligned && target ? target.blockId : last.id;
  const edit = { kind: 'insert_after', afterId, blockId, body: slice.body };
  return {
    kind: 'quote' as const, title, position: quotePosition(book.page.blocks, afterId),
    revision: { id: book.id, expectedRev: book.rev, clientEditSeq: book.rev + 1, edits: [edit], basis, updateSource: 'material' },
  };
}

function quotePosition(blocks: SourceBook['page']['blocks'], afterId?: string) {
  const offset = blocks.findIndex(block => block.id === afterId);
  if (offset < 0) return '原插入位置已不可用';
  return offset === blocks.length - 1 ? '章末' : `第 ${offset + 1} 段后`;
}

/** The quote key binds the original UTF-16 offset and verbatim text. Never infer a replacement. */
export async function reviewSourceQuote(tx: ReadTransaction, revision: TextbookRevision, target: SourceBook) {
  const [edit] = revision.edits;
  if (revision.edits.length !== 1 || edit?.kind !== 'insert_after' || edit.body.kind !== 'text') return;
  const source = revision.basis?.find(ref => ref.type === materialType && edit.blockId.startsWith(`quote-${ref.id}-`));
  if (!source) return;
  const denied = () => new FactReadDeniedError('recipient', '摘录出处已不可用。');
  const current = await readable(() => openOriginal(tx, source.id)).catch(error => {
    if (error instanceof RequestError && error.status === 404) throw denied();
    throw error;
  });
  if (!current || !canInterrogate(current.source.grants)) throw denied();
  const document = revision.basis?.find(ref => ref.type === intakeFactType && ref.id === intakeIdFor(source.id));
  const read = teachingRead(tx);
  const old = await read.fact(source.id, { mode: 'pinned', rev: source.rev });
  const doc = document && await read.fact(document.id, { mode: 'pinned', rev: document.rev });
  const original = doc ? intakeTextOf(doc).text : materialTextOf(old).text;
  const quote = edit.body.text;
  if (!quote) throw denied();
  let start = original.indexOf(quote);
  while (start >= 0) {
    const key = `quote-${source.id}-${stableId(String(start), quote)}`;
    if (edit.blockId === key || edit.blockId.startsWith(key + '-')) break;
    start = original.indexOf(quote, start + 1);
  }
  if (start < 0) throw denied();
  const { text, title } = current.source;
  const pos = text.indexOf(quote);
  const changed = text !== original && (pos < 0 || pos !== text.lastIndexOf(quote));
  const { fact, textFact } = current.material.sourceRef;
  return {
    id: source.id, title, quote, position: quotePosition(target.page.blocks, edit.afterId),
    changed, priorRev: document?.rev ?? source.rev, currentRev: textFact?.rev ?? fact.rev,
    ...(changed && {
      ambiguous: pos >= 0, currentExcerpt: text.slice(start, start + quote.length).toWellFormed(),
      confirmation: stableId('retain-historical', edit.blockId, String(fact.rev), String(textFact?.rev), String(target.rev)),
    }),
  };
}
