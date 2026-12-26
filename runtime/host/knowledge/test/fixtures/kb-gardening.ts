import { factId, stableId, type Revision } from '@mangekyo/kernel/host-api';
import { buildKbGardeningPlan } from '@mangekyo/module-companion/views/kb-gardening';
import { knowledgeEdge } from '../../../companion/test/fixtures/studio-pg.ts';

export const key = (name: string) => factId(stableId('garden', name));
export const a = key('a'), b = key('b'), c = key('c'), q = key('q'), e = key('e');
export const question = '新题 $x^2$';
export const link = (id = a) => knowledgeEdge('targets_concept', 'question', q, 'concept', id);
const nowIso = '2026-03-01T00:00:00Z';
const entities = [a, b, c].map((id, i) => ({
  id, kind: 'concept' as const, canonicalName: '同名', merged_into: [b, c][i] ?? null,
}));
export const edge = { kind: 'targets_concept', fromId: q, toId: a, id: e };
const referenceVersions = new Map([a, b, c, q, e].map(id => [id, '1@0']));
const questions = [{ id: q, title: question, conceptIds: [a] }];
export const snapshot = { nowIso, entities, questions, edges: [edge], referenceVersions };

export function restoredRelationship() {
  const action = buildKbGardeningPlan(snapshot).green[0]!;
  const other = key('independent'), restored = key('restored'), moved = key('moved');
  const edges = [{ ...edge, id: restored }, { ...edge, id: other }, { ...edge, id: moved, toId: c }];
  const scan = { ...snapshot, edges, referenceVersions: new Map(referenceVersions).set(restored, '1@0') };
  const undo = { kind: 'restore_edge', repointedEdgeId: moved, originalEdge: link() };
  const row = {
    actionId: action.actionId, recordedAt: nowIso, undone: false, undoToken: 'undo', stepKey: 'key',
    result: { action: { ...action, reason: 'edge.toId', title: e }, undo },
  };
  const entries = new Map([a, b, c, q, moved].map(id => [id, {
    id, rev: 1 as Revision, accessEpoch: '0', anyLearnerRev: false, purpose: ['storage'],
    type: id === moved ? 'content.knowledgeEdge' : 'content.asset',
    data: id === moved ? link(c) : {}, sticky: false, revoked: false, retracted: false,
  }]));
  return { action, scan, row, entries, restored, other };
}
