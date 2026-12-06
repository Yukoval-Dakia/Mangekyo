import {
  createAuthorizedFactReader, factId, readable,
  type CommandId, type CommandReceipt, type FactId, type FactSnapshot, type ReadTransaction,
} from '../../kernel/src/index.ts';
import { readActivitySubmissionBirth } from '../../modules/activity/learning-attempt-read.ts';
import { posttestSubmissionType } from '../../modules/activity/retention-posttest.ts';
import { workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { objectiveBeliefEvidence } from '../../modules/companion/belief.ts';
import { memoryAssertionType } from '../../modules/companion/memory-assertion.ts';
import { checkMemoryClaimsCurrent } from '../../modules/companion/memory-overview.ts';
import { opensCitation, type ActivityCitation } from '../../modules/companion/understanding.ts';

export type WorkspaceAccessRow = {
  id: string;
  type: string;
  current_rev: number;
  purpose: readonly string[];
  created_tick: string;
  author: string;
};

export type WorkspaceAccessCatalog = {
  readonly types: readonly string[];
  readonly studyRecordType: string;
  readonly syntheticRecords: readonly string[];
  readonly workspaceEntryType: string;
  readonly assetType: string;
  readonly kind: string | null | undefined;
  readonly query: string | null | undefined;
  readonly cursor: { tick: string; id: string } | null | undefined;
  readonly limit: number;
};

import type { ExternalSourceRecipient } from '../../kernel/src/host-api.ts';
type ObjectiveSourceRecipient = ExternalSourceRecipient;

export function openObjectiveActivity(tx: ReadTransaction, id: string, purpose: string, maySend: ObjectiveSourceRecipient) {
  return readable(async () => {
    const fact = await createAuthorizedFactReader(tx, purpose, maySend).fact(factId(id), { mode: 'following' });
    if ((fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) || !(await readActivitySubmissionBirth(tx, fact.ref, fact.type))) return;
    const evidence = objectiveBeliefEvidence(fact);
    return evidence?.fragments.length
      ? { ...evidence, fact, ref: { id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch } }
      : undefined;
  });
}

export async function openObjectiveCitations(
  tx: ReadTransaction,
  refs: readonly ActivityCitation[],
  purpose: string,
  maySend: ObjectiveSourceRecipient,
) {
  const sources = await Promise.all(refs.map(ref => openObjectiveActivity(tx, ref.id, purpose, maySend)));
  return sources.filter((source, index): source is NonNullable<typeof source> => !!source && opensCitation(source, refs[index]!));
}

export function hypothesisIsHead(tx: ReadTransaction, id: string, ownTurn?: string, except?: string) {
  return checkMemoryClaimsCurrent(tx, [id], ownTurn, except, true, memoryAssertionType);
}

export function readOnboardingAssetCounts(tx: ReadTransaction, kinds: readonly string[]) {
  return tx.query<{ kind: string; total: number }>(
    `SELECT r.data->>'kind' AS kind, count(*)::int AS total
     FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type='content.asset' AND f.retracted_rev IS NULL AND r.kind='value'
       AND f.purpose && ARRAY['storage','all']::text[] AND r.data->>'kind' = ANY($2::text[]) GROUP BY 1`,
    [tx.learner, kinds],
  );
}

export function readOnboardingGoalAndExamCount(tx: ReadTransaction) {
  return tx.query<{ text: string | null; total: number }>(
    `SELECT
      (SELECT r.data->>'text' FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type='activity.studyGoal' AND f.retracted_rev IS NULL AND r.kind='value'
         AND f.purpose && ARRAY['storage','all']::text[] ORDER BY r.tick DESC, f.id DESC LIMIT 1) AS text,
      (SELECT count(*)::int FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type='plan.rule' AND f.retracted_rev IS NULL AND r.kind='value'
         AND f.purpose && ARRAY['storage','all']::text[] AND r.data->>'kind'='exam') AS total`,
    [tx.learner],
  );
}

/** Bind the host-selected lexical search implementation before exposing catalog reads. */
export function bindWorkspaceAccessCatalog(
  lexicalSql: (parameter: number, trigram?: string) => { fts: string; score: string },
) {
  return async (tx: ReadTransaction, criteria: WorkspaceAccessCatalog, trigram?: string) => {
    const { types, studyRecordType, syntheticRecords, workspaceEntryType, assetType, kind, query, cursor, limit } = criteria;
    const where = ['f.learner_id=$1', 'f.retracted_rev IS NULL', 'f.type = ANY($2::text[])', 'NOT (f.type=$3 AND f.id = ANY($4::text[]))'];
    const values: (string | number | readonly string[])[] = [tx.learner, types, studyRecordType, syntheticRecords];
    if (kind) {
      values.push([workspaceEntryType, assetType], kind);
      where.push(`f.type = ANY($5::text[]) AND r.data->>'kind'=$6`);
    }
    if (query) {
      values.push(query);
      const { fts, score } = lexicalSql(values.length, trigram);
      where.push(`(${fts} OR ${score}>=0.45)`);
    }
    if (cursor) {
      values.push(cursor.tick, cursor.id);
      where.push(`(f.created_tick, f.id) < ($${values.length - 1}::bigint, $${values.length}::text)`);
    }
    values.push(limit + 1);
    const { rows } = await tx.query<WorkspaceAccessRow>(
      `SELECT f.id, f.type, f.current_rev, f.purpose, f.created_tick, born.author FROM facts f
       JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       JOIN fact_revs born ON born.learner_id=f.learner_id AND born.fact_id=f.id AND born.rev=1
       WHERE ${where.join(' AND ')} ORDER BY f.created_tick DESC, f.id DESC LIMIT $${values.length}`,
      values,
    );
    return rows;
  };
}

export function listExternalSourceRevisions(tx: ReadTransaction, factType: string, ids: readonly FactId[]) {
  return tx.query<{ id: string; rev: number }>(
    `SELECT f.id,r.rev FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.id=ANY($3)
       AND (r.data ? 'sourceSelectionId' OR r.data ? 'connectorId')`,
    [tx.learner, factType, ids],
  );
}

export function readPaperReturnAssignment(tx: ReadTransaction, sourceId: string, commandType: string) {
  return tx.query<{ assignment: unknown }>(
    `SELECT c.input#>'{input,paperReturn}' AS assignment FROM fact_revs r
     JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
     WHERE r.learner_id=$1 AND r.fact_id=$2 AND r.rev=1 AND c.type=$3`,
    [tx.learner, sourceId, commandType],
  );
}

export function listRecentStudyConversations(tx: ReadTransaction, slotType: string) {
  return tx.query<{ id: string; isCrisis: boolean; generatedTitle: string | null; firstReply: string | null }>(
    `SELECT r.data->>'sessionId' AS id,
            COALESCE(d.value ? 'carePause', FALSE) AS "isCrisis",
            MAX(et.result->>'title') AS "generatedTitle",
            MAX(d.value->>'reply') AS "firstReply"
       FROM facts f
       JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       LEFT JOIN slot_state s ON s.learner_id=f.learner_id AND s.slot_type=$2 AND s.slot_key=r.data->>'sessionId'
       LEFT JOIN derivations d ON d.learner_id=s.learner_id AND d.id=COALESCE(s.current_id, s.last_id)
       LEFT JOIN effects et ON et.learner_id=f.learner_id AND et.owner_kind='session' AND et.owner_id=r.data->>'sessionId'
         AND et.step_key='session-title:v1' AND et.label='companion:session-title' AND et.state='done'
       WHERE f.learner_id=$1 AND f.type='activity.studyTurn' AND f.retracted_rev IS NULL
         AND r.data->>'caseId' IN ('companion','riding') AND NOT (r.data ? 'classroom')
       GROUP BY r.data->>'sessionId', COALESCE(d.value ? 'carePause', FALSE) ORDER BY MAX(f.created_tick) DESC LIMIT 100`,
    [tx.learner, slotType],
  );
}

export function listPriorTeachingWrites<Receipt>(tx: ReadTransaction, slotType: string, turnIds: readonly string[]) {
  return tx.query<{ id: string; writes: Receipt[] }>(
    `SELECT s.slot_key AS id, d.value->'writes' AS writes FROM slot_state s
       JOIN derivations d ON d.learner_id=s.learner_id AND d.id=s.last_id
       WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=ANY($3::text[]) AND jsonb_typeof(d.value->'writes')='array'`,
    [tx.learner, slotType, turnIds],
  );
}

export function listPinnedTeachingMetadata(tx: ReadTransaction, ids: readonly string[], revisions: readonly number[]) {
  return tx.query<{ id: string; type: string; purpose: readonly string[]; epoch: string; rev: number; data: FactSnapshot['value'] }>(
    `SELECT f.id, f.type, f.purpose, f.access_epoch::text AS epoch, r.rev, r.data
       FROM unnest($2::text[], $3::int[]) AS req(id, rev) JOIN facts f ON f.learner_id=$1 AND f.id=req.id
       JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev)=(f.learner_id, f.id, req.rev)
       WHERE f.retracted_rev IS NULL AND r.kind='value' AND ('teaching'=ANY(f.purpose) OR 'all'=ANY(f.purpose))
         AND (
           'teaching'=ANY(r.purpose) OR 'all'=ANY(r.purpose)
           OR EXISTS (
             SELECT 1 FROM fact_revs cur
              WHERE (cur.learner_id, cur.fact_id, cur.rev)=(f.learner_id, f.id, f.current_rev)
                AND cur.kind='value' AND cur.data = r.data AND ('teaching'=ANY(cur.purpose) OR 'all'=ANY(cur.purpose))
           )
         )`,
    [tx.learner, ids, revisions],
  );
}

export function readClassroomCarePause(tx: ReadTransaction, slotType: string, sessionId: FactId) {
  return tx.query<{ any: boolean; start: boolean }>(
    `SELECT COALESCE(BOOL_OR(COALESCE(d.value ? 'carePause', FALSE)), FALSE) AS any,
         COALESCE(BOOL_OR(f.id=$3 AND COALESCE(d.value ? 'carePause', FALSE)), FALSE) AS start
       FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(f.learner_id,$2,f.id)
       JOIN derivations d ON (d.learner_id,d.id)=(s.learner_id,s.current_id)
       WHERE f.learner_id=$1 AND f.type='activity.studyTurn' AND f.retracted_rev IS NULL
         AND r.data->>'sessionId'=$3 AND NOT d.is_shadow AND d.lifecycle='effective' AND d.invalidated_tick IS NULL`,
    [tx.learner, slotType, sessionId],
  );
}

export function listArtifactActionReceipts(tx: ReadTransaction, mountId: string, through: number | null) {
  return tx.query<{ id: string; receipt: CommandReceipt | null }>(
    `SELECT f.id,c.receipt FROM facts f JOIN fact_revs r ON
       r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       LEFT JOIN commands c ON c.learner_id=r.learner_id AND c.id=r.command_id
       WHERE f.learner_id=$1 AND f.type='activity.artifactAction' AND r.data->>'mountId'=$2
         AND ($3::bigint IS NULL OR (r.data->>'stateRev')::bigint<=$3) ORDER BY f.created_tick`,
    [tx.learner, mountId, through],
  );
}

export function listTurnArtifactIds(tx: ReadTransaction, session: string, turn: string) {
  return tx.query<{ id: string }>(
    `SELECT f.id FROM facts f JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       WHERE f.learner_id=$1 AND f.type='content.mountedArtifact' AND r.data->>'sessionId'=$2 AND r.data->>'turnId'=$3 ORDER BY f.created_tick`,
    [tx.learner, session, turn],
  );
}

export function findLatestRecallSubmission(
  tx: ReadTransaction,
  factType: string,
  issuanceJson: string,
  itemId: string,
  responseId: string,
  commandType: string,
) {
  return tx.query<{ id: string }>(
    `SELECT r.fact_id AS id FROM fact_revs r JOIN facts f ON f.learner_id=r.learner_id AND f.id=r.fact_id
     JOIN commands c ON c.learner_id=r.learner_id AND c.id=r.command_id
     WHERE r.learner_id=$1 AND f.type=$2 AND r.rev=1 AND r.kind='value' AND r.author='learner'
       AND r.data->'issuance'=$3::jsonb AND r.data->>'itemId'=$4 AND r.data->>'responseId'=$5 AND c.type=$6 AND c.state='done'
     ORDER BY r.tick DESC LIMIT 1`,
    [tx.learner, factType, issuanceJson, itemId, responseId, commandType],
  );
}

export function readCurrentTeachingFeedback<Feedback>(tx: ReadTransaction, slotType: string, id: string) {
  return tx.query<{ id: string; value: Feedback; manifest: unknown }>(
    `SELECT d.id, d.value, d.manifest FROM slot_state s JOIN derivations d ON d.learner_id=s.learner_id AND d.id=s.current_id
       WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=$3 AND NOT EXISTS (
         SELECT 1 FROM effects e WHERE e.learner_id=$1 AND e.owner_kind='session' AND e.owner_id=$3
           AND e.label='local:python_attempts' AND ((e.result #>> '{}')::jsonb->>'pythonAttemptsProjection') IS DISTINCT FROM '1')`,
    [tx.learner, slotType, id],
  );
}

/** Legacy attachment checks use already-authorized witnesses to verify when their revisions existed. */
export async function sourcesExistedAtTurnStart(
  tx: ReadTransaction,
  turn: string,
  refs: readonly { id: string; rev: number }[],
) {
  const { rows: [row] } = await tx.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM fact_revs source JOIN facts turn ON turn.learner_id=source.learner_id AND turn.id=$2
     JOIN jsonb_to_recordset($3::jsonb) AS ref(id text, rev integer) ON (source.fact_id,source.rev)=(ref.id,ref.rev)
     WHERE source.learner_id=$1 AND source.tick<=turn.created_tick`,
    [tx.learner, turn, JSON.stringify(refs)],
  );
  return row?.count === refs.length;
}

export function listGardeningContent(tx: ReadTransaction) {
  return tx.query(
    `SELECT f.id, f.type, f.current_rev AS rev, f.access_epoch::text AS "accessEpoch", f.purpose, f.sticky,
         (f.retracted_rev IS NOT NULL OR EXISTS(SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)) AS retracted,
         EXISTS(SELECT 1 FROM fact_revs r WHERE r.learner_id=f.learner_id AND r.fact_id=f.id AND r.author='learner') AS "anyLearnerRev",
         (SELECT data FROM fact_revs r WHERE r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev) AS data,
         f.changed_tick::text AS "changedTick"
       FROM facts f WHERE f.learner_id=$1
         AND f.type IN ('content.asset', 'content.textbookPage', 'content.knowledgeEdge', 'activity.organizerNote')`,
    [tx.learner],
  );
}

export function listGardeningDependencies(tx: ReadTransaction) {
  return tx.query(
    `SELECT f.id, f.type, f.current_rev AS rev, f.access_epoch::text AS "accessEpoch", f.purpose,
         (f.retracted_rev IS NOT NULL OR EXISTS(SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)) AS retracted,
         (SELECT data FROM fact_revs r WHERE r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev) AS data
       FROM facts f WHERE f.learner_id=$1
         AND f.type IN ('activity.workbookAttempt', 'activity.workbookPaper', 'content.questionState', 'capture.source', 'activity.workspaceEntry', 'companion.memoryAssertion', 'companion.mistakeCrystal')`,
    [tx.learner],
  );
}

export function readWorkspaceAccessRow(tx: ReadTransaction, id: FactId) {
  return tx.query<WorkspaceAccessRow>(
    `SELECT f.id, f.type, f.current_rev, f.purpose, f.created_tick, born.author FROM facts f
       JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       JOIN fact_revs born ON born.learner_id=f.learner_id AND born.fact_id=f.id AND born.rev=1
       WHERE f.learner_id=$1 AND f.id=$2 AND f.retracted_rev IS NULL`,
    [tx.learner, id],
  );
}

export function listStoredQuestionIds(tx: ReadTransaction, assetType: string, teachingPurpose: string) {
  return tx.query<{ id: FactId; purpose: readonly string[] }>(
    `SELECT f.id, f.purpose FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.data->>'kind'='question'
         AND f.purpose && ARRAY['storage',$3,'all']::text[] ORDER BY f.id`,
    [tx.learner, assetType, teachingPurpose],
  );
}

export function listKnowledgeEdgeCandidateIds(
  tx: ReadTransaction,
  edgeType: string,
  purpose: string,
  kinds: readonly string[],
  endpointsJson: string,
  direction: string,
  conceptsOnly: boolean,
) {
  return tx.query<{ id: string }>(
    `SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.kind='value'
       AND f.purpose && ARRAY[$3,'all']::text[] AND r.purpose && ARRAY[$3,'all']::text[]
       AND (cardinality($4::text[])=0 OR r.data->>'kind'=ANY($4))
       AND (NOT $7::boolean OR (r.data#>>'{from,kind}'='concept' AND r.data#>>'{to,kind}'='concept'))
       AND EXISTS (SELECT 1 FROM jsonb_to_recordset($5::jsonb) AS n(id text, rev integer)
         WHERE ($6<>'inbound' AND r.data#>>'{from,sourceUse,id}'=n.id AND r.data#>>'{from,sourceUse,rev}'=n.rev::text)
            OR ($6<>'outbound' AND r.data#>>'{to,sourceUse,id}'=n.id AND r.data#>>'{to,sourceUse,rev}'=n.rev::text))
     ORDER BY f.id`,
    [tx.learner, edgeType, purpose, kinds, endpointsJson, direction, conceptsOnly],
  );
}

export function findTextbookEditReceipt(tx: ReadTransaction, commandType: string, purpose: string, id: FactId, editSequence: string) {
  return tx.query<{ id: CommandId; receipt: CommandReceipt; input: unknown }>(
    `SELECT id,receipt,input FROM commands WHERE learner_id=$1 AND type=$2 AND state='done'
     AND input->>'purpose'=$3 AND input->'input'->>'id'=$4 AND input->'input'->>'clientEditSeq'=$5 ORDER BY tick,id LIMIT 1`,
    [tx.learner, commandType, purpose, id, editSequence],
  );
}
