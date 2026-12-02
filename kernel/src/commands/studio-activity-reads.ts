import type { ReadTransaction } from '../db/types.ts';
import type { FactId } from '../declarations/ids.ts';
import type { CommandReceipt, FactSnapshot } from '../declarations/types.ts';

export function listNotionSourceRevisions(tx: ReadTransaction, factType: string, ids: readonly FactId[]) {
  return tx.query<{ id: string; rev: number }>(
    `SELECT f.id,r.rev FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.id=ANY($3) AND r.data->>'kind'='notion'`,
    [tx.learner, factType, ids],
  );
}

export function listNotionDenialSteps(tx: ReadTransaction, ownerId: string) {
  return tx.query<{ step_key: string }>(
    `SELECT step_key FROM effects WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND label='notion-access-denial'`,
    [tx.learner, ownerId],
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
  return tx.query<{ id: string; isCrisis: boolean }>(
    `SELECT r.data->>'sessionId' AS id, COALESCE(d.value ? 'carePause', FALSE) AS "isCrisis" FROM facts f
       JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       LEFT JOIN slot_state s ON s.learner_id=f.learner_id AND s.slot_type=$2 AND s.slot_key=r.data->>'sessionId'
       LEFT JOIN derivations d ON d.learner_id=s.learner_id AND d.id=COALESCE(s.current_id, s.last_id)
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
export async function sourcesExistedAtTurnStart(tx: ReadTransaction, turn: string,
  refs: readonly { id: string; rev: number }[]) {
  const { rows: [row] } = await tx.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM fact_revs source JOIN facts turn ON turn.learner_id=source.learner_id AND turn.id=$2
     JOIN jsonb_to_recordset($3::jsonb) AS ref(id text, rev integer) ON (source.fact_id,source.rev)=(ref.id,ref.rev)
     WHERE source.learner_id=$1 AND source.tick<=turn.created_tick`,
    [tx.learner, turn, JSON.stringify(refs)]);
  return row?.count === refs.length;
}
