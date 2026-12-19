import { queryOne, queryRows } from './db/insert.ts';
import type { DbQuery, DbTransaction, ReadTransaction } from './db/types.ts';

const triggerConcepts = `ARRAY(
  SELECT jsonb_array_elements_text(r.data#>'{scope,triggerConcepts}')
  WHERE i.fact_type='learner.playbook' AND jsonb_typeof(r.data#>'{scope,triggerConcepts}')='array'
)`;
const unavailableConcept = `NOT EXISTS (
  SELECT 1 FROM facts f JOIN fact_revs v ON (v.learner_id,v.fact_id,v.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE (f.learner_id,f.id)=(u.learner_id,concept.id)
    AND f.retracted_rev IS NULL AND v.kind='value'
    AND f.purpose && ARRAY['teaching','all'] AND v.purpose && ARRAY['teaching','all']
    AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.id=f.id AND t.kind='fact')
)`;

// Practice credit depends on teaching sources that may only widen their grants later. Their
// namespaced keys survive a pure purpose change, unlike bare fact ids or fixed-epoch witnesses.
const attemptPrefix = 'practice:attempt:';
const sourcePrefix = 'practice:source:';
const attemptKey = (id: string) => attemptPrefix + id;
export const practiceSourceKey = (id: string) => sourcePrefix + id;

export async function ensureRetrievalFeedback(tx: DbQuery) {
  // Only repair incomplete bindings. An existing hold or access loss must not
  // become a new source binding that could revive when permission returns.
  const removed = await queryRows<{ learner_id: string; fact_id: string; rev: number }>(tx, `
    WITH sources AS (
      SELECT i.learner_id,i.fact_id,i.rev,${triggerConcepts} AS ids
      FROM retrieval_index i
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
      WHERE i.fact_type='learner.playbook'
    ), legacy AS (
      SELECT u.learner_id,u.event_order,s.ids,EXISTS (
        SELECT 1 FROM unnest(s.ids) concept(id)
        WHERE ${unavailableConcept} OR EXISTS (
          SELECT 1 FROM facts h JOIN fact_revs hr ON (hr.learner_id,hr.fact_id,hr.rev)=(h.learner_id,h.id,h.current_rev)
          WHERE h.learner_id=u.learner_id AND h.type='companion.memoryHold' AND h.retracted_rev IS NULL
            AND hr.data->'held'='true'::jsonb AND hr.data->>'target'=concept.id
        )
      ) AS blocked
      FROM memory_utilization u JOIN sources s USING (learner_id,fact_id,rev)
      WHERE u.feedback IN ('used','unused') AND NOT u.basis_ids @> s.ids
    ), bound AS (
      UPDATE memory_utilization u SET basis_ids=u.basis_ids || l.ids FROM legacy l
      WHERE (u.learner_id,u.event_order)=(l.learner_id,l.event_order) AND NOT l.blocked
    ), purged AS (
      DELETE FROM memory_utilization u USING legacy l
      WHERE (u.learner_id,u.event_order)=(l.learner_id,l.event_order) AND l.blocked
      RETURNING u.learner_id,u.fact_id,u.rev
    ) SELECT DISTINCT * FROM purged`);
  for (const row of removed) {
    await tx.query('SELECT rollup_retrieval_use($1,$2,$3)', [row.learner_id, row.fact_id, row.rev]);
  }

  await tx.query(`CREATE OR REPLACE FUNCTION clear_practice_feedback() RETURNS trigger LANGUAGE plpgsql AS $clear$
    BEGIN
      IF TG_TABLE_NAME='tombstones' THEN
        PERFORM clear_retrieval_use(NEW.learner_id,'${attemptPrefix}' || NEW.id);
        PERFORM clear_retrieval_use(NEW.learner_id,'${sourcePrefix}' || NEW.id);
      ELSIF TG_OP='UPDATE' AND NEW.retracted_rev IS NULL AND OLD.retracted_rev IS NULL
        AND NEW.purpose && ARRAY['teaching','all'] AND OLD.purpose && ARRAY['teaching','all']
        AND NEW.purpose IS DISTINCT FROM OLD.purpose AND NEW.sticky=OLD.sticky THEN
        RETURN NULL;
      ELSE
        PERFORM clear_retrieval_use(OLD.learner_id,'${attemptPrefix}' || OLD.id);
        PERFORM clear_retrieval_use(OLD.learner_id,'${sourcePrefix}' || OLD.id);
      END IF;
      RETURN NULL;
    END $clear$`);
  await tx.query(`CREATE OR REPLACE TRIGGER clear_practice_attempt
    AFTER UPDATE OF current_rev,access_epoch,purpose,retracted_rev OR DELETE ON facts
    FOR EACH ROW EXECUTE FUNCTION clear_practice_feedback()`);
  await tx.query(`CREATE OR REPLACE TRIGGER clear_practice_tombstone AFTER INSERT ON tombstones
    FOR EACH ROW WHEN (NEW.kind='fact') EXECUTE FUNCTION clear_practice_feedback()`);
}

