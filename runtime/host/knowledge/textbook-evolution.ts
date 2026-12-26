import { isDeepStrictEqual } from 'node:util';
import {
  commandId, factId, FactReadDeniedError, listLiveFactRows, readObjectCatalog, readRecordedCommand, stableId,
  type CommandReceipt, type FactSnapshot, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { handoutBlockToTextbookBlock, type HandoutBlock } from '@mangekyo/module-activity/views/classroom-handout';
import { normalizeKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import { dedupeBy, sourceUseOf } from '@mangekyo/module-content/views/parse';
import { textbookGrowthLimit, textbookSupplement } from '@mangekyo/module-content/views/textbook-authoring';
import type { TextbookRevision } from '@mangekyo/module-content/views/textbook-edits';
import {
  parseTextbookPage, textbookBodyReference, textbookPageType, type TextbookBlock, type TextbookPage,
} from '@mangekyo/module-content/views/textbook-page';
import { RequestError, toWitness, ulidExact } from '../core/identity.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { readKnowledgeGraph, resolveSource } from './source-read.ts';

const unavailable = () => new RequestError(404, '课堂或教材来源不可用。');
const duplicate = () => new RequestError(409, '这段内容已收进教材，请刷新查看。', 'already_distilled');
const conceptOf = (b: HandoutBlock) => b.kind === 'question' ? b.snapshot.conceptId
  : b.kind === 'explanation' ? b.conceptId : undefined;

export function assertTextbookUnheld(
  held: ReadonlySet<string>, id: string, page: TextbookPage, revision?: TextbookRevision,
) {
  const check = (source?: string) => {
    if (source && held.has(source)) throw new FactReadDeniedError('recipient', '教材或其来源已暂缓使用。');
  };
  check(id);
  check(page.parentPageId);
  for (const source of [...(page.basis ?? []), ...(revision?.basis ?? [])]) check(source.id);
  for (const { body } of page.blocks) check(textbookBodyReference(body)?.fact.id);
  for (const edit of revision?.edits ?? []) {
    if ('body' in edit) check(textbookBodyReference(edit.body)?.fact.id);
    if (edit.kind === 'learner_reflection_pin') {
      check(edit.sourceId);
      check(edit.conceptId);
    }
  }
}

function lessonTitle(topic: string, block: HandoutBlock, blocks: readonly HandoutBlock[]) {
  const title = block.title.trim();
  const ordinal = `第 ${blocks.findIndex(item => item.id === block.id) + 1} 段`;
  if ([...topic].length <= 24) return topic;
  if (title && [...title].length <= 24)
    return blocks.some(item => item.id !== block.id && item.title.trim() === title) ? `${title} · ${ordinal}` : title;
  return `课堂摘录 · ${ordinal}`;
}

export async function planLessonPage(tx: ReadTransaction, input: {
  room: FactSnapshot; topic: string; block: HandoutBlock; blocks: readonly HandoutBlock[];
  requestId: string; target: string | undefined; sources: readonly FactSnapshot[];
}) {
  const { room, topic, block, sources, target } = input;
  const held = await listMemoryHolds(tx);
  if ([room, ...sources].some(f => held.has(f.ref.id))) throw unavailable();
  const access = { recipient: 'workspace' as const, maySend: (f: FactSnapshot) => !held.has(f.ref.id) };
  const key = commandId(stableId('classroom-textbook', tx.learner, input.requestId));
  const { id: blockId, body } = handoutBlockToTextbookBlock(room.ref.id, block);
  const prior = await readRecordedCommand(tx, key);
  type RecordedLesson = { id: string; page?: TextbookPage; edits?: { blockId: string }[] };
  const original = (prior?.input as { input: RecordedLesson } | undefined)?.input;
  if (prior && (prior.state !== 'done' || !original || (target && original.id !== target) ||
      (original.page?.blocks[0]?.id ?? original.edits?.[0]?.blockId) !== blockId)) throw duplicate();

  // Diagrams have no concept field. Only inherit an unambiguous, already taught anchor.
  const taught = new Set(input.blocks.flatMap(b =>
    b.kind === 'explanation' && b.status === 'presented' && b.frozenAtRev && b.conceptId ? [b.conceptId] : []));
  const conceptId = conceptOf(block) ?? (taught.size === 1 ? [...taught][0] : undefined);
  if (conceptId && (!ulidExact.test(conceptId) || held.has(conceptId))) throw unavailable();
  const graph = conceptId && await readKnowledgeGraph(tx, {
    conceptId, hops: 1, edgeKinds: ['explains', 'maps_to_chapter'], direction: 'both',
  }, access, (_source, f) => f);
  const concept = graph && graph.results.find(f => f.ref.id === conceptId);
  if (conceptId && !concept) throw unavailable();
  const linked = new Set(graph ? graph.results.filter(f => f.type === textbookPageType).map(f => f.ref.id) : []);
  const name = normalizeKnowledgeName(topic);
  const specified = original?.id ?? target;
  const rows = specified
    ? await listLiveFactRows(tx, { types: [textbookPageType], purpose: 'teaching', ids: [factId(specified)] })
    : await readObjectCatalog(tx, { types: [textbookPageType], purpose: 'teaching', order: 'changed_desc' });
  const matches = rows.flatMap(row => {
    if (held.has(row.id)) return [];
    const page = parseTextbookPage(row.data);
    if (page.archived) return [];
    const title = normalizeKnowledgeName(page.title);
    const rank = page.blocks.some(b => b.id === blockId) ? 0 : linked.has(row.id) ? 1
      : title === name || (page.tags?.includes('课堂沉淀') && title.startsWith(name + ' · ')) ? 2 : 3;
    return specified || rank < 3 ? [{ row, page, rank }] : [];
  }).sort((a, b) => a.rank - b.rank);
  const witnesses = [room, ...sources, ...(concept ? [concept] : [])].map(f => toWitness(f));
  const basis = dedupeBy(witnesses, b => `${b.id}:${b.rev}`);
  const write = (type: string, payload: Json) => ({
    blockId, command: { type, input: payload, actor: 'learner' as const, purpose: 'teaching', id: key },
  });
  for (const { row, page } of matches) {
    if (!await resolveSource(tx, row.id, access)) continue;
    const { id, currentRev } = row;
    const existing = page.blocks.find(b => b.id === blockId);
    if (prior) {
      if (!existing) throw unavailable();
      const ref = (prior.receipt as CommandReceipt).wrote.find(w => w.id === id);
      if (!ref || !isDeepStrictEqual(existing.body, body)) throw duplicate();
      return { blockId, replay: ref };
    }
    if (existing) {
      if (target || !isDeepStrictEqual(existing.body, body)) throw duplicate();
      return { blockId, replay: { learner: tx.learner, id, rev: currentRev } };
    }
    if (page.blocks.some(b => isDeepStrictEqual(b.body, body))) throw duplicate();
    const limit = textbookGrowthLimit(currentRev, page.blocks, [body]);
    if (limit) throw new RequestError(409, '请先精简或拆分此章节，再收进教材。', limit);
    return write('content.reviseTextbookPage', {
      id, expectedRev: currentRev, clientEditSeq: currentRev + 1, basis, updateSource: 'material',
      edits: [textbookSupplement(page.blocks, blockId, body)],
    });
  }
  if (specified) throw unavailable();

  const companion = input.blocks.find(b => b.id !== block.id && b.kind === 'explanation' && !b.distilledToPageId &&
    b.status === 'presented' && b.frozenAtRev && b.markdown.trim() && (!b.conceptId || b.conceptId === conceptId) &&
    (block.kind !== 'explanation' || block.markdown.trim() !== b.markdown.trim()));
  if (!companion) throw new RequestError(409, '请再学习一段相关讲解后收进教材。', 'insufficient_evidence');
  const second = handoutBlockToTextbookBlock(room.ref.id, companion);
  const blocks: TextbookBlock[] = [
    { id: blockId, parentId: null, body }, { id: second.id, parentId: blockId, body: second.body },
  ];
  const limit = textbookGrowthLimit(0, [], blocks.map(b => b.body));
  if (limit) throw new RequestError(409, '课堂内容过长，请先拆分章节。', limit);
  const id = factId(stableId('classroom-page', key));
  const pageUse = { id, rev: 1, accessEpoch: '0' };
  const authoredEdges = concept ? [{
    id: stableId('classroom-explains', id, concept.ref.id), purpose: 'teaching',
    edge: {
      kind: 'explains', scope: topic, from: { kind: 'chapter', sourceUse: pageUse },
      to: { kind: 'concept', sourceUse: sourceUseOf(concept) }, sourceUses: [pageUse, sourceUseOf(concept)],
    },
  }] : [];
  return {
    companionId: companion.id,
    ...write('content.createTextbookPage', {
      id, clientEditSeq: 1, purpose: ['storage', 'teaching'], authoredEdges,
      page: { title: lessonTitle(topic, block, input.blocks), blocks, tags: ['课堂沉淀'], basis, updateSource: 'material' },
    }),
  };
}
