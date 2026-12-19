import { factId, readable, stableId, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { classroomFact, classroomType, type Classroom } from '@mangekyo/module-activity/views/classroom-values';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { optionalRecord } from '@mangekyo/module-activity/views/validation';
import { knowledgeEndpointKind } from '@mangekyo/module-content/views/knowledge-edge';
import { readAuthorizedKnowledgeGraph } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { purpose, teachingRead } from '../core/identity.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { createKnowledgeGraphAccess } from './source-read.ts';

export async function pageConcepts(tx: ReadTransaction, id: string) {
  const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, teachingRead(tx), purpose));
  return graph.nodes.filter(n => n.chapters?.some(c => c.id === id) || n.sources.some(s => s.id === id)).map(n => n.id);
}

export async function allowedConcepts(tx: ReadTransaction, ids: readonly string[], session?: string) {
  if (!ids.length) return [];
  const held = await listMemoryHolds(tx);
  if (session && (held.has(session) || held.has(stableId('classroom', session)))) return [];
  const read = teachingRead(tx);
  const access = createKnowledgeGraphAccess(tx, read, purpose, undefined, undefined, held);
  const allowed: string[] = [];
  for (const id of new Set(ids)) {
    if (held.has(id)) continue;
    const fact = await readable(() => read.fact(factId(id), { mode: 'following' }));
    if (!fact || knowledgeEndpointKind(fact) !== 'concept') continue;
    const data = optionalRecord(fact.value);
    if (data && !data.merged_into && !data.mergedInto && await access.verifyFact(fact)) allowed.push(id);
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
