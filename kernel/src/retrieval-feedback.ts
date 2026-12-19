import { queryOne, queryRows } from './db/insert.ts';
import type { DbTransaction, ReadTransaction } from './db/types.ts';

// Only primary indexed items can earn credit. Include trigger concepts even for playbooks
// whose searchable concept_ids are empty. They also participate in revocation and erasure.
export function readExposureBindings(tx: ReadTransaction, ids: readonly string[]) {
  return queryRows<{ id: string; rev: number; epoch: string; basis: string[] }>(tx, `
    SELECT i.fact_id AS id,i.rev,f.access_epoch::text AS epoch,i.basis_ids || ARRAY(
      SELECT jsonb_array_elements_text(r.data#>'{scope,triggerConcepts}')
      WHERE i.fact_type='learner.playbook' AND jsonb_typeof(r.data#>'{scope,triggerConcepts}')='array'
    ) AS basis
    FROM retrieval_index i
    JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
    JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
    WHERE i.learner_id=$1 AND i.fact_id=ANY($2::text[]) AND f.retracted_rev IS NULL
      AND NOT (i.fact_type='companion.claim' AND r.data->>'category' IS NOT DISTINCT FROM 'refusal')`,
  [tx.learner, ids]);
}

export async function bindExposureSources(
  tx: DbTransaction, turn: string, items: readonly { id: string; basis: string[] }[],
) {
  await tx.query(`UPDATE memory_utilization u SET basis_ids=u.basis_ids||b.basis
    FROM jsonb_to_recordset($3::jsonb) b(id text,basis text[])
    WHERE u.learner_id=$1 AND u.event_source=$2 AND u.event_id=$2 AND u.fact_id=b.id
      AND u.feedback IN ('used','unused') AND NOT u.basis_ids @> b.basis`, [tx.learner, turn, JSON.stringify(items)]);
}

export async function clearHeldUtilization(tx: DbTransaction, held: readonly string[]) {
  if (!held.length) return;
  const affected = await queryRows<{ id: string; rev: number }>(tx, `
    WITH removed AS (
      DELETE FROM memory_utilization u USING retrieval_index i
      WHERE u.learner_id=$1 AND (i.learner_id,i.fact_id,i.rev)=(u.learner_id,u.fact_id,u.rev)
        AND (u.fact_id=ANY($2) OR u.event_source=ANY($2) OR u.basis_ids && $2 OR i.basis_ids && $2)
      RETURNING u.fact_id AS id,u.rev
    ) SELECT DISTINCT id,rev FROM removed`, [tx.learner, held]);
  for (const { id, rev } of affected) await tx.query('SELECT rollup_retrieval_use($1,$2,$3)', [tx.learner, id, rev]);
}

const liveExposures = `
  FROM memory_utilization u
  JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=(u.learner_id,u.fact_id,u.rev)
  JOIN facts t ON (t.learner_id,t.id)=(u.learner_id,u.event_source)
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(u.learner_id,u.fact_id,u.rev)
  WHERE u.learner_id=$1 AND u.feedback IN ('used','unused') AND u.event_id=u.event_source
    AND t.type='activity.studyTurn' AND t.retracted_rev IS NULL AND t.purpose && ARRAY['teaching','all']
    AND i.valid_at<=statement_timestamp() AND (i.invalid_at IS NULL OR i.invalid_at>statement_timestamp())
    AND (i.fact_type<>'learner.playbook' OR r.data#>>'{governance,sticky}'='true'
      OR r.data#>>'{governance,ttlUntil}' IS NULL OR CASE
        WHEN pg_input_is_valid(r.data#>>'{governance,ttlUntil}','timestamptz')
        THEN (r.data#>>'{governance,ttlUntil}')::timestamptz > statement_timestamp() ELSE false END)
    AND NOT (u.fact_id=ANY($2::text[]) OR u.event_source=ANY($2) OR u.basis_ids && $2 OR i.basis_ids && $2)`;

export const readUtilizationSummary = (tx: ReadTransaction, held: readonly string[]) =>
  queryOne<{ exposed: number; cited: number; correct: number; incorrect: number }>(tx, `
    SELECT count(*)::int AS exposed,count(*) FILTER (WHERE feedback='used')::int AS cited,
      count(*) FILTER (WHERE 'practice:correct'=ANY(u.basis_ids))::int AS correct,
      count(*) FILTER (WHERE 'practice:incorrect'=ANY(u.basis_ids))::int AS incorrect
    ${liveExposures}`, [tx.learner, held]);

// One scan per submission, before opening any question history. Never skip a newer
// already-attributed citation to credit an older one on a subsequent exercise.
export function pendingPracticeCitations(tx: ReadTransaction, held: readonly string[], submittedAt: string) {
  return queryRows<{ event: string; concepts: string[] }>(tx, `
    WITH latest AS (
      SELECT DISTINCT ON (u.fact_id) u.event_order::text AS event,u.basis_ids,
        i.concept_ids || CASE i.fact_type
          WHEN 'learner.playbook' THEN ARRAY(SELECT jsonb_array_elements_text(r.data#>'{scope,triggerConcepts}')
            WHERE jsonb_typeof(r.data#>'{scope,triggerConcepts}')='array')
          WHEN 'companion.claim' THEN ARRAY[r.data#>>'{scope,object}']
          ELSE '{}'::text[] END AS concepts
      ${liveExposures} AND u.feedback='used'
        AND u.recorded_at < $3::timestamptz AND u.recorded_at >= $3::timestamptz - interval '21 days'
      ORDER BY u.fact_id,u.recorded_at DESC,u.event_order DESC
    ) SELECT event,array_remove(concepts,NULL) AS concepts FROM latest
      WHERE NOT basis_ids && ARRAY['practice:correct','practice:incorrect']`, [tx.learner, held, submittedAt]);
}

// As with coexp, the tag is structured metadata. A normal practice result must never issue a
// retention posttest verdict (that would resolve a misconception). The existing source
// invalidation trigger drops the whole observation and rolls back its credit on access loss.
export async function attachPracticeOutcome(
  tx: DbTransaction, outcomes: readonly { event: string; basis: string[]; result: 'correct' | 'incorrect' }[],
) {
  if (!outcomes.length) return;
  await tx.query(`UPDATE memory_utilization u SET basis_ids=u.basis_ids || o.basis || ARRAY['practice:' || o.result]
    FROM jsonb_to_recordset($2::jsonb) o(event bigint,basis text[],result text)
    WHERE u.learner_id=$1 AND u.event_order=o.event AND u.feedback='used'
      AND NOT u.basis_ids && ARRAY['practice:correct','practice:incorrect']`, [tx.learner, JSON.stringify(outcomes)]);
}
