import type { FactSnapshot, ReadTransaction } from '../../kernel/src/index.ts';
import { workbookWitnessesBy } from '../../modules/activity/evidence-read.ts';
import { readLearningOverview } from '../../modules/activity/learning-overview.ts';
import { workspaceReadRecord } from '../../modules/activity/workspace-source-projection.ts';
import { knowledgeEdgeKinds } from '../../modules/content/knowledge-edge.ts';
import { learningToolError } from '../../executors/teaching/tool-error.ts';
import { createWorkspaceReadHost, isWorkspaceAssessmentSlot, type AssessmentSlot, type WorkspaceAssessmentBasis } from '../../modules/companion/workspace-read-studio-host.ts';
import { purpose, syntheticStudyRecords } from './identity.ts';
import { openKnowledgeEdge, openKnowledgeEdgeEvidence, readKnowledgeGraph } from './knowledge-graph.ts';
import { createNotionReader } from './notion.ts';
import { resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from './source-read.ts';
import { parseWorkspaceSearch, queryStrings, searchWorkspaceRecords, unappliedWorkspaceFilters, WorkspaceSearchError, workspaceResult } from './workspace-search.ts';

export { isWorkspaceAssessmentSlot };
export type { AssessmentSlot, WorkspaceAssessmentBasis };

async function readAssessmentSlotManifest(tx: ReadTransaction, slot: AssessmentSlot) {
  const { rows: [current] } = await tx.query<{ manifest: unknown; attempt_id: string; paper_id: string }>(
    `SELECT d.manifest,COALESCE(d.scope_keys->>'attemptId',s.scope_keys->'submissionRef'->>'id') AS attempt_id,
       COALESCE(d.scope_keys->>'paperId',s.scope_keys->'releaseRef'->>'id') AS paper_id
     FROM slot_state s JOIN derivations d ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.current_id)
     WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=$3 AND s.current_id=$4 AND d.lifecycle='effective'
       AND NOT d.is_shadow AND d.invalidated_tick IS NULL AND d.selection_ended_tick IS NULL AND d.effective_tick >= d.gather_tick`,
    [tx.learner, slot.slotType, slot.slotKey, slot.derivationId]);
  return current;
}

// Built lazily: knowledge-graph/source-read form an import cycle with this module, so
// the port bindings must be resolved on first use rather than during module evaluation.
let host: ReturnType<typeof createWorkspaceReadHost> | undefined;
const readHost = () => host ??= createWorkspaceReadHost({
  purpose, syntheticStudyRecords, learningToolError: learningToolError as never, readAssessmentSlotManifest,
  createNotionReader: createNotionReader as never, workbookWitnessesBy: workbookWitnessesBy as never,
  readLearningOverview: readLearningOverview as never, workspaceReadRecord: workspaceReadRecord as never,
  resolveSource: resolveSource as never, openKnowledgeEdge: openKnowledgeEdge as never,
  openKnowledgeEdgeEvidence: openKnowledgeEdgeEvidence as never, readKnowledgeGraph: readKnowledgeGraph as never,
  knowledgeEdgeKinds, parseWorkspaceSearch, queryStrings, unappliedWorkspaceFilters: unappliedWorkspaceFilters as never,
  WorkspaceSearchError: WorkspaceSearchError as never, searchWorkspaceRecords: searchWorkspaceRecords as never,
  workspaceResult: workspaceResult as never,
});

export function workspaceAssessmentBasis(tx: ReadTransaction, slot: AssessmentSlot, maySend: WorkspaceSourceRecipient) {
  return readHost().workspaceAssessmentBasis(tx, slot, maySend);
}
export function readWorkspaceAppealGrades(tx: ReadTransaction, attempt: FactSnapshot, maySend: WorkspaceSourceRecipient, track: SourceTrack, cutoff?: import('../../kernel/src/index.ts').Tick) {
  return readHost().readWorkspaceAppealGrades(tx, attempt, maySend, track, cutoff);
}
export function readWorkspaceAttemptAssessments(tx: ReadTransaction, attempt: FactSnapshot, maySend: WorkspaceSourceRecipient,
  track: (basis: WorkspaceAssessmentBasis) => void, trackFact: SourceTrack) {
  return readHost().readWorkspaceAttemptAssessments(tx, attempt, maySend, track, trackFact);
}
export function workspaceQuery(tx: ReadTransaction, args: Record<string, unknown>, access: Parameters<typeof resolveSource>[2], semantic?: import('./workspace-search.ts').WorkspaceCandidateChannel) {
  return readHost().workspaceQuery(tx, args, access, semantic) as Promise<Awaited<ReturnType<typeof searchWorkspaceRecords>> | { error: string; code?: string; field?: string } | undefined>;
}
export function workspaceSearch(tx: ReadTransaction, args: Record<string, unknown>, track: SourceTrack, maySend: WorkspaceSourceRecipient): Promise<string> {
  return readHost().workspaceSearch(tx, args, track, maySend);
}
export function workspaceRead(tx: ReadTransaction, args: Record<string, unknown>, track: SourceTrack, maySend: WorkspaceSourceRecipient,
  trackAssessment?: (basis: WorkspaceAssessmentBasis) => void): Promise<string> {
  return readHost().workspaceRead(tx, args, track, maySend, trackAssessment);
}
