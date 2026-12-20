import {
  commandId, factId, isFactUnavailable, readEdgeDirectory, readFactsWithRevs, readObjectCatalog,
  type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  buildCaptureLearnabilityReceipt, captureActions, type CaptureBook, type CaptureReceiptConceptEntry,
} from '@mangekyo/module-capture/views/capture-receipt';
import { intakeDocument, intakeFactType, materialType, type IntakeExtraction } from '@mangekyo/module-capture/views/intake-document';
import {
  assetType, checkQuestionTeachingSources, parseAsset, parseTextbookPage, textbookPageType,
} from '@mangekyo/module-content/views/asset-contract';
import {
  createKnowledgeEdgeCommand, knowledgeEdgeType, parseKnowledgeEdge, readEdgeSources, withdrawKnowledgeEdgeCommand, type KnowledgeEdge,
} from '@mangekyo/module-content/views/knowledge-edge';
import { matchBoardTopic, sameDiscipline } from '@mangekyo/module-content/views/entity-resolver';
import type { ReceiptConceptClaim } from '@mangekyo/module-content/views/intake-question-bank';
import { knowledgeNameId } from '@mangekyo/module-content/views/knowledge-entity';
import { compact, sourceUseOf } from '@mangekyo/module-content/views/parse';
import { classifyBlockLayer, extractBlockSummaryText, parseBlockInlineMetadata } from '@mangekyo/module-content/views/textbook-elastic';
import { chapterConceptPair } from '@mangekyo/module-content/views/textbook-mastery-pulse';
import { checkStudioExternalFact } from './external-source-host.ts';
import { intakeIdFor, purpose, RequestError, stableId, teachingRead, ulidExact } from './identity.ts';
import type { HostCommandInput, LearnerHost } from './learner-host.ts';
import { propose_revision } from './propose-revision.ts';
import { trySync } from './read-support.ts';
import { conceptScopes, reservedConceptNames } from './intake-concepts.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { digest } from './intake-lifecycle.ts';
import { projectVoiceSource, voiceSource } from './intake-voice-source.ts';

const scopeFor = (id: string) => `交入概念包/${id}`;

async function sourcesAllowed(tx: ReadTransaction, value: Parameters<typeof checkQuestionTeachingSources>[1]) {
  const read = teachingRead(tx);
  try {
    await checkQuestionTeachingSources({
      async fact(...args) {
        const source = await read.fact(...args);
        await checkStudioExternalFact(tx, source, purpose, 'learner');
        return source;
      },
    }, value);
    return true;
  } catch {
    return false;
  }
}

async function edgeAllowed(tx: ReadTransaction, edge: KnowledgeEdge) {
  try {
    const sources = await readEdgeSources({ learner: tx.learner, read: teachingRead(tx) }, edge, purpose);
    for (const source of sources.values()) await checkStudioExternalFact(tx, source, purpose, 'learner');
    return true;
  } catch {
    return false;
  }
}

async function conceptCatalog(tx: ReadTransaction, discipline?: string) {
  const rows = await readObjectCatalog(tx, { types: [assetType], subkinds: ['concept'], purpose, order: 'id' });
  const held = await listMemoryHolds(tx);
  const scopes = await conceptScopes(tx, rows, purpose, held);
  const catalog: CaptureReceiptConceptEntry[] = [];
  for (const { id, data } of rows) {
    const scope = scopes.get(id);
    if (held.has(id) || scope === null || !sameDiscipline({ discipline }, { discipline: scope })) continue;
    const asset = trySync(() => parseAsset(data));
    if (asset?.basis?.some(b => held.has(b.id))) continue;
    if (asset?.kind !== 'concept' || asset.merged_into || !(await sourcesAllowed(tx, asset))) continue;
    catalog.push({ id, title: asset.title, aliases: asset.aliases });
  }
  return catalog;
}

