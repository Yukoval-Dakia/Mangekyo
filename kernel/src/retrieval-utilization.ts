import type { DbQuery } from './db/types.ts';

export async function migrateRetrievalUtilization(tx: DbQuery) {
  await tx.query(`CREATE TABLE memory_utilization (
    learner_id text NOT NULL, fact_id text NOT NULL, rev integer NOT NULL, event_id text NOT NULL,
    scene text NOT NULL CHECK (scene IN ('companion_turn','classroom_prep','today_plan')),
    feedback text NOT NULL CHECK (feedback IN ('used','unused','hold','forget','posttest_positive','posttest_negative')),
    event_source text, event_order bigint GENERATED ALWAYS AS IDENTITY, basis_ids text[] NOT NULL DEFAULT '{}',
    recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (learner_id,fact_id,rev,event_id),
    FOREIGN KEY (learner_id,fact_id,rev) REFERENCES fact_revs(learner_id,fact_id,rev) ON DELETE CASCADE
  )`);
  await tx.query('CREATE INDEX retrieval_utilization_event_source_idx ON memory_utilization(learner_id,event_source) WHERE event_source IS NOT NULL');
  await tx.query('CREATE INDEX retrieval_utilization_basis_idx ON memory_utilization USING gin(basis_ids)');
  await tx.query(`CREATE FUNCTION clear_retrieval_subject_use() RETURNS trigger LANGUAGE plpgsql AS $clear$
    BEGIN
      DELETE FROM memory_utilization u WHERE (u.learner_id,u.fact_id,u.rev)=(OLD.learner_id,OLD.fact_id,OLD.rev)
        AND u.feedback<>'forget';
      RETURN NULL;
    END $clear$`);
  await tx.query('CREATE TRIGGER clear_retrieval_subject_use AFTER DELETE ON retrieval_index FOR EACH ROW EXECUTE FUNCTION clear_retrieval_subject_use()');
  await defineRetrievalUtilizationFunctions(tx);
}

