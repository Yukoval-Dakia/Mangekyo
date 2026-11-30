import type { FactId, ReadTransaction, Tick } from '../../kernel/src/index.ts';
import { canProcessPricedEffect } from '../../kernel/src/work/effects.ts';
import { readTodo, type TodoSpec } from '../../kernel/src/work/todos.ts';
import { readLearningOverview } from '../../modules/activity/learning-overview.ts';
import { researchPurpose } from '../../modules/companion/research.ts';
import {
  preparePaidResearchTriageEngine,
  prepareResearchTriageEngine,
  scoutEffectIdentity,
  type TriageEnginePorts,
} from '../../modules/companion/research-triage-engine.ts';
import type { WorkerConsent } from '../../modules/companion/worker-consent.ts';
import { goalType } from '../../modules/plan/goal-values.ts';
import { organizerTaskType } from '../../modules/plan/organizer-task-values.ts';
import { readRetentionRadar } from './learner-radar.ts';
import { textSlice } from './reading.ts';
import { readResearchForeground } from './research-foreground.ts';
import {
  activeRetentionReview, independentScoutSource, readWorksheetById, researchReader,
  retentionReviewAnchor, reviewMaterialAvailable, whenAvailable, worksheetPublication,
} from './research-sources.ts';

export { researchDecision, reviewGoal } from '../../modules/companion/research-triage-policy.ts';
export { scoutEffectIdentity };

const triagePorts: TriageEnginePorts<TodoSpec> = {
  goalType, organizerTaskType, retentionReviewAnchor, textSlice, researchReader, whenAvailable,
  readWorksheetById, readTodo: (tx, id) => readTodo(tx, id),
  activeRetentionReview, independentScoutSource, reviewMaterialAvailable, worksheetPublication,
  canProcessPricedEffect, readResearchForeground: (tx, rev) => readResearchForeground(tx, rev) as never,
  readLearningOverview: tx => readLearningOverview(tx, {
    callerPurpose: researchPurpose,
    maySend: (_: unknown, fact: { purpose: readonly string[] }) => fact.purpose.includes(researchPurpose),
  }),
  readRetentionRadar: tx => readRetentionRadar(tx, {
    callerPurpose: researchPurpose,
    maySend: fact => fact.purpose.includes(researchPurpose),
  }, { limitPerKind: 1 }),
};

export const prepareResearchTriage = (
  tx: ReadTransaction, reviewed: Tick, settingsRevision: number, now: number, paidConfigured: boolean,
  eligible: (spec: TodoSpec) => Promise<boolean>,
) => prepareResearchTriageEngine(tx, reviewed, settingsRevision, now, paidConfigured, eligible, triagePorts);

export const preparePaidResearchTriage = (
  tx: ReadTransaction, settingsId: FactId, settingsRevision: number, now: number, grant: WorkerConsent | null,
) => preparePaidResearchTriageEngine(tx, settingsId, settingsRevision, now, grant, triagePorts);