async function bookFor(tx: ReadTransaction, concept: { id: string | null; title: string }) {
  const targets = new Map<string, string | undefined>();
  if (concept.id) {
    const edges = await readEdgeDirectory(tx, {
      anchors: [concept.id], direction: 'both', relations: ['explains', 'maps_to_chapter'],
      purpose, order: 'changed_desc',
    });
    for (const { data } of edges) {
      const edge = trySync(() => parseKnowledgeEdge(data));
      if (!edge) continue;
      const id = (edge.from.kind === 'chapter' ? edge.from : edge.to).sourceUse.id;
      const pair = chapterConceptPair(edge, id);
      if (pair?.concept.sourceUse.id === concept.id && !targets.has(id) && await edgeAllowed(tx, edge)) {
        targets.set(id, pair.chapter.blockId);
      }
    }
  }
  const pages = await readFactsWithRevs(tx, {
    types: [textbookPageType], purpose,
    ...(targets.size ? { ids: [...targets.keys()] } : { jsonField: ['title', concept.title] as const }),
  });
  for (const row of pages) {
    const page = trySync(() => parseTextbookPage(row.data));
    if (!page || page.archived || !(await sourcesAllowed(tx, page))) continue;
    const blockId = targets.get(row.id);
    const block = blockId ? page.blocks.find(b => b.id === blockId) : page.blocks.at(-1);
    if (!block) continue;
    const sticky = row.sticky || !!parseBlockInlineMetadata(block).thoughtPin || classifyBlockLayer(block) === 'thought_note';
    const book: CaptureBook = { id: row.id, rev: row.currentRev, title: page.title, blockId: block.id, sticky };
    return { book, before: extractBlockSummaryText(block.body).slice(0, 400) };
  }
  return undefined;
}

export function voiceReceiptDocument(fact: FactSnapshot, source: NonNullable<ReturnType<typeof voiceSource>>, pending = false) {
  const { id, title, text, purposePreset } = projectVoiceSource(fact, source);
  const bytes = Buffer.from(text);
  const extraction: IntakeExtraction = {
    status: pending ? 'pending' : 'ok', method: 'learner', text, error: null, warnings: [],
    characterCount: text.length, truncated: false, pages: null,
  };
  return {
    materialId: id, title, purposePreset, extraction, learnerNote: '',
    original: { name: '口述转写.txt', mediaType: 'text/plain' as const, size: bytes.length, sha256: digest(bytes) },
  };
}

type ReceiptDocument = Pick<
  ReturnType<typeof intakeDocument>, 'materialId' | 'title' | 'purposePreset' | 'original' | 'extraction' | 'learnerNote'
>;

export async function projectReceipt(
  tx: ReadTransaction, document: ReceiptDocument, learningUse: boolean, sourceId = intakeIdFor(document.materialId),
) {
  const input = { learningUse, document };
  if (!learningUse || document.purposePreset !== 'learning') {
    const receipt = buildCaptureLearnabilityReceipt(input);
    return { receipt: { ...receipt, canUpgradeToLearning: sourceId !== document.materialId && receipt.canUpgradeToLearning } };
  }
  const concepts = await conceptCatalog(tx, document.extraction.drafts?.subject ?? undefined);
  const scope = scopeFor(document.materialId);
  const candidateLinks = await readEdgeDirectory(tx, {
    anchors: [sourceId], direction: 'out', relations: ['related_to'], purpose, order: 'changed_desc',
  });
  const link = candidateLinks.find(row => trySync(() => parseKnowledgeEdge(row.data))?.scope === scope);
  const edge = link && trySync(() => parseKnowledgeEdge(link.data));
  const linked = edge?.kind === 'related_to' && edge.from.kind === 'source' && edge.to.kind === 'concept'
    && edge.from.sourceUse.id === sourceId && await edgeAllowed(tx, edge)
    ? concepts.find(c => c.id === edge.to.sourceUse.id) : undefined;
  const receipt = buildCaptureLearnabilityReceipt({ ...input, concepts, ...(linked ? { linked } : {}) });
  if (receipt.state !== 'learning') return { receipt };
  const target = receipt.suggestedActions[0].kind === 'merge_textbook' ? await bookFor(tx, receipt.matchedConcept) : undefined;
  const suggestedActions = captureActions(receipt.fragmentKind, receipt.matchedConcept, target?.book);
  return { receipt: { ...receipt, suggestedActions }, target, concepts, link: linked ? link : undefined };
}