export async function defineRetrievalUtilizationFunctions(tx: DbQuery) {
  await tx.query(`CREATE OR REPLACE FUNCTION rollup_retrieval_use(who text,target text,revision integer) RETURNS void LANGUAGE plpgsql AS $rollup$
    DECLARE kind text; pkind text; hits_cnt int; misses_cnt int; last_u timestamptz; last_h bigint;
      streak int; has_pos boolean; latest_pt text;
    BEGIN
      SELECT i.fact_type, i.procedure_kind INTO kind, pkind
      FROM retrieval_index i WHERE (i.learner_id,i.fact_id,i.rev)=(who,target,revision);
      IF NOT FOUND THEN RETURN; END IF;
      IF kind IN ('companion.memoryAssertion','companion.mistakeCrystal')
        AND COALESCE(pkind,'') NOT IN ('verified_playbook','verified_bridge') THEN
        SELECT count(*) FILTER(WHERE feedback='used')::int,
          count(*) FILTER(WHERE feedback IN ('unused','hold'))::int,
          MAX(recorded_at) FILTER(WHERE feedback='used'),
          MAX(event_order) FILTER(WHERE feedback='used'),
          COALESCE(bool_or(feedback='posttest_positive'), false)
        INTO hits_cnt, misses_cnt, last_u, last_h, has_pos
        FROM memory_utilization WHERE (learner_id,fact_id,rev)=(who,target,revision);
        SELECT count(*)::int INTO streak FROM memory_utilization
        WHERE (learner_id,fact_id,rev)=(who,target,revision)
          AND feedback IN ('unused','hold') AND event_order>COALESCE(last_h,0);
        SELECT feedback INTO latest_pt FROM memory_utilization
        WHERE (learner_id,fact_id,rev)=(who,target,revision)
          AND feedback IN ('posttest_positive','posttest_negative')
        ORDER BY event_order DESC LIMIT 1;
        UPDATE retrieval_index i SET utilization_hits=hits_cnt,utilization_misses=misses_cnt,last_used_at=last_u,miss_streak=streak,
          cognitive_state=CASE
            WHEN latest_pt='posttest_positive' THEN 'resolved'
            WHEN latest_pt='posttest_negative' AND has_pos THEN 'relapse_watch'
            WHEN latest_pt IS NULL AND i.cognitive_state IN ('resolved','relapse_watch') THEN 'active'
            ELSE i.cognitive_state END,
          resolved_at=CASE
            WHEN latest_pt='posttest_positive' THEN COALESCE(i.resolved_at, statement_timestamp())
            WHEN latest_pt='posttest_negative' AND has_pos THEN NULL
            WHEN latest_pt IS NULL AND i.cognitive_state IN ('resolved','relapse_watch') THEN NULL
            ELSE i.resolved_at END
        WHERE (i.learner_id,i.fact_id,i.rev)=(who,target,revision);
      ELSE
        SELECT count(*) FILTER(WHERE feedback IN ('used','posttest_positive'))::int,
          count(*) FILTER(WHERE feedback IN ('unused','hold','posttest_negative'))::int,
          MAX(recorded_at) FILTER(WHERE feedback IN ('used','posttest_positive')),
          MAX(event_order) FILTER(WHERE feedback IN ('used','posttest_positive'))
        INTO hits_cnt, misses_cnt, last_u, last_h
        FROM memory_utilization WHERE (learner_id,fact_id,rev)=(who,target,revision);
        SELECT count(*)::int INTO streak FROM memory_utilization
        WHERE (learner_id,fact_id,rev)=(who,target,revision)
          AND feedback IN ('unused','hold','posttest_negative') AND event_order>COALESCE(last_h,0);
        UPDATE retrieval_index i SET utilization_hits=hits_cnt,utilization_misses=misses_cnt,last_used_at=last_u,miss_streak=streak
        WHERE (i.learner_id,i.fact_id,i.rev)=(who,target,revision);
      END IF;
    END $rollup$`);
  await tx.query(`CREATE OR REPLACE FUNCTION record_retrieval_use(who text,target text,revision integer,event text,scene_name text,
    result text,source text) RETURNS void LANGUAGE plpgsql AS $record$
    BEGIN
      IF source IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM facts f WHERE (f.learner_id,f.id)=(who,source) AND f.retracted_rev IS NULL
          AND (result='hold' OR f.purpose&&ARRAY['teaching','all'])
          AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=source)
      ) THEN RETURN; END IF;
      INSERT INTO memory_utilization(learner_id,fact_id,rev,event_id,scene,feedback,event_source)
      SELECT who,target,revision,event,scene_name,result,source FROM retrieval_index i
      WHERE (i.learner_id,i.fact_id,i.rev)=(who,target,revision)
        AND i.valid_at<=statement_timestamp() AND (i.invalid_at IS NULL OR i.invalid_at>statement_timestamp())
      ON CONFLICT DO NOTHING;
      IF FOUND THEN PERFORM rollup_retrieval_use(who,target,revision); END IF;
    END $record$`);
  await tx.query(`CREATE OR REPLACE FUNCTION clear_retrieval_use(who text,source text) RETURNS void LANGUAGE plpgsql AS $clear$
    DECLARE target record;
    BEGIN
      FOR target IN DELETE FROM memory_utilization u WHERE u.learner_id=who AND (u.event_source=source OR u.basis_ids @> ARRAY[source])
        RETURNING u.fact_id,u.rev
      LOOP
        PERFORM rollup_retrieval_use(who,target.fact_id,target.rev);
      END LOOP;
    END $clear$`);
  await tx.query(`CREATE OR REPLACE FUNCTION record_retrieval_posttest(who text,source text,submission_data jsonb) RETURNS void LANGUAGE plpgsql AS $posttest$
    DECLARE target record; result text;
    BEGIN
      SELECT CASE submission_data#>>'{feedback,0,result}' WHEN 'correct' THEN 'posttest_positive'
        WHEN 'incorrect' THEN 'posttest_negative' END INTO result;
      IF result IS NULL OR submission_data#>>'{feedback,0,questionId}' IS NULL THEN RETURN; END IF;
      FOR target IN
        SELECT DISTINCT i.fact_id,i.rev
        FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        JOIN derivations d ON d.learner_id=who AND d.id=r.data->>'forecastId'
        CROSS JOIN LATERAL jsonb_path_query(d.manifest,'$.inputs[*] ? (@.kind == "fact")') ref
        JOIN facts prior ON (prior.learner_id,prior.id)=(who,ref->>'id') AND prior.type='activity.workbookAttempt'
        JOIN retrieval_index i ON i.learner_id=who AND i.fact_type='companion.memoryAssertion' AND i.basis_ids @> ARRAY[prior.id]
        JOIN fact_revs note ON (note.learner_id,note.fact_id,note.rev)=(i.learner_id,i.fact_id,i.rev)
        WHERE f.learner_id=who AND f.id=submission_data->>'paperId' AND f.type='activity.retentionPosttest'
          AND f.retracted_rev IS NULL AND f.purpose&&ARRAY['teaching','all'] AND r.purpose&&ARRAY['teaching','all']
          AND d.invalidated_tick IS NULL AND NOT d.is_shadow AND d.lifecycle='effective'
          AND prior.retracted_rev IS NULL AND prior.access_epoch::text=ref->>'accessEpoch' AND prior.purpose&&ARRAY['teaching','all']
          AND r.data->>'itemId'=submission_data#>>'{feedback,0,questionId}'
          AND EXISTS (SELECT 1 FROM jsonb_path_query(note.data,'$.evidence_refs[*]') evidence
            WHERE evidence->>'id'=prior.id AND evidence->>'anchor'=r.data->>'itemId')
      LOOP
        PERFORM record_retrieval_use(who,target.fact_id,target.rev,source,'today_plan',result,source);
      END LOOP;
    END $posttest$`);
}
