import {
  factId, isRecord, listLiveFactRows, readable, snapshotFactReaders,
  type ExternalSourceCheck, type FactId, type FactReadOptions, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { isExternalSourceData } from '@mangekyo/module-capture/views/source';
import { permitsConceptEvidence } from '@mangekyo/module-content/views/concept-evolution-compression';
import type { AuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import {
  fragmentTypes, matchRecentFragments, projectRecentHomedFragments, recentCapture, recentLearningFragments,
} from '@mangekyo/module-content/views/recent-fragment-homing';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { permittedMaterialIds } from '../core/learning-materials.ts';
import { listMemoryHolds } from './memory-holds.ts';

export async function conceptTeachingReader(
  tx: ReadTransaction, readers: ReturnType<typeof snapshotFactReaders>, check: ExternalSourceCheck,
  requirePurpose: string, asOfMs: number, sourceIds?: readonly string[],
) {
  const purpose = 'teaching';
  const held = await listMemoryHolds(tx);
  const rows = await listLiveFactRows(tx, { types: fragmentTypes, purpose, ...(sourceIds && { ids: sourceIds }) });
  const allowed = await permittedMaterialIds(tx, rows, asOfMs, held);
  const permitsMaterial = (fact: FactSnapshot) => !fragmentTypes.includes(fact.type) || allowed.has(fact.ref.id);
  const permitsGraphFact = (fact: FactSnapshot) => permitsMaterial(fact) ||
    (fact.type === 'capture.source' && isExternalSourceData(fact.value) && !held.has(fact.ref.id));
  const authorized = readers(purpose, fact => !held.has(fact.ref.id) && permitsMaterial(fact) && permitsConceptEvidence(fact, fact.value));
  const base = {
    ...authorized,
    fact: (id: FactId, options: FactReadOptions) => authorized.fact(id, { ...options, requirePurpose }),
  };
  const read = createExternalSourceReader(tx, { purpose, base, check, remoteOnly: true });
  const ids = new Set(rows.filter(row => allowed.has(row.id) && recentCapture(row.data, asOfMs)).map(row => String(row.id)));
  const recent = rows.filter(row => ids.has(row.id) || (
    allowed.has(row.id) && row.type === 'activity.intakeDocument' && isRecord(row.data) && ids.has(String(row.data.materialId))
  ));
  const intakeIds = rows.filter(row => row.type === 'activity.intakeDocument' && allowed.has(row.id)).map(row => row.id);
  return { read, recent, permitsGraphFact, intakeIds, held };
}

export async function openRecentFragments(
  { read, recent }: Awaited<ReturnType<typeof conceptTeachingReader>>, asOfMs: number,
) {
  await read.preloadFollowing(recent.map(r => r.id));
  const facts = new Map<string, typeof recent[number]>();
  for (const row of recent) {
    const current = await readable(() => read.fact(row.id, { mode: 'following' }));
    if (current) facts.set(row.id, { ...row, data: current.value });
    else if (row.type === 'activity.intakeDocument' && isRecord(row.data)) {
      facts.set(row.id, { ...row, purpose: [] });
    }
  }
  return { facts, fragments: recentLearningFragments(facts, asOfMs) };
}

export async function readHomedGroups(
  graph: AuthorizedKnowledgeGraph, reader: Awaited<ReturnType<typeof conceptTeachingReader>>, asOfMs: number,
) {
  const { fragments } = await openRecentFragments(reader, asOfMs);
  const concepts = graph.nodes.filter(n => n.entityKind === 'concept').map(node => {
    const linkedIds = new Set<string>();
    const absorbedIds = new Set<string>();
    for (const { fact } of graph.evolutionLinks?.get(node.id) ?? []) {
      linkedIds.add(fact.ref.id);
      if (fact.type !== 'content.textbookPage' || !isRecord(fact.value) || !Array.isArray(fact.value.basis)) continue;
      for (const ref of fact.value.basis) if (isRecord(ref) && typeof ref.id === 'string') absorbedIds.add(ref.id);
    }
    return { ...node, linkedIds, absorbedIds };
  });
  const groups = matchRecentFragments(concepts, fragments);
  return new Map([...groups].map(([id, items]) => [factId(id), projectRecentHomedFragments(items)]));
}