export async function openReceiptSource(tx: ReadTransaction, id: FactId, expectedRev: unknown) {
  const read = teachingRead(tx);
  const open = (key: FactId) => read.fact(key, { mode: 'following' }).catch(error => {
    if (isFactUnavailable(error)) throw new RequestError(403, '这份原件尚未授权学习。');
    throw error;
  });
  const material = await open(id);
  const voice = voiceSource(material);
  if (voice) {
    if (material.ref.rev !== expectedRev) throw new RequestError(409, '原件已变化，请刷新后重试。');
    const doc = voiceReceiptDocument(material, voice);
    return { source: material, doc, ...await projectReceipt(tx, doc, true, id) };
  }
  const source = await open(intakeIdFor(id));
  if (material.type !== materialType || source.type !== intakeFactType || source.ref.rev !== expectedRev)
    throw new RequestError(409, '原件已变化，请刷新后重试。');
  const doc = intakeDocument(source.value);
  if (doc.materialId !== id || doc.purposePreset !== 'learning') throw new RequestError(403, '请先授权学习。');
  return { source, doc, ...await projectReceipt(tx, doc, true) };
}

export async function linkReceiptConcept(
  tx: ReadTransaction, id: FactId, input: Record<string, unknown>,
  send: (cmd: HostCommandInput, claim?: ReceiptConceptClaim) => Promise<unknown>,
) {
  const { source, doc, receipt, concepts, link } = await openReceiptSource(tx, id, input.expectedRev);
  if (receipt.state !== 'learning' || !concepts) throw new RequestError(403, '请先授权学习。');
  const selected = input.conceptId;
  const from = sourceUseOf(source);
  const key = stableId('capture-link', id, String(from.rev), link?.id ?? '', String(selected));
  let concept: FactSnapshot;
  if (selected === null && receipt.matchedConcept.isNewTopic && input.title === receipt.matchedConcept.title) {
    const entityId = factId(stableId('capture-topic', key));
    const nameId = await knowledgeNameId('concept', input.title);
    const reserved = await reservedConceptNames(tx, [nameId]);
    const discipline = doc.extraction.drafts?.subject ?? undefined;
    await send({
      type: 'content.createKnowledgeEntity', purpose, id: commandId(stableId('capture-create', key)),
      input: {
        id: entityId, purpose, entity: { kind: 'concept', canonicalName: input.title, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason: '本人确认收进新概念包', candidates: [], sourceUses: [from] },
      },
    }, { claimName: !reserved.has(nameId), ...compact({ discipline }) });
    concept = await teachingRead(tx).fact(entityId, { mode: 'following' });
  } else {
    if (typeof selected !== 'string' || !ulidExact.test(selected) || !concepts.some(c => c.id === selected))
      throw new RequestError(403, '请选择已授权学习的概念。');
    if (link && selected === receipt.matchedConcept.id) return;
    concept = await teachingRead(tx).fact(factId(selected), { mode: 'following' });
  }
  if (link) await send({
    type: withdrawKnowledgeEdgeCommand, purpose, id: commandId(stableId('capture-relink', key)),
    input: { id: link.id, expectedRev: link.currentRev },
  });
  const to = sourceUseOf(concept);
  await send({
    type: createKnowledgeEdgeCommand, purpose, id: commandId(stableId('capture-edge', key)),
    input: {
      id: stableId('capture-membership', key), purpose,
      edge: {
        kind: 'related_to', scope: scopeFor(id), sourceUses: [from, to],
        from: { kind: 'source', sourceUse: from }, to: { kind: 'concept', sourceUse: to },
      },
    },
  });
}

