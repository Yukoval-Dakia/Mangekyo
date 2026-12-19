import { factId, readable, stableId, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { classroomFact, classroomType, type Classroom } from '@mangekyo/module-activity/views/classroom-values';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { isUlid, optionalRecord } from '@mangekyo/module-activity/views/validation';
import { assetType, checkTextbookBasis, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEndpointKind } from '@mangekyo/module-content/views/knowledge-edge';
import {
  knowledgeGraphReader, readAuthorizedKnowledgeGraph,
} from '@mangekyo/module-content/views/knowledge-graph-overview';
import { isKnowledgeUnavailable } from '@mangekyo/module-content/views/knowledge-reads';
import { purpose, teachingRead } from '../core/identity.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { createKnowledgeGraphAccess } from './source-read.ts';

export async function pageConcepts(tx: ReadTransaction, id: string) {
  const access = createKnowledgeGraphAccess(tx, teachingRead(tx), purpose);
  const graph = await readAuthorizedKnowledgeGraph(tx, { ...access, motifEvidence: true });
  const matches = (entry: { id: string }) => entry.id === id;
  return graph.nodes.filter(n => n.entityKind === 'concept' &&
    (n.chapters?.some(matches) || n.textbooks.some(matches) || n.sources.some(matches))).map(n => n.id);
}

export async function allowedConcepts(tx: ReadTransaction, ids: readonly string[], session?: string) {
  if (!ids.length) return [];
  const access = createKnowledgeGraphAccess(tx, teachingRead(tx), purpose);
  const held = await access.readHolds();
  if (session && (held.has(session) || held.has(stableId('classroom', session)))) return [];
  const read = await knowledgeGraphReader(access);
  const allowed: string[] = [];
  for (const id of new Set(ids)) {
    if (!isUlid(id)) continue;
    try {
      const fact = await read.fact(factId(id), { mode: 'following' });
      if (knowledgeEndpointKind(fact) !== 'concept') continue;
      const data = optionalRecord(fact.value);
      if (!data || data.merged_into || data.mergedInto) continue;
      if (fact.type === assetType) await checkTextbookBasis(read, parseAsset(fact.value).basis ?? []);
      else if (!await access.verifyFact(fact)) continue;
      allowed.push(id);
    } catch (error) {
      if (!isKnowledgeUnavailable(access, error)) throw error;
    }
  }
  return allowed;
}

export async function bindLessonConcepts(tx: ReadTransaction, state: Classroom): Promise<Classroom> {
  const blocks = state.handout?.blocks ?? [];
  const targets = state.conceptIds ?? [];
  const ids = blocks.flatMap(b => b.kind === 'question' ? b.snapshot.conceptIds ?? [] :
    b.kind === 'explanation' && b.conceptId ? [b.conceptId] : []);
  const allowed = new Set(await allowedConcepts(tx, [...targets, ...ids], state.sessionId));
  const visible = targets.filter(id => allowed.has(id));
  const conceptIds = visible.length > 4 ? [] : visible;
  const bound = blocks.map(b => {
    if (b.kind === 'explanation' && b.conceptId && !allowed.has(b.conceptId)) {
      const { conceptId: _, ...rest } = b;
      return rest;
    }
    if (b.kind !== 'question') return b;
    const { conceptId, ...rest } = b.snapshot;
    const selected = (rest.conceptIds ?? conceptIds).filter(id => allowed.has(id));
    const snapshot = { ...rest, conceptIds: selected, ...(conceptId && selected.includes(conceptId) && { conceptId }) };
    return { ...b, snapshot };
  });
  return { ...state, conceptIds, ...(state.handout && { handout: { ...state.handout, blocks: bound } }) };
}

export async function interactionConcepts(tx: ReadTransaction, session: string, turn: string) {
  const read = teachingRead(tx);
  const origin = await readable(() => read.fact(factId(turn), { mode: 'following' }));
  if (origin?.type !== 'activity.studyTurn') return [];
  const data = studyTurn(origin.value);
  if (data.classroom?.mode !== 'chat' || data.sessionId !== session || data.turnOnly) return [];
  const room = await read.fact(factId(stableId('classroom', session)), { mode: 'following' });
  if (room.type !== classroomType || (await listMemoryHolds(tx)).has(turn)) return [];
  const state = await bindLessonConcepts(tx, classroomFact(room.value));
  if (state.sessionId !== session || state.status !== 'active' || state.lastTurnId !== turn) return [];
  const id = data.classroom.blockId ?? state.handout?.activeBlockId;
  const block = state.handout?.blocks.find(b => b.id === id);
  if (id && (!block || block.status === 'skipped')) return [];
  if (block?.kind === 'question') return block.snapshot.conceptIds ?? [];
  if (block?.kind === 'explanation' && block.conceptId) return [block.conceptId];
  return state.conceptIds ?? [];
}
