import type { PythonRead, PythonReadValue } from '../../executors/teaching/python-sdk.ts';
import type { LearningError } from '../../executors/teaching/learning-tools.ts';
import { pythonAttemptsLimit } from '../../executors/teaching/agent-tools.ts';
import { toolFailure } from '../../executors/teaching/learning-tools.ts';
import { pythonPrerequisiteKinds, pythonPrerequisites } from '../../executors/teaching/python-sdk.ts';
import type { ReadTransaction, Tick } from '../../kernel/src/index.ts';
import { activityEvidenceSlice } from '../../modules/activity/evidence-slice.ts';
import { readActivitySubmissionBirth } from '../../modules/activity/learning-attempt-read.ts';
import { posttestIssuanceType, posttestSubmissionType } from '../../modules/activity/retention-posttest.ts';
import { workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { readLearningSdkHost } from '../../modules/companion/learning-sdk-studio-host.ts';
import { purpose } from './identity.ts';
import { readKnowledgeGraph } from './knowledge-graph.ts';
import type { RetentionBasis } from './learner-radar.ts';
import { readForgettingRisks } from './learner-radar.ts';
import { createNotionReader } from './notion.ts';
import { readPythonAttempts } from './python-attempts.ts';
import { readPythonQuestions } from './python-questions.ts';
import { studioWorkbookEvidence } from './retention-workbook.ts';
import { RequestError } from './sessions.ts';
import type { SourceTrack, WorkspaceSourceRecipient } from './source-read.ts';

type Value = {value:PythonReadValue};

async function readAttemptRefs(tx: ReadTransaction, query: {
  types: readonly string[]; since: string | null; asOf: string; watermark: Tick; paperIds: readonly string[] | null; limit: number;
}) {
  const {rows: refs} = await tx.query<{id: string; rev: number}>(`
    SELECT f.id,f.current_rev AS rev FROM facts f JOIN fact_revs r
      ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type=ANY($2) AND f.retracted_rev IS NULL AND r.kind='value'
      AND f.purpose && ARRAY[$3,'all'] AND r.purpose && ARRAY[$3,'all'] AND NOT EXISTS
        (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id) AND f.changed_tick<=$4::bigint
      AND ($5::text IS NULL OR r.data->>'submittedAt'>=$5) AND r.data->>'submittedAt'<=$6
      AND ($7::text[] IS NULL OR (f.type=$8 AND r.data->>'paperId'=ANY($7)) OR
        (f.type=$9 AND EXISTS (SELECT 1 FROM facts i JOIN fact_revs ir
          ON (ir.learner_id,ir.fact_id,ir.rev)=(i.learner_id,i.id,1)
          WHERE i.learner_id=f.learner_id AND i.id=r.data->>'paperId' AND i.type=$10
            AND i.retracted_rev IS NULL AND ir.kind='value' AND i.purpose && ARRAY[$3,'all'] AND ir.purpose && ARRAY[$3,'all']
            AND NOT EXISTS (SELECT 1 FROM tombstones it WHERE it.learner_id=i.learner_id AND it.kind='fact' AND it.id=i.id)
            AND ir.data->'paper'->>'id'=ANY($7))))
    ORDER BY f.created_tick DESC,f.id LIMIT $11`, [tx.learner, query.types, purpose, query.watermark,
      query.since, query.asOf, query.paperIds, workbookAttemptType, posttestSubmissionType, posttestIssuanceType, query.limit]);
  return refs;
}

export async function readLearningSdk(tx: ReadTransaction, request: PythonRead, access: {
  maySend: WorkspaceSourceRecipient; track: SourceTrack; trackRetention(basis: RetentionBasis): void; known(id:string): boolean; turn: string; trackNegative(id: string): void;
}, asOf: string, watermark: Tick): Promise<Value | LearningError> {
  return readLearningSdkHost({
    purpose, toolFailure: toolFailure as never, pythonPrerequisiteKinds, pythonPrerequisites: pythonPrerequisites as never, pythonAttemptsLimit,
    readPythonQuestions: readPythonQuestions as never, readPythonAttempts: readPythonAttempts as never,
    readKnowledgeGraph: readKnowledgeGraph as never, createNotionReader: createNotionReader as never,
    studioWorkbookEvidence: studioWorkbookEvidence as never, readForgettingRisks: readForgettingRisks as never,
    readActivitySubmissionBirth: readActivitySubmissionBirth as never, activityEvidenceSlice: activityEvidenceSlice as never,
    readAttemptRefs, RequestError,
  }, tx, request, access, asOf, watermark) as Promise<Value | LearningError>;
}
