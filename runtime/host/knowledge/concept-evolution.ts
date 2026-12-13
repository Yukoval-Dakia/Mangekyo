import {
  factId, isFactUnavailable, isRecord, readable, readFactRevHistory, readFactsWithRevs, type ExternalSourceCheck,
  type FactId, type FactReadOptions, type ReadTransaction, type snapshotFactReaders,
} from '@mangekyo/kernel/host-api';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import { readConceptAttemptEvidence, readPaperConceptQuestions } from '@mangekyo/module-activity/views/concept-evidence';
import {
  conceptMaterialSection, permitsConceptEvidence, projectConceptEvolutionCompression,
  type ConceptEvolutionCompression, type EvolutionEvidence, type EvolutionRef,
} from '@mangekyo/module-content/views/concept-evolution-compression';
import { readAuthorizedKnowledgeGraph, type EvolutionLink } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { readBlockAnnotations } from '@mangekyo/module-content/views/textbook-elastic';
import { textbookPageFrom, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { shelfExcerpt } from '@mangekyo/module-content/views/textbook-view';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { extractPassageBlocks } from './bus-surface.ts';
import { createKnowledgeGraphAccess } from './source-read.ts';

type Metadata = { author: string; sticky: boolean; currentRev: number };
type RevRow = Awaited<ReturnType<typeof readFactRevHistory>>[number];
const noteText = (data: unknown) =>
  isRecord(data) ? [data.text, data.markdown, data.body].find((v): v is string => typeof v === 'string' && !!v.trim()) : undefined;

function revisionBlockPins(data: unknown): Map<string, string> {
  const pins = new Map<string, string>();
  if (!isRecord(data) || !Array.isArray(data.blocks)) return pins;
  for (const raw of data.blocks) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || !isRecord(raw.body) || raw.body.kind !== 'text') continue;
    if (typeof raw.body.text !== 'string') continue;
    const pin = readBlockAnnotations({ id: raw.id, parentId: null, body: { kind: 'text', text: raw.body.text } }).thoughtPin;
    if (pin) pins.set(raw.id, pin);
  }
  return pins;
}

function learnerPinBlocks(history: readonly RevRow[] | undefined, targetRev: number): Set<string> {
  if (!history?.length) return new Set();
  let prev = new Map<string, string>();
  const authors = new Map<string, string>();
  for (const row of history) {
    if (row.rev > targetRev) break;
    if (row.kind !== 'value') {
      prev = new Map();
      authors.clear();
      continue;
    }
    const next = revisionBlockPins(row.data);
    for (const [id, pin] of next) {
      if (prev.get(id) !== pin) authors.set(id, row.author);
    }
    for (const id of [...authors.keys()]) {
      if (!next.has(id)) authors.delete(id);
    }
    prev = next;
  }
  return new Set([...authors.entries()].filter(([, author]) => author === 'learner').map(([id]) => id));
}

function learnerAuthoredNote(history: readonly RevRow[] | undefined, targetRev: number, meta?: Metadata): boolean {
  if (!history?.length) return meta?.author === 'learner' && meta.currentRev === targetRev;
  let prev: string | undefined;
  let author: string | undefined;
  for (const row of history) {
    if (row.rev > targetRev) break;
    if (row.kind !== 'value') {
      prev = undefined;
      author = undefined;
      continue;
    }
    const next = noteText(row.data);
    if (next !== prev) author = next ? row.author : undefined;
    prev = next;
  }
  return author === 'learner';
}

function sourceEvidence(title: string, link: EvolutionLink, meta?: Metadata, history?: readonly RevRow[]): EvolutionEvidence[] {
  const { fact, resource, blockId } = link;
  const { rev } = fact.ref;
  const page = fact.type === textbookPageType ? textbookPageFrom(fact) : undefined;
  const learnerPins = page ? learnerPinBlocks(history, rev) : new Set<string>();
  const data = isRecord(fact.value) ? fact.value : {};
  const at = [data.updatedAt, data.savedAt, data.createdAt, data.occurredAt, data.recordedAt]
    .find((v): v is string => typeof v === 'string');
  const passages = extractPassageBlocks(fact).filter(block => !blockId || block.id === blockId);
  const blocks = new Map(page?.blocks.map(b => [b.id, b]));
  const rows: EvolutionEvidence[] = [];
  for (const passage of passages) {
    const block = blocks.get(passage.id);
    const pinChild = block && block.body.kind !== 'text'
      ? page?.blocks.findLast(b =>
        b.parentId === block.id && b.body.kind === 'text' && learnerPins.has(b.id) && !!readBlockAnnotations(b).thoughtPin)
      : undefined;
    const pinBlock = pinChild ?? block;
    const pin = pinBlock && learnerPins.has(pinBlock.id) ? readBlockAnnotations(pinBlock).thoughtPin : undefined;
    const section = conceptMaterialSection(title, passage.text);
    const summary = block && shelfExcerpt([block]);
    if (rows.length && !pin && !section && (!summary || rows.some(row => row.summary))) continue;
    rows.push({
      ref: { ...resource, kind: page ? 'textbook' : 'source', rev, blockId: pinChild?.id ?? passage.id },
      purpose: fact.purpose, at, summary, section, materialKind: page ? 'textbook' : 'learner_note',
      pin: pin === '自留保护' ? undefined : pin,
    });
  }
  const note = fact.type === 'activity.organizerNote' || fact.type === 'activity.workspaceEntry';
  if (note && meta?.sticky && meta.currentRev === rev && learnerAuthoredNote(history, rev, meta) && link.explains && !blockId) {
    const text = noteText(data);
    if (text) rows.push({ ref: { ...resource, kind: 'source', rev }, purpose: fact.purpose, at, pin: text });
  }
  return rows.length ? rows : [{ ref: { ...resource, kind: page ? 'textbook' : 'source', rev }, purpose: fact.purpose, at }];
}

