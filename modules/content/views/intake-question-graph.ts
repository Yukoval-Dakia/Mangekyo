import { listLiveFactRows, type FactId } from '@mangekyo/kernel';
import { intakeConceptScope } from './intake-question-bank.ts';
import { knowledgeEdgeType } from './knowledge-edge.ts';
import type { ContentReadScope } from './knowledge-graph-overview.ts';
import { isPlainObject } from './parse.ts';

export const syncIntakeQuestionGraphCommand = 'content.syncIntakeQuestionGraph';
export const intakeGraphSteps = ['rebind_concepts', 'teach_concepts', 'rebind_edges', 'teach_edges'] as const;
export type IntakeGraphStep = (typeof intakeGraphSteps)[number];

const endpointSourceId = (e: unknown) =>
  isPlainObject(e) && isPlainObject(e.sourceUse) && typeof e.sourceUse.id === 'string' ? e.sourceUse.id : undefined;

export async function listIntakeQuestionEdgeIds(tx: ContentReadScope, questionIds: readonly FactId[]) {
  const rows = await listLiveFactRows(tx, { types: [knowledgeEdgeType], purpose: 'storage', order: 'id' });
  const questionSet = new Set<string>(questionIds);
  const matchIds = new Set<string>(questionIds);
  for (const { data } of rows) {
    if (!isPlainObject(data) || data.kind !== 'targets_concept' || data.scope !== intakeConceptScope) continue;
    const fromId = endpointSourceId(data.from);
    const toId = endpointSourceId(data.to);
    if (fromId && questionSet.has(fromId) && toId) matchIds.add(toId);
  }
  return rows
    .filter(({ data }) => isPlainObject(data) && Array.isArray(data.sourceUses) &&
      data.sourceUses.some(w => isPlainObject(w) && typeof w.id === 'string' && matchIds.has(w.id)))
    .map(row => row.id);
}