export const boardScope = '课堂板书原图';
export const boardProposalId = (from: KnowledgeEdge['from']['sourceUse']) =>
  stableId('board-link', from.id, String(from.rev), from.accessEpoch);

async function boardTarget(
  tx: ReadTransaction, primaryHints: readonly string[], anchorHints: readonly string[], discipline?: string,
) {
  const concepts = await conceptCatalog(tx, discipline);
  let candidates: { id: string; title: string }[] | undefined;
  for (const hints of [primaryHints, anchorHints]) {
    if (!hints.length) continue;
    const conceptMatch = matchBoardTopic(hints, concepts);
    const conceptId = conceptMatch === 'ambiguous' ? undefined : conceptMatch;
    const concept = concepts.find(c => c.id === conceptId);
    let book = concept && (await bookFor(tx, concept))?.book;
    if (!book) {
      candidates ??= (await readObjectCatalog(tx, { types: [textbookPageType], purpose })).flatMap(({ id, data }) => {
        const page = trySync(() => parseTextbookPage(data));
        return page && !page.archived ? [{ id, title: page.title }] : [];
      });
      const pageMatch = matchBoardTopic(hints, candidates);
      if (pageMatch && pageMatch !== 'ambiguous') {
        const match = candidates.find(c => c.id === pageMatch);
        if (match) book = (await bookFor(tx, { id: null, title: match.title }))?.book;
      }
      if (!book && !conceptId) {
        if (conceptMatch === 'ambiguous' || pageMatch === 'ambiguous') return;
        continue;
      }
    }
    return book || conceptId ? { book, conceptId } : undefined;
  }
  return undefined;
}

export async function proposeBoardLink(
  tx: ReadTransaction, id: FactId, handle: ReturnType<LearnerHost['boundHandler']>,
) {
  const read = teachingRead(tx);
  const open = (key: FactId) => read.fact(key, { mode: 'following' });
  const [material, source] = await Promise.all([open(id), open(intakeIdFor(id))]);
  if (material.type !== materialType || source.type !== intakeFactType) return;
  const { extraction, purposePreset, materialId, title } = intakeDocument(source.value);
  if (materialId !== id || purposePreset !== 'learning' || extraction.artifactKind !== 'board_or_notes') return;
  const { drafts, pageExtractions, spatialAnchors } = extraction;
  const primaryHints = [
    drafts?.chapterTitle, drafts?.chapterId, drafts?.paperTitle, title,
    ...pageExtractions?.flatMap(p => [p.chapterTitle, p.chapterId, p.paperTitle]) ?? [],
  ].filter((s): s is string => !!s?.trim());
  const anchorHints = spatialAnchors?.map(a => a.summary).filter(s => s.trim()) ?? [];
  const target = await boardTarget(tx, primaryHints, anchorHints, drafts?.subject ?? undefined);
  if (!target) return;
  const { book, conceptId } = target;
  const from = sourceUseOf(source);
  const to = sourceUseOf(await open(factId(book?.id ?? conceptId!)));
  const sourceUses = [from, sourceUseOf(material), to];
  if (book && conceptId) sourceUses.push(sourceUseOf(await open(conceptId)));
  const key = boardProposalId(from);
  await propose_revision(handle, {
    id: commandId(key), actor: 'companion', purpose, type: createKnowledgeEdgeCommand,
    input: {
      id: stableId('board-edge', key), purpose,
      edge: {
        scope: boardScope, kind: book ? 'maps_to_chapter' : 'related_to', sourceUses,
        from: { kind: 'source', sourceUse: from }, to: { kind: book ? 'chapter' : 'concept', sourceUse: to },
      },
    },
  }, { review: true });
}
