import type { LearnerInsertScope } from '../db/insert.ts';
import type { DbQuery } from '../db/types.ts';
import { eraseDurableJobs } from '../durable-jobs.ts';
import { eraseSessionPayloads, type SessionErasure } from './session-erasure.ts';

export async function migrateWorkPayloads(tx: DbQuery) {
  await tx.query('LOCK TABLE learners IN EXCLUSIVE MODE');
  await tx.query(`ALTER TABLE work ADD COLUMN payload_sources text[],
    ADD COLUMN publication_fact_id text, ADD COLUMN publication_command_id text,
    ADD CHECK ((publication_fact_id IS NULL)=(publication_command_id IS NULL))`);
  await tx.query('CREATE INDEX work_payload_sources_idx ON work USING gin(payload_sources)');
  await tx.query(`CREATE INDEX work_payload_publication_idx ON work
    (learner_id,COALESCE(result_id,publication_fact_id)) WHERE payload_sources IS NOT NULL`);
  await tx.query(`ALTER TABLE effects ADD COLUMN payload_work_id text,
    ADD FOREIGN KEY (learner_id, payload_work_id) REFERENCES work (learner_id, id)`);
  await tx.query(`CREATE INDEX effects_payload_work_idx ON effects (learner_id,payload_work_id)
    WHERE payload_work_id IS NOT NULL`);
  await tx.query('UPDATE kernel_runtime_identity SET minimum_worker_schema=15');
}