const heldSources = (held: readonly string[]) => [
  ...held, ...held.map(attemptKey), ...held.map(practiceSourceKey),
];

// Only primary indexed items can earn credit. Include trigger concepts even for playbooks
// whose searchable concept_ids are empty. They also participate in revocation and erasure.
export function readExposureBindings(tx: ReadTransaction, ids: readonly string[]) {
  return queryRows<{ id: string; rev: number; epoch: string; basis: string[] }>(tx, `
    SELECT i.fact_id AS id,i.rev,f.access_epoch::text AS epoch,i.basis_ids || ${triggerConcepts} AS basis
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
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
      WHERE u.learner_id=$1 AND (i.learner_id,i.fact_id,i.rev)=(u.learner_id,u.fact_id,u.rev)
        AND (u.fact_id=ANY($2) OR u.event_source=ANY($2) OR u.basis_ids && $2
          OR i.basis_ids && $2 OR ${triggerConcepts} && $2)
      RETURNING u.fact_id AS id,u.rev
    ) SELECT DISTINCT id,rev FROM removed`, [tx.learner, heldSources(held)]);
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
    AND (i.fact_type<>'learner.playbook' OR r.data#>'{governance,sticky}'='true'::jsonb
      OR r.data#>'{governance,learnerPin}'='true'::jsonb
      OR r.data#>>'{governance,ttlUntil}' IS NULL OR CASE
        WHEN pg_input_is_valid(r.data#>>'{governance,ttlUntil}','timestamptz')
        THEN (r.data#>>'{governance,ttlUntil}')::timestamptz > statement_timestamp() ELSE false END)
    AND NOT (u.fact_id=ANY($2::text[]) OR u.event_source=ANY($2) OR u.basis_ids && $2 OR i.basis_ids && $2)
    AND NOT EXISTS (
      SELECT 1 FROM unnest(${triggerConcepts}) concept(id)
      WHERE concept.id=ANY($2) OR ${unavailableConcept}
    )`;

export const readUtilizationSummary = (tx: ReadTransaction, held: readonly string[]) =>
  queryOne<{ exposed: number; cited: number; correct: number; incorrect: number }>(tx, `
    SELECT count(*)::int AS exposed,count(*) FILTER (WHERE feedback='used')::int AS cited,
      count(*) FILTER (WHERE 'practice:correct'=ANY(u.basis_ids))::int AS correct,
      count(*) FILTER (WHERE 'practice:incorrect'=ANY(u.basis_ids))::int AS incorrect
    ${liveExposures}`, [tx.learner, heldSources(held)]);

// One scan per submission, before opening any question history. Never skip a newer
// already-attributed citation to credit an older one on a subsequent exercise.
export function pendingPracticeCitations(tx: ReadTransaction, held: readonly string[], submittedAt: string) {
  return queryRows<{ event: string; concepts: string[] }>(tx, `
    WITH latest AS (
      SELECT DISTINCT ON (u.fact_id) u.event_order::text AS event,u.basis_ids,
        i.concept_ids || CASE i.fact_type
          WHEN 'learner.playbook' THEN ${triggerConcepts}
          WHEN 'companion.claim' THEN ARRAY[r.data#>>'{scope,object}']
          ELSE '{}'::text[] END AS concepts
      ${liveExposures} AND u.feedback='used'
        AND u.recorded_at < $3::timestamptz AND u.recorded_at >= $3::timestamptz - interval '21 days'
      ORDER BY u.fact_id,u.recorded_at DESC,u.event_order DESC
    ) SELECT event,array_remove(concepts,NULL) AS concepts FROM latest
      WHERE NOT basis_ids && ARRAY['practice:correct','practice:incorrect']`,
  [tx.learner, heldSources(held), submittedAt]);
}

// As with coexp, the tag is structured metadata. A normal practice result must never issue a
// retention posttest verdict (that would resolve a misconception). The existing source
// invalidation trigger drops the whole observation and rolls back its credit on access loss.
export async function attachPracticeOutcome(
  tx: DbTransaction, outcomes: readonly { event: string; basis: string[]; result: 'correct' | 'incorrect' }[],
  attempt: string,
) {
  if (!outcomes.length) return;
  await tx.query(`UPDATE memory_utilization u
    SET basis_ids=u.basis_ids || o.basis || ARRAY[$3::text,'practice:' || o.result]
    FROM jsonb_to_recordset($2::jsonb) o(event bigint,basis text[],result text)
    WHERE u.learner_id=$1 AND u.event_order=o.event AND u.feedback='used'
      AND NOT u.basis_ids && ARRAY['practice:correct','practice:incorrect']`,
  [tx.learner, JSON.stringify(outcomes), attemptKey(attempt)]);
}
