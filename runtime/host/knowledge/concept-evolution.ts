import {
  factId, isFactUnavailable, isRecord, readable, readFactsWithRevs, type ExternalSourceCheck, type FactId, type ReadTransaction,
  type FactReadOptions, type snapshotFactReaders,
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
function sourceEvidence(title: string, link: EvolutionLink, meta?: Metadata): EvolutionEvidence[] {
  const { fact, resource, blockId } = link;
  const { rev } = fact.ref;
  const mine = meta?.author === 'learner' && meta.currentRev === rev;
  const page = fact.type === textbookPageType ? textbookPageFrom(fact) : undefined;
  const data = isRecord(fact.value) ? fact.value : {};
  const at = [data.updatedAt, data.savedAt, data.createdAt, data.occurredAt, data.recordedAt]
    .find((v): v is string => typeof v === 'string');
  const passages = extractPassageBlocks(fact).filter(block => !blockId || block.id === blockId);
  const blocks = new Map(page?.blocks.map(b => [b.id, b]));
  const rows: EvolutionEvidence[] = [];
  for (const passage of passages) {
    const block = blocks.get(passage.id);
    const pinChild = mine && block && block.body.kind !== 'text'
      ? page?.blocks.findLast(b => b.parentId === block.id && b.body.kind === 'text' && !!readBlockAnnotations(b).thoughtPin)
      : undefined;
    const pinBlock = pinChild ?? block;
    const pin = mine && pinBlock ? readBlockAnnotations(pinBlock).thoughtPin : undefined;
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
  if (note && mine && meta.sticky && link.explains && !blockId) {
    const text = [data.text, data.markdown, data.body].find((v): v is string => typeof v === 'string' && !!v.trim());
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
        evidence.push(...sourceEvidence(node.title, link, meta));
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