export async function erasePayloads(tx: LearnerInsertScope, ids: readonly string[], tick: string,
  commandTypes: readonly string[] = [], sessionErasure?: SessionErasure) {
  const learner = tx.learner;
  const {rows} = await tx.query<{id: string}>(`WITH RECURSIVE affected(id) AS (
    SELECT unnest($2::text[])
    UNION
    SELECT w.result_id FROM affected a JOIN work w ON w.learner_id=$1
      AND w.payload_sources @> ARRAY[a.id] WHERE w.result_id IS NOT NULL
  ) SELECT id FROM affected`, [learner,ids]);
  let erased = rows.map(row => row.id);
  const sessions = sessionErasure ? await eraseSessionPayloads(tx, learner, erased, tick, sessionErasure) : [];
  const dependentIds = sessionErasure?.dependents
    ? await sessionErasure.dependents(tx, learner, ids, erased, sessions) : [];
  if (dependentIds.length) erased = [...new Set([...erased, ...dependentIds])];
  const { rows: unburned } = await tx.query<{ id: string }>(
    `SELECT id FROM facts WHERE learner_id=$1 AND id=ANY($2) AND type='learner.vocabSchedule'`, [learner, erased]);
  const skipBurn = new Set(unburned.map(row => row.id));
  const burn = (kind: 'fact' | 'command', ids: readonly string[]) => tx.insert('tombstones',
    ids.map(id => ({ learner_id: learner, id, kind, generation: tick })), { ignoreConflict: true });
  await burn('fact', erased.filter(id => !skipBurn.has(id)));
  const { rows: commands } = await tx.query<{id: string}>(`SELECT c.id FROM fact_revs r
    JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
    WHERE r.learner_id=$1 AND r.fact_id=ANY($2)
    UNION
    SELECT id FROM commands WHERE learner_id=$1 AND type=ANY($3::text[])
      AND (input #>> '{input,intakeId}'=ANY($2) OR input #>> '{input,materialId}'=ANY($2)
        OR input #>> '{input,id}'=ANY($2) OR input #>> '{input,paperId}'=ANY($2)
        OR input #>> '{input,cueId}'=ANY($2) OR input #>> '{input,deckId}'=ANY($2))
    UNION
    SELECT id FROM commands WHERE learner_id=$1
      AND (input #>> '{input,mountId}'=ANY($2)
        OR (type='activity.submitTurn' AND input #>> '{input,data,attachment,id}'=ANY($2)))`,
  [learner,erased,commandTypes]);
  const commandIds = commands.map(row => row.id);
  await burn('command', commandIds);
  await tx.query('DELETE FROM proposals WHERE learner_id=$1 AND command_id=ANY($2)', [learner,commandIds]);
  await tx.query('DELETE FROM commands WHERE learner_id=$1 AND id=ANY($2)', [learner,commandIds]);
  await tx.query('DELETE FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2)', [learner,erased]);
  await tx.query('DELETE FROM facts WHERE learner_id=$1 AND id=ANY($2)', [learner,erased]);
  const {rows: affectedWork} = await tx.query<{id:string}>(`SELECT id FROM work WHERE learner_id=$1
    AND payload_sources IS NOT NULL
    AND (payload_sources && $2::text[] OR COALESCE(result_id,publication_fact_id)=ANY($2))`, [learner,erased]);
  const works = affectedWork.map(row => row.id);
  const effectTargets = [...new Set([...erased, ...sessions])];
  const { rows: removed } = await tx.query<{
    learner_id: string; provider_effect_id: string | null; owner_id: string; started_tick: string; erased_tick: string;
    settlement: 'done' | 'unknown'; reserved_usd_micros: string | null; actual_usd_micros: string | null;
    budget_route: string | null; owner_kind: string | null; step_key: string | null; label: string | null;
  }>(
    `DELETE FROM effects WHERE learner_id=$1 AND (
       payload_work_id=ANY($4::text[])
       OR owner_id=ANY($2::text[])
       OR (owner_kind='session' AND owner_id=ANY($5::text[]))
       OR (input_basis IS NOT NULL AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(input_basis->'manifest'->'inputs', '[]'::jsonb)) bi
         WHERE bi->>'kind'='fact' AND bi->>'id'=ANY($6::text[])
       ))
       OR (input IS NOT NULL AND (
         (jsonb_typeof(input->'sourceFactIds')='array' AND EXISTS (
           SELECT 1 FROM jsonb_array_elements_text(input->'sourceFactIds') s(id) WHERE s.id=ANY($6::text[])
         ))
         OR COALESCE(input->>'sourceId', '')=ANY($6::text[])
         OR EXISTS (
           SELECT 1 FROM jsonb_path_query(input, '$.**') v
           WHERE jsonb_typeof(v)='string' AND (v #>> '{}')=ANY($6::text[])
         )
       ))
       OR (result IS NOT NULL AND (
         (jsonb_typeof(result->'sourceFactIds')='array' AND EXISTS (
           SELECT 1 FROM jsonb_array_elements_text(result->'sourceFactIds') s(id) WHERE s.id=ANY($6::text[])
         ))
         OR COALESCE(result->>'sourceId', '')=ANY($6::text[])
         OR EXISTS (
           SELECT 1 FROM jsonb_path_query(result, '$.**') v
           WHERE jsonb_typeof(v)='string' AND (v #>> '{}')=ANY($6::text[])
         )
         OR (jsonb_typeof(result)='string' AND pg_input_is_valid(result #>> '{}', 'jsonb') AND EXISTS (
           SELECT 1 FROM jsonb_path_query((result #>> '{}')::jsonb, '$.**') v
           WHERE jsonb_typeof(v)='string' AND (v #>> '{}')=ANY($6::text[])
         ))
       ))
     )
     RETURNING learner_id,provider_effect_id,owner_id,started_tick::text,$3::text AS erased_tick,
       CASE WHEN state='done' THEN 'done' ELSE 'unknown' END AS settlement,
       reserved_usd_micros::text,actual_usd_micros::text,budget_route,
       CASE WHEN owner_id<>ALL($2) THEN owner_kind END AS owner_kind,
       CASE WHEN owner_id<>ALL($2) THEN step_key END AS step_key,
       CASE WHEN owner_id<>ALL($2) THEN label END AS label`,
    [learner, erased, tick, works, sessions, effectTargets],
  );
  await tx.insert('erased_effect_receipts', removed.filter(row => row.provider_effect_id !== null));
  await eraseDurableJobs(tx, learner, effectTargets);
  await tx.query(`WITH cancelled AS (
    UPDATE work SET state='cancelled',revision=revision+1,generation=generation+1,
      execution_ref=NULL,gather=NULL,gather_manifest=NULL
    WHERE learner_id=$1 AND id=ANY($2) AND state IN ('pending','ready','waiting') RETURNING id,slot_type,slot_key
  ), cleared AS (
    DELETE FROM work_waits WHERE learner_id=$1 AND work_id IN (SELECT id FROM cancelled)
  )
  UPDATE slot_state s SET pending='none',last_error=NULL,changed_tick=GREATEST(s.changed_tick,$3) FROM cancelled c
  WHERE s.learner_id=$1 AND (s.slot_type,s.slot_key)=(c.slot_type,c.slot_key)`, [learner,works,tick]);
  const sessionSlot = sessionErasure?.slotType ?? null;
  const { rows: affectedDerivations } = await tx.query<{ id: string; slot_type: string; slot_key: string }>(`WITH RECURSIVE
    root_inputs(input) AS (
      SELECT jsonb_build_array(jsonb_build_object('kind','fact','id',root.id)) FROM unnest($2::text[]) root(id)
    ),
    affected(id, slot_type, slot_key) AS (
      (SELECT d.id, d.slot_type, d.slot_key FROM root_inputs r
         JOIN derivations d ON d.learner_id=$1 AND d.manifest->'inputs' @> r.input
       UNION SELECT d.id, d.slot_type, d.slot_key FROM derivations d
         WHERE d.learner_id=$1 AND d.slot_key=ANY($2::text[]))
      UNION
      SELECT d.id, d.slot_type, d.slot_key FROM affected a
      JOIN derivations d ON d.learner_id=$1 AND (
        d.manifest->'inputs' @> jsonb_build_array(jsonb_build_object('kind','slot','derivationId',a.id))
        OR d.manifest->'inputs' @> jsonb_build_array(jsonb_build_object('kind','range',
          'members',jsonb_build_array(jsonb_build_object('derivationId',a.id))))
      )
    )
    SELECT id, slot_type, slot_key FROM affected WHERE $3::text IS NULL OR slot_type<>$3`,
  [learner, erased, sessionSlot]);
  const derivationIds = affectedDerivations.map(row => row.id);
  const slotTypes = affectedDerivations.map(row => row.slot_type);
  const slotKeys = affectedDerivations.map(row => row.slot_key);
  if (derivationIds.length) {
    await tx.query(`UPDATE derivations SET value=NULL,error=NULL,lifecycle='stale',invalidated_tick=COALESCE(invalidated_tick,$3)
      WHERE learner_id=$1 AND id=ANY($2::text[])`, [learner, derivationIds, tick]);
  }
  await tx.query(`WITH targets(slot_type, slot_key) AS (
      SELECT DISTINCT slot_type, slot_key FROM unnest($3::text[], $4::text[]) AS t(slot_type, slot_key)
      UNION
      SELECT slot_type, slot_key FROM slot_state
      WHERE learner_id=$1 AND slot_key=ANY($2::text[]) AND ($7::text IS NULL OR slot_type<>$7)
      UNION
      SELECT w.slot_type, w.slot_key FROM work w
      WHERE w.learner_id=$1 AND w.family='derivation' AND w.state IN ('pending','ready','waiting')
        AND ($7::text IS NULL OR w.slot_type<>$7) AND w.gather_manifest IS NOT NULL AND (
          EXISTS (SELECT 1 FROM unnest($2::text[]) r(id) WHERE w.gather_manifest->'inputs' @> jsonb_build_array(jsonb_build_object('kind','fact','id',r.id)))
          OR EXISTS (SELECT 1 FROM unnest($5::text[]) a(id) WHERE w.gather_manifest->'inputs' @> jsonb_build_array(jsonb_build_object('kind','slot','derivationId',a.id))
            OR w.gather_manifest->'inputs' @> jsonb_build_array(jsonb_build_object('kind','range','members',jsonb_build_array(jsonb_build_object('derivationId',a.id)))))
        )
    ), cancelled AS (
      UPDATE work w SET state='cancelled',revision=revision+1,generation=generation+1,
        execution_ref=NULL,gather=NULL,gather_manifest=NULL
      FROM targets t
      WHERE w.learner_id=$1 AND w.family='derivation' AND (w.slot_type,w.slot_key)=(t.slot_type,t.slot_key)
        AND w.state IN ('pending','ready','waiting')
      RETURNING w.id, w.slot_type, w.slot_key
    ), cleared AS (
      DELETE FROM work_waits WHERE learner_id=$1 AND work_id IN (SELECT id FROM cancelled)
    )
    UPDATE slot_state s SET
      current_id=CASE WHEN s.current_id=ANY($5::text[]) OR s.slot_key=ANY($2::text[]) THEN NULL ELSE s.current_id END,
      pending=CASE WHEN EXISTS (SELECT 1 FROM cancelled c WHERE (c.slot_type,c.slot_key)=(s.slot_type,s.slot_key))
        OR s.slot_key=ANY($2::text[]) THEN 'none' ELSE s.pending END,
      last_error=CASE WHEN EXISTS (SELECT 1 FROM cancelled c WHERE (c.slot_type,c.slot_key)=(s.slot_type,s.slot_key))
        OR s.slot_key=ANY($2::text[]) THEN NULL ELSE s.last_error END,
      changed_tick=GREATEST(s.changed_tick,$6::bigint)
    WHERE s.learner_id=$1 AND ($7::text IS NULL OR s.slot_type<>$7)
      AND (s.current_id=ANY($5::text[]) OR s.slot_key=ANY($2::text[])
        OR EXISTS (SELECT 1 FROM cancelled c WHERE (c.slot_type,c.slot_key)=(s.slot_type,s.slot_key)))`,
  [learner, erased, slotTypes, slotKeys, derivationIds, tick, sessionSlot]);
}