/** Storage permits looking up a record, not deriving an understanding from it. Reopen the whole path for teaching. */
export async function readConceptEvolution(
  tx: ReadTransaction, readers: ReturnType<typeof snapshotFactReaders>, check: ExternalSourceCheck, requirePurpose: string,
) {
  const purpose = 'teaching';
  const authorized = readers(purpose, fact => permitsConceptEvidence(fact, fact.value));
  const base = {
    ...authorized,
    fact: (id: FactId, options: FactReadOptions) => authorized.fact(id, { ...options, requirePurpose }),
  };
  const read = createExternalSourceReader(tx, { purpose, base, check, remoteOnly: true });
  const graph = await readAuthorizedKnowledgeGraph(tx, {
    ...createKnowledgeGraphAccess(tx, read, purpose, check), evolutionEvidence: true,
  });
  const result = new Map<FactId, ConceptEvolutionCompression>();
  if (!graph.evolutionLinks || !graph.nodes.length) return result;
  const ids = new Set([...graph.evolutionLinks.values()].flatMap(links => links.map(link => link.fact.ref.id)));
  const metadata = new Map<FactId, Metadata>();
  for (const row of ids.size ? await readFactsWithRevs(tx, { ids: [...ids], purpose }) : []) {
    if (permitsConceptEvidence(row, row.data)) metadata.set(row.id, row);
  }
  const historyIds = [...metadata.keys()];
  const histories = Map.groupBy(
    historyIds.length ? await readFactRevHistory(tx, { factIds: historyIds, order: 'rev_asc' }) : [],
    row => row.factId,
  );
  const papers = await readPaperConceptQuestions(tx, read, isFactUnavailable);
  const { attempts } = await readConceptAttemptEvidence(
    tx, read, graph.questionConceptLinks, isFactUnavailable, { purpose, limit: 256 },
  );
  const byConcept = Map.groupBy(attempts, attempt => attempt.conceptId);
  for (const node of graph.nodes) {
    if (node.entityKind !== 'concept') continue;
    const evidence: EvolutionEvidence[] = [];
    for (const link of graph.evolutionLinks.get(node.id) ?? []) {
      const meta = metadata.get(link.fact.ref.id);
      if (!meta) continue;
      const data = isRecord(link.fact.value) ? link.fact.value : {};
      if (link.fact.type === 'activity.intakeDocument') {
        if (data.purposePreset !== 'learning' || !isSourceFactId(data.materialId)) continue;
        const material = await readable(() => read.fact(factId(link.resource.id), { mode: 'following' }));
        if (material?.type !== materialType) continue;
        evidence.push(...sourceEvidence(node.title, { ...link, fact: material }));
      } else {
        if (link.fact.type === 'activity.organizerNote' && isRecord(data.source)) {
          const id = data.source.id;
          if (!isSourceFactId(id) || !await readable(() => read.fact(factId(id), { mode: 'following' }))) continue;
        }
        evidence.push(...sourceEvidence(node.title, link, meta, histories.get(link.fact.ref.id)));
      }
    }
    const questions = new Map<string, EvolutionRef>();
    for (const item of papers.get(node.id) ?? []) {
      if (isSourceFactId(item.id) && !await readable(() => read.fact(factId(item.id), { mode: 'following' }))) continue;
      questions.set(item.id, { ...item, kind: 'question' });
    }
    for (const item of node.questions) {
      questions.set(item.id, { ...item, kind: 'question' });
    }
    for (const ref of questions.values()) evidence.push({ ref, purpose: [purpose] });
    for (const attempt of byConcept.get(node.id) ?? []) {
      const paperId = attempt.basisRefs.find(ref => ref.type === 'activity.workbookPaper')?.id;
      const itemId = paperId && attempt.itemId ? `${paperId}#${attempt.itemId}` : undefined;
      const ref = questions.get(attempt.questionId) ?? (itemId && questions.get(itemId));
      if (!ref) continue;
      const event = {
        purpose: [purpose], at: attempt.occurredAt, questionId: ref.id,
        independent: attempt.exposure === 'independent', outcome: attempt.outcome,
      };
      evidence.push({ ...event, ref });
      if (paperId && itemId && (event.outcome === 'incorrect' || event.outcome === 'partial')) {
        evidence.push({ ...event, ref: { id: itemId, paperId, title: ref.title, kind: 'mistake' } });
      }
    }
    result.set(node.id, projectConceptEvolutionCompression(node.title, evidence));
  }
  return result;
}
