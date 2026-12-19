import { listLiveFactRows, type FactId } from '@mangekyo/kernel';
import { knowledgeEdgeType } from './knowledge-edge.ts';
import type { ContentReadScope } from './knowledge-graph-overview.ts';

export const syncIntakeQuestionGraphCommand = 'content.syncIntakeQuestionGraph';
export const intakeGraphSteps = ['rebind_concepts', 'teach_concepts', 'rebind_edges', 'teach_edges'] as const;
export type IntakeGraphStep = (typeof intakeGraphSteps)[number];

export async function listIntakeQuestionEdgeIds(tx: ContentReadScope, questionIds: readonly FactId[]) {
  const ids: FactId[] = [];
  for (const id of new Set(questionIds)) {
    const rows = await listLiveFactRows(tx, {
      types: [knowledgeEdgeType], purpose: 'storage', order: 'id', jsonField: [['from', 'sourceUse', 'id'], id],
    }, true);
    ids.push(...rows.map(row => row.id));
  }
  return ids;
}
