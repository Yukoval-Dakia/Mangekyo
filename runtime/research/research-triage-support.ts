import type { ReadTransaction, Tick } from '../../kernel/src/index.ts';
import { readTodo, type TodoSpec } from '../../kernel/src/work/todos.ts';
import { readLearningOverview } from '../../modules/activity/learning-overview.ts';
import { researchPurpose } from '../../modules/companion/research.ts';
import { prepareResearchTriageEngine, type TriageEnginePorts } from '../../modules/companion/research-triage-engine.ts';
import { goalType } from '../../modules/plan/goal-values.ts';
import { organizerTaskType } from '../../modules/plan/organizer-task-values.ts';
import { textSlice } from '../host-core/reading.ts';
import { readRetentionRadar } from './learner-radar.ts';
import { readResearchForeground } from './research-foreground.ts';
import {
  activeRetentionReview, readWorksheetById, researchReader,
  retentionReviewAnchor, reviewMaterialAvailable, whenAvailable, worksheetPublication,
} from './research-sources.ts';

export { researchDecision, reviewGoal } from '../../modules/companion/research-triage-policy.ts';

const triagePorts: TriageEnginePorts<TodoSpec> = {
  goalType,
  organizerTaskType,
  retentionReviewAnchor,
  textSlice,
  researchReader,
  whenAvailable,
  readWorksheetById,
  readTodo: (tx, id) => readTodo(tx, id),
  activeRetentionReview,
  reviewMaterialAvailable,
  worksheetPublication,
  readResearchForeground: (tx, rev) => readResearchForeground(tx, rev) as ReturnType<TriageEnginePorts<TodoSpec>['readResearchForeground']>,
  readLearningOverview: tx => readLearningOverview(tx, {
    callerPurpose: researchPurpose,
    maySend: (_: unknown, fact: { purpose: readonly string[] }) => fact.purpose.includes(researchPurpose),
  }),
  readRetentionRadar: tx => readRetentionRadar(tx, {
    callerPurpose: researchPurpose,
    maySend: fact => fact.purpose.includes(researchPurpose),
  }, { limitPerKind: 1 }),
};

export function prepareResearchTriage(
  tx: ReadTransaction,
  reviewed: Tick,
  settingsRevision: number,
  now: number,
  eligible: (spec: TodoSpec) => Promise<boolean>,
) {
  return prepareResearchTriageEngine(tx, reviewed, settingsRevision, now, eligible, triagePorts);
}
