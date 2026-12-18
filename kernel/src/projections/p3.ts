import { queryOne, queryRows } from '../db/insert.ts';
import { lockLearner } from '../db/learner.ts';
import type { Db, DbQuery, DbTransaction } from '../db/types.ts';
import { learnerId } from '../declarations/ids.ts';
import type { WorkRef } from '../work/demand.ts';

export const authCleanupSlot = 'kernel.authCleanup';

// v26: P3 authority projections and reverse-dependency cleanup. All rows are rebuildable
// from the retained ledger; physical triggers only maintain indexes and the cleanup handoff.
export const authorityProjectionSql = [
  // Same-tick ordinals stay append-only. Use the primary key's backward scan instead of max().
  `CREATE OR REPLACE FUNCTION shadow_record(who text, b bigint, t bigint, src text, k text, op text, origin text,
    prev text DEFAULT NULL, next_ver text DEFAULT NULL, prev_epoch bigint DEFAULT NULL, epoch bigint DEFAULT NULL,
    prev_uses text[] DEFAULT NULL, uses text[] DEFAULT NULL, part text DEFAULT NULL, scope text DEFAULT NULL)
    RETURNS void LANGUAGE plpgsql AS $$
  DECLARE pos bigint; deletion bigint;
  BEGIN
    SELECT COALESCE(max(generation),0) INTO deletion FROM erasure_requests WHERE learner_id=who AND generation<=t;
    SELECT ordinal INTO pos FROM change_set WHERE learner_id=who AND build_id=b AND tick=t
      ORDER BY ordinal DESC LIMIT 1;
    pos := COALESCE(pos,0)+1;
    INSERT INTO change_set(learner_id,build_id,changed_tick,tick,ordinal,change_id,source_kind,source_key,change_kind,
      old_version,new_version,old_epoch,new_epoch,old_purposes,new_purposes,part_id,scope_key,generation,deletion_generation,origin_ref)
    VALUES(who,b,t,t,pos,jsonb_build_array(src,k,t,op,origin,prev,next_ver,part,scope)::text,src,k,op,
      prev,next_ver,prev_epoch,epoch,prev_uses,uses,part,scope,t,deletion,origin);
    IF pos=1 AND b=(SELECT shadow_build FROM learners WHERE id=who) THEN
      PERFORM shadow_queue(who,t);
    END IF;
  END $$`,
  `CREATE FUNCTION kernel_scope_id(slot_type text, purpose text, scope jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE AS $$ SELECT jsonb_build_array(slot_type,purpose,scope)::text $$`,
  `CREATE FUNCTION kernel_projection_scope(purpose text, scope jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE AS $$ SELECT jsonb_build_array('v1',purpose,scope)::text $$`,
  `CREATE FUNCTION sync_range_scope_members(who text, range_type text, use_purpose text, range_scope jsonb,
    at_tick bigint, build_override bigint DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
  DECLARE b bigint; sid text; tick bigint; row_set record; open_row record;
  BEGIN
    SELECT COALESCE(build_override, shadow_build) INTO b FROM learners WHERE id=who;
    sid := kernel_scope_id(range_type,use_purpose,range_scope);
    SELECT GREATEST(GREATEST(at_tick,0), COALESCE(max(COALESCE(valid_to_tick,valid_from_tick)),0)) INTO tick
      FROM scope_member WHERE learner_id=who AND build_id=b AND scope_id=sid;
    FOR row_set IN
      SELECT slot_key, current_id FROM slot_state
      WHERE learner_id=who AND slot_type=range_type AND evidence_eligible AND scope_keys @> range_scope
        AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=slot_key)
      ORDER BY slot_key
    LOOP
      SELECT * INTO open_row FROM scope_member
      WHERE learner_id=who AND build_id=b AND scope_id=sid AND slot_type=range_type
        AND slot_key=row_set.slot_key AND valid_to_tick IS NULL;
      IF NOT FOUND THEN
        INSERT INTO scope_member(learner_id,build_id,extractor_version,changed_tick,scope_id,slot_type,slot_key,
          valid_from_tick,valid_to_tick,eligible,current_id,eligibility_tick,member_changed_tick,scope_version)
        VALUES(who,b,2,tick,sid,range_type,row_set.slot_key,tick,NULL,true,row_set.current_id,tick,tick,1);
      ELSIF open_row.current_id IS DISTINCT FROM row_set.current_id THEN
        IF open_row.valid_from_tick < tick THEN
          UPDATE scope_member SET valid_to_tick=tick, changed_tick=tick
          WHERE learner_id=who AND build_id=b AND scope_id=sid AND slot_type=range_type
            AND slot_key=row_set.slot_key AND valid_from_tick=open_row.valid_from_tick;
          INSERT INTO scope_member(learner_id,build_id,extractor_version,changed_tick,scope_id,slot_type,slot_key,
            valid_from_tick,valid_to_tick,eligible,current_id,eligibility_tick,member_changed_tick,scope_version)
          VALUES(who,b,2,tick,sid,range_type,row_set.slot_key,tick,NULL,true,row_set.current_id,tick,tick,open_row.scope_version+1);
        ELSE
          UPDATE scope_member SET current_id=row_set.current_id, member_changed_tick=tick, changed_tick=tick,
            scope_version=scope_version+1
          WHERE learner_id=who AND build_id=b AND scope_id=sid AND slot_type=range_type
            AND slot_key=row_set.slot_key AND valid_from_tick=open_row.valid_from_tick;
        END IF;
      END IF;
    END LOOP;
    FOR open_row IN
      SELECT * FROM scope_member WHERE learner_id=who AND build_id=b AND scope_id=sid AND valid_to_tick IS NULL
    LOOP
      IF NOT EXISTS (
        SELECT 1 FROM slot_state s WHERE s.learner_id=who AND s.slot_type=range_type AND s.slot_key=open_row.slot_key
          AND s.evidence_eligible AND s.scope_keys @> range_scope
          AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=s.slot_key)
      ) THEN
        IF open_row.valid_from_tick < tick THEN
          UPDATE scope_member SET valid_to_tick=tick, changed_tick=tick
          WHERE learner_id=who AND build_id=b AND scope_id=sid AND slot_type=range_type
            AND slot_key=open_row.slot_key AND valid_from_tick=open_row.valid_from_tick;
        ELSE
          DELETE FROM scope_member WHERE learner_id=who AND build_id=b AND scope_id=sid AND slot_type=range_type
            AND slot_key=open_row.slot_key AND valid_from_tick=open_row.valid_from_tick;
        END IF;
      END IF;
    END LOOP;
  END $$`,
  `CREATE FUNCTION write_derivation_dependencies(who text, b bigint, deriv_id text, manifest jsonb,
      life text, ts bigint) RETURNS void LANGUAGE plpgsql AS $$
  BEGIN
    INSERT INTO dependency(learner_id,build_id,extractor_version,changed_tick,output_kind,output_key,output_version,
      input_ordinal,member_ordinal,role,input_kind,input_key,input_version,mode,purpose,input_epoch,
      part_id,scope_id,watermark,recipient_scope,selection_epoch,basis_ref)
    SELECT who,b,2,ts,'derivation',deriv_id,life,(input.ord-1)::int,0,r.role,
      CASE WHEN input.item->>'kind' IN ('fact','slot','range') THEN input.item->>'kind' ELSE 'unknown' END,
      COALESCE(CASE input.item->>'kind'
        WHEN 'fact' THEN input.item->>'id'
        WHEN 'slot' THEN jsonb_build_array(input.item->>'slotType',input.item->>'slotKey')::text
        ELSE input.item->>'slotType' END,''),
      COALESCE(CASE input.item->>'kind'
        WHEN 'fact' THEN input.item->>'rev'
        WHEN 'slot' THEN input.item->>'derivationId'
        ELSE input.item->>'watermark' END,'0'),
      COALESCE(CASE WHEN input.item->>'kind'='range' THEN 'range' ELSE input.item->>'mode' END,'following'),
      COALESCE(manifest->>'purpose','storage'),
      CASE WHEN input.item->>'kind'='fact' THEN NULLIF(input.item->>'accessEpoch','')::bigint ELSE NULL END,
      NULL,
      CASE WHEN input.item->>'kind'='range'
        THEN kernel_scope_id(input.item->>'slotType', COALESCE(manifest->>'purpose','storage'), input.item->'scope') ELSE NULL END,
      CASE WHEN input.item->>'kind'='range' THEN (input.item->>'watermark')::bigint ELSE NULL END,
      NULL,NULL,deriv_id
    FROM jsonb_array_elements(COALESCE(manifest->'inputs','[]'::jsonb)) WITH ORDINALITY AS input(item,ord)
    CROSS JOIN LATERAL (VALUES ('evidence'),('access')) AS r(role)
    WHERE (input.item->>'kind'<>'fact' OR NOT EXISTS (
        SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=input.item->>'id'))
      AND (input.item->>'kind'<>'slot' OR NOT EXISTS (
        SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=input.item->>'slotKey'));
    INSERT INTO dependency(learner_id,build_id,extractor_version,changed_tick,output_kind,output_key,output_version,
      input_ordinal,member_ordinal,role,input_kind,input_key,input_version,mode,purpose,input_epoch,
      part_id,scope_id,watermark,recipient_scope,selection_epoch,basis_ref)
    SELECT who,b,2,ts,'derivation',deriv_id,life,(input.ord-1)::int,(member.ord)::int,r.role,
      'slot',jsonb_build_array(input.item->>'slotType',member.item->>'slotKey')::text,COALESCE(member.item->>'derivationId','0'),
      'range',COALESCE(manifest->>'purpose','storage'),NULL,NULL,
      kernel_scope_id(input.item->>'slotType', COALESCE(manifest->>'purpose','storage'), input.item->'scope'),
      COALESCE((input.item->>'watermark')::bigint,0),NULL,NULL,deriv_id
    FROM jsonb_array_elements(COALESCE(manifest->'inputs','[]'::jsonb)) WITH ORDINALITY AS input(item,ord)
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(input.item->'members','[]'::jsonb))
      WITH ORDINALITY AS member(item,ord)
    CROSS JOIN LATERAL (VALUES ('evidence'),('access')) AS r(role)
    WHERE input.item->>'kind'='range'
      AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=member.item->>'slotKey');
  END $$`,
  `CREATE FUNCTION sync_derivation_authority() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE b bigint; ts bigint; auth_tick bigint; floor_gen bigint; work_gen bigint; slot_scope text;
    range_input jsonb; init_auth bigint;
  BEGIN
    IF NEW.is_shadow THEN RETURN NULL; END IF;
    IF (NEW.value IS NULL AND NEW.error IS NULL AND NEW.lifecycle='stale') OR EXISTS (
      SELECT 1 FROM tombstones t WHERE t.learner_id=NEW.learner_id AND t.kind='fact' AND t.id=NEW.slot_key)
    THEN RETURN NULL; END IF;
    SELECT shadow_build, auth_changed_tick, projection_floor INTO b, auth_tick, floor_gen
      FROM learners WHERE id=NEW.learner_id;
    ts := COALESCE(NEW.effective_tick, NEW.gather_tick);
    IF TG_OP='INSERT' THEN
      init_auth := CASE WHEN NEW.effective_tick IS NOT NULL AND NEW.effective_tick>=auth_tick THEN auth_tick ELSE 0 END;
    ELSIF OLD.lifecycle IS DISTINCT FROM 'effective' AND NEW.effective_tick IS NOT NULL
      AND NEW.effective_tick>=auth_tick THEN
      init_auth := auth_tick;
    ELSE
      init_auth := 0;
    END IF;
    IF TG_OP='INSERT' OR OLD.manifest IS DISTINCT FROM NEW.manifest
      OR NOT EXISTS (SELECT 1 FROM dependency WHERE learner_id=NEW.learner_id AND build_id=b
        AND output_kind='derivation' AND output_key=NEW.id) THEN
      DELETE FROM dependency WHERE learner_id=NEW.learner_id AND build_id=b
        AND output_kind='derivation' AND output_key=NEW.id;
      PERFORM write_derivation_dependencies(NEW.learner_id,b,NEW.id,NEW.manifest,NEW.lifecycle,ts);
      FOR range_input IN
        SELECT item FROM jsonb_array_elements(COALESCE(NEW.manifest->'inputs','[]'::jsonb)) AS input(item)
        WHERE item->>'kind'='range'
      LOOP
        PERFORM sync_range_scope_members(NEW.learner_id, range_input->>'slotType',
          COALESCE(NEW.manifest->>'purpose','storage'), range_input->'scope', NEW.gather_tick);
      END LOOP;
    ELSE
      UPDATE dependency SET output_version=NEW.lifecycle, changed_tick=ts
      WHERE learner_id=NEW.learner_id AND build_id=b AND output_kind='derivation' AND output_key=NEW.id
        AND (output_version IS DISTINCT FROM NEW.lifecycle OR changed_tick IS DISTINCT FROM ts);
    END IF;
    slot_scope := kernel_projection_scope(COALESCE(NEW.manifest->>'purpose','storage'), NEW.scope_keys);
    SELECT generation INTO work_gen FROM work
      WHERE learner_id=NEW.learner_id AND slot_type=NEW.slot_type AND slot_key=NEW.slot_key;
    IF NEW.lifecycle='effective' AND NEW.effective_tick IS NOT NULL THEN
      INSERT INTO projection_head(learner_id,build_id,extractor_version,changed_tick,slot_type,slot_key,scope_key,
        derivation_id,generation,input_tick,effective_tick,algorithm_version,schema_version,lifecycle,freshness,
        coverage,validated_auth_tick,deletion_generation)
      VALUES(NEW.learner_id,b,2,ts,NEW.slot_type,NEW.slot_key,slot_scope,NEW.id,COALESCE(work_gen,0),NEW.gather_tick,
        NEW.effective_tick,NEW.deriver,1,'effective',NEW.freshness,
        CASE WHEN NEW.freshness='current' THEN 'complete' ELSE 'partial' END,init_auth,floor_gen)
      ON CONFLICT (learner_id,build_id,slot_type,slot_key,scope_key) DO UPDATE SET
        extractor_version=2, changed_tick=EXCLUDED.changed_tick, derivation_id=EXCLUDED.derivation_id,
        generation=EXCLUDED.generation, input_tick=EXCLUDED.input_tick, effective_tick=EXCLUDED.effective_tick,
        algorithm_version=EXCLUDED.algorithm_version, schema_version=1, lifecycle='effective',
        freshness=EXCLUDED.freshness, coverage=EXCLUDED.coverage,
        validated_auth_tick=CASE WHEN projection_head.derivation_id=EXCLUDED.derivation_id
          THEN projection_head.validated_auth_tick ELSE EXCLUDED.validated_auth_tick END,
        deletion_generation=EXCLUDED.deletion_generation
      WHERE projection_head.effective_tick IS NULL OR projection_head.effective_tick<=EXCLUDED.effective_tick;
    ELSIF NEW.lifecycle='candidate' THEN
      INSERT INTO projection_head(learner_id,build_id,extractor_version,changed_tick,slot_type,slot_key,scope_key,
        derivation_id,generation,input_tick,effective_tick,algorithm_version,schema_version,lifecycle,freshness,
        coverage,validated_auth_tick,deletion_generation)
      VALUES(NEW.learner_id,b,2,ts,NEW.slot_type,NEW.slot_key,slot_scope,NEW.id,COALESCE(work_gen,0),NEW.gather_tick,
        NULL,NEW.deriver,1,'candidate',NEW.freshness,'pending',0,floor_gen)
      ON CONFLICT (learner_id,build_id,slot_type,slot_key,scope_key) DO NOTHING;
    ELSE
      UPDATE projection_head SET lifecycle=NEW.lifecycle, freshness=NEW.freshness,
        coverage=CASE WHEN NEW.lifecycle='effective' THEN coverage ELSE 'gap' END,
        effective_tick=COALESCE(NEW.effective_tick,effective_tick), changed_tick=ts
      WHERE learner_id=NEW.learner_id AND build_id=b AND slot_type=NEW.slot_type AND slot_key=NEW.slot_key
        AND derivation_id=NEW.id;
    END IF;
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER sync_derivation_authority
    AFTER INSERT OR UPDATE OF manifest,lifecycle,freshness,effective_tick,selection_ended_tick,invalidated_tick,scope_keys
    ON derivations FOR EACH ROW EXECUTE FUNCTION sync_derivation_authority()`,
  `CREATE FUNCTION sync_slot_scope_members() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE b bigint; tick bigint; sm record; matches boolean;
  BEGIN
    IF EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=NEW.learner_id AND t.kind='fact' AND t.id=NEW.slot_key)
      THEN RETURN NULL; END IF;
    SELECT shadow_build INTO b FROM learners WHERE id=NEW.learner_id;
    SELECT GREATEST(GREATEST(NEW.changed_tick,0), COALESCE(max(COALESCE(valid_to_tick,valid_from_tick)),0)) INTO tick
      FROM scope_member WHERE learner_id=NEW.learner_id AND build_id=b;
    FOR sm IN
      SELECT * FROM scope_member WHERE learner_id=NEW.learner_id AND build_id=b
        AND slot_type=NEW.slot_type AND slot_key=NEW.slot_key AND valid_to_tick IS NULL
    LOOP
      matches := NEW.evidence_eligible AND NEW.scope_keys @> COALESCE(sm.scope_id::jsonb->2,'{}'::jsonb);
      IF matches THEN
        IF sm.current_id IS DISTINCT FROM NEW.current_id THEN
          IF sm.valid_from_tick < tick THEN
            UPDATE scope_member SET valid_to_tick=tick, changed_tick=tick
            WHERE learner_id=NEW.learner_id AND build_id=b AND scope_id=sm.scope_id
              AND slot_type=sm.slot_type AND slot_key=sm.slot_key AND valid_from_tick=sm.valid_from_tick;
            INSERT INTO scope_member(learner_id,build_id,extractor_version,changed_tick,scope_id,slot_type,slot_key,
              valid_from_tick,valid_to_tick,eligible,current_id,eligibility_tick,member_changed_tick,scope_version)
            VALUES(NEW.learner_id,b,2,tick,sm.scope_id,NEW.slot_type,NEW.slot_key,tick,NULL,true,
              NEW.current_id,tick,tick,sm.scope_version+1);
          ELSE
            UPDATE scope_member SET current_id=NEW.current_id, member_changed_tick=tick, changed_tick=tick,
              scope_version=scope_version+1
            WHERE learner_id=NEW.learner_id AND build_id=b AND scope_id=sm.scope_id
              AND slot_type=sm.slot_type AND slot_key=sm.slot_key AND valid_from_tick=sm.valid_from_tick;
          END IF;
        END IF;
      ELSIF sm.valid_from_tick < tick THEN
        UPDATE scope_member SET valid_to_tick=tick, changed_tick=tick
        WHERE learner_id=NEW.learner_id AND build_id=b AND scope_id=sm.scope_id
          AND slot_type=sm.slot_type AND slot_key=sm.slot_key AND valid_from_tick=sm.valid_from_tick;
      ELSE
        DELETE FROM scope_member
        WHERE learner_id=NEW.learner_id AND build_id=b AND scope_id=sm.scope_id
          AND slot_type=sm.slot_type AND slot_key=sm.slot_key AND valid_from_tick=sm.valid_from_tick;
      END IF;
    END LOOP;
    INSERT INTO scope_member(learner_id,build_id,extractor_version,changed_tick,scope_id,slot_type,slot_key,
      valid_from_tick,valid_to_tick,eligible,current_id,eligibility_tick,member_changed_tick,scope_version)
    SELECT NEW.learner_id,b,2,tick,sc.scope_id,NEW.slot_type,NEW.slot_key,tick,NULL,true,
      NEW.current_id,tick,tick,1
    FROM (
      SELECT scope_id FROM scope_member
      WHERE learner_id=NEW.learner_id AND build_id=b AND slot_type=NEW.slot_type
      UNION
      SELECT scope_id FROM dependency
      WHERE learner_id=NEW.learner_id AND build_id=b AND input_kind='range'
        AND input_key=NEW.slot_type AND scope_id IS NOT NULL
    ) sc
    WHERE NEW.evidence_eligible AND NEW.scope_keys @> COALESCE(sc.scope_id::jsonb->2,'{}'::jsonb)
      AND NOT EXISTS (SELECT 1 FROM scope_member x WHERE x.learner_id=NEW.learner_id AND x.build_id=b
        AND x.scope_id=sc.scope_id AND x.slot_type=NEW.slot_type AND x.slot_key=NEW.slot_key AND x.valid_to_tick IS NULL);
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER sync_slot_scope_members
    AFTER INSERT OR UPDATE OF current_id,evidence_eligible,scope_keys,changed_tick ON slot_state
    FOR EACH ROW EXECUTE FUNCTION sync_slot_scope_members()`,
  // One routed projection handoff per learner. Backlog merges at the highest barrier;
  // progress lives in work.spec so crashes resume from the last committed batch.
  `CREATE FUNCTION kernel_queue_auth_cleanup(who text, at_tick bigint) RETURNS void LANGUAGE plpgsql AS $$
  DECLARE job text; target bigint; intent text;
  BEGIN
    UPDATE learners SET auth_changed_tick=GREATEST(auth_changed_tick,at_tick) WHERE id=who;
    INSERT INTO slot_state(learner_id,slot_type,slot_key,scope_keys,changed_tick)
      VALUES(who,'${authCleanupSlot}','v1','{}',at_tick)
      ON CONFLICT (learner_id,slot_type,slot_key)
      DO UPDATE SET changed_tick=GREATEST(slot_state.changed_tick,EXCLUDED.changed_tick);
    INSERT INTO work(learner_id,id,slot_type,slot_key,deriver,state,generation,requested_tick,execution_ref,family,spec)
      VALUES(who,gen_random_uuid()::text,'${authCleanupSlot}','v1','${authCleanupSlot}','ready',1,at_tick,
        gen_random_uuid()::text,'projection',
        jsonb_build_object('authCleanup',jsonb_build_object('barrier',at_tick,'cursorTick',0,'cursorOrdinal',0)))
      ON CONFLICT (learner_id,slot_type,slot_key) DO UPDATE SET
        generation=work.generation+1,
        requested_tick=GREATEST(work.requested_tick,EXCLUDED.requested_tick),
        execution_ref=EXCLUDED.execution_ref,state='ready',gather=NULL,gather_manifest=NULL,
        spec=COALESCE(work.spec,'{}')||jsonb_build_object('authCleanup',jsonb_build_object(
          'barrier',GREATEST(COALESCE((work.spec#>>'{authCleanup,barrier}')::bigint,0),EXCLUDED.requested_tick),
          'cursorTick',COALESCE((work.spec#>>'{authCleanup,cursorTick}')::bigint,0),
          'cursorOrdinal',COALESCE((work.spec#>>'{authCleanup,cursorOrdinal}')::bigint,0)))
      WHERE work.requested_tick<EXCLUDED.requested_tick
        OR (work.requested_tick=EXCLUDED.requested_tick AND work.state<>'ready')
      RETURNING id,generation,execution_ref INTO job,target,intent;
    IF NOT FOUND THEN RETURN; END IF;
    DELETE FROM work_outbox WHERE learner_id=who AND work_id=job AND state='routed_pending';
    INSERT INTO work_outbox(learner_id,intent_id,work_id,generation,state)
      VALUES(who,intent,job,target,'routed_pending');
    PERFORM pg_notify('work_outbox_ready_'||lower(store_id),
      json_build_object('kind','work','state','routed_pending','executionRef',intent)::text)
      FROM kernel_runtime_identity WHERE singleton;
  END $$`,
  `CREATE FUNCTION queue_auth_cleanup_revision() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE typ text;
  BEGIN
    SELECT f.type INTO typ FROM facts f WHERE f.learner_id=NEW.learner_id AND f.id=NEW.fact_id;
    IF typ='companion.memoryHold' OR shadow_selection_type(typ)
      OR NEW.write_kind IN ('set_purpose','restore','unknown') OR NEW.kind='retraction' THEN
      PERFORM kernel_queue_auth_cleanup(NEW.learner_id, NEW.tick);
    END IF;
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER queue_auth_cleanup_revision AFTER INSERT ON fact_revs
    FOR EACH ROW EXECUTE FUNCTION queue_auth_cleanup_revision()`,
  `CREATE FUNCTION queue_auth_cleanup_denial() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.denial_order IS NOT NULL THEN
      PERFORM kernel_queue_auth_cleanup(NEW.learner_id, NEW.started_tick);
    END IF;
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER queue_auth_cleanup_denial AFTER INSERT ON effects
    FOR EACH ROW EXECUTE FUNCTION queue_auth_cleanup_denial()`,
  `CREATE FUNCTION queue_auth_cleanup_erase() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    PERFORM kernel_queue_auth_cleanup(NEW.learner_id, NEW.generation);
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER queue_auth_cleanup_erase AFTER INSERT ON erasure_requests
    FOR EACH ROW EXECUTE FUNCTION queue_auth_cleanup_erase()`,
  // Fact revisions keep a reverse source-reference index in the shared dependency table.
  // Row-level so it runs before refresh_retrieval_revision in the same command.
  `CREATE FUNCTION sync_fact_source_dependencies() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    INSERT INTO dependency(learner_id,build_id,extractor_version,changed_tick,output_kind,output_key,output_version,
      input_ordinal,member_ordinal,role,input_kind,input_key,input_version,mode,purpose,input_epoch,
      part_id,scope_id,watermark,recipient_scope,selection_epoch,basis_ref)
    SELECT NEW.learner_id, l.shadow_build, 2, NEW.tick, 'fact', NEW.fact_id, NEW.rev::text,
      (ref.ord-1)::int, 0, 'access', 'fact', ref.id, COALESCE(ref.rev,'0'), 'following', 'access',
      CASE WHEN COALESCE(ref.epoch,'') ~ '^[0-9]+$' THEN ref.epoch::bigint ELSE NULL END,
      NULL,NULL,NULL,NULL,NULL,NEW.fact_id
    FROM facts f
    JOIN learners l ON l.id=NEW.learner_id
    CROSS JOIN LATERAL retrieval_source_refs(f.type, NEW.data) WITH ORDINALITY AS ref(id,rev,epoch,ord)
    WHERE f.learner_id=NEW.learner_id AND f.id=NEW.fact_id
      AND f.type NOT IN ('activity.interactiveCheck','activity.calcArtifact')
      AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=NEW.learner_id AND t.kind='fact' AND t.id=ref.id)
    ON CONFLICT DO NOTHING;
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER index_fact_source_dependencies AFTER INSERT ON fact_revs
    FOR EACH ROW EXECUTE FUNCTION sync_fact_source_dependencies()`,
  `INSERT INTO dependency(learner_id,build_id,extractor_version,changed_tick,output_kind,output_key,output_version,
      input_ordinal,member_ordinal,role,input_kind,input_key,input_version,mode,purpose,input_epoch,
      part_id,scope_id,watermark,recipient_scope,selection_epoch,basis_ref)
    SELECT f.learner_id, l.shadow_build, 2, r.tick, 'fact', f.id, r.rev::text,
      (ref.ord-1)::int, 0, 'access', 'fact', ref.id, COALESCE(ref.rev,'0'), 'following', 'access',
      CASE WHEN COALESCE(ref.epoch,'') ~ '^[0-9]+$' THEN ref.epoch::bigint ELSE NULL END,
      NULL,NULL,NULL,NULL,NULL,f.id
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    JOIN learners l ON l.id=f.learner_id
    CROSS JOIN LATERAL retrieval_source_refs(f.type, r.data) WITH ORDINALITY AS ref(id,rev,epoch,ord)
    WHERE f.retracted_rev IS NULL
      AND f.type NOT IN ('activity.interactiveCheck','activity.calcArtifact')
      AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id IN (f.id,ref.id))
    ON CONFLICT DO NOTHING`,
  `CREATE OR REPLACE FUNCTION rebuild_retrieval_dependents(who text, source_id text) RETURNS void LANGUAGE plpgsql AS $dependents$
    DECLARE dep record; build bigint;
    BEGIN
      SELECT shadow_build INTO build FROM learners WHERE id=who;
      FOR dep IN (
        WITH RECURSIVE downstream(id, path) AS (
          SELECT DISTINCT d.output_key, ARRAY[source_id, d.output_key]
          FROM dependency d
          JOIN facts f ON f.learner_id=d.learner_id AND f.id=d.output_key
            AND f.current_rev::text=d.output_version AND f.retracted_rev IS NULL
          WHERE d.learner_id=who AND d.build_id=build AND d.output_kind='fact'
            AND d.input_kind='fact' AND d.input_key=source_id AND d.role='access'
            AND d.output_key<>source_id
          UNION
          SELECT DISTINCT d.output_key, up.path||d.output_key
          FROM downstream up
          JOIN dependency d ON d.learner_id=who AND d.build_id=build AND d.output_kind='fact'
            AND d.input_kind='fact' AND d.input_key=up.id AND d.role='access'
          JOIN facts f ON f.learner_id=who AND f.id=d.output_key
            AND f.current_rev::text=d.output_version AND f.retracted_rev IS NULL
          WHERE NOT d.output_key=ANY(up.path) AND cardinality(up.path)<9
        ), ranked AS (SELECT DISTINCT f.id, f.changed_tick FROM downstream up
          JOIN facts f ON f.learner_id=who AND f.id=up.id
          WHERE f.type IN ('content.asset','content.knowledgeName','activity.workspaceEntry',
            'companion.memoryAssertion','companion.mistakeCrystal','learner.studyMark','activity.workbookAttempt',
            'learner.playbook','companion.claim','content.examSpec','content.corpusExcerpt','content.localRubricOverlay')
            AND f.retracted_rev IS NULL ORDER BY f.changed_tick, f.id LIMIT 64)
        SELECT id FROM ranked
      ) LOOP PERFORM rebuild_retrieval_fact(who, dep.id); END LOOP;
    END $dependents$`,
  `CREATE FUNCTION rebuild_authority_projection(who text, b bigint) RETURNS void LANGUAGE plpgsql AS $$
  DECLARE d record; range_input jsonb; sc record;
  BEGIN
    DELETE FROM dependency WHERE learner_id=who AND build_id=b;
    DELETE FROM scope_member WHERE learner_id=who AND build_id=b;
    INSERT INTO dependency(learner_id,build_id,extractor_version,changed_tick,output_kind,output_key,output_version,
      input_ordinal,member_ordinal,role,input_kind,input_key,input_version,mode,purpose,input_epoch,
      part_id,scope_id,watermark,recipient_scope,selection_epoch,basis_ref)
    SELECT f.learner_id,b,2,r.tick,'fact',f.id,r.rev::text,
      (ref.ord-1)::int,0,'access','fact',ref.id,COALESCE(ref.rev,'0'),'following','access',
      CASE WHEN COALESCE(ref.epoch,'') ~ '^[0-9]+$' THEN ref.epoch::bigint ELSE NULL END,
      NULL,NULL,NULL,NULL,NULL,f.id
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    JOIN learners l ON l.id=f.learner_id
    CROSS JOIN LATERAL retrieval_source_refs(f.type, r.data) WITH ORDINALITY AS ref(id,rev,epoch,ord)
    WHERE l.id=who AND f.retracted_rev IS NULL
      AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id IN (f.id,ref.id))
      AND f.type NOT IN ('activity.interactiveCheck','activity.calcArtifact')
    ON CONFLICT DO NOTHING;
    FOR d IN
      SELECT id, manifest, lifecycle, COALESCE(effective_tick, gather_tick, 0) AS ts, COALESCE(gather_tick, 0) AS gather
      FROM derivations dv
      WHERE dv.learner_id=who AND NOT dv.is_shadow
        AND NOT (dv.value IS NULL AND dv.lifecycle='stale')
        AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=dv.slot_key)
      ORDER BY dv.id
    LOOP
      PERFORM write_derivation_dependencies(who,b,d.id,COALESCE(d.manifest,'{}'::jsonb),d.lifecycle,d.ts);
      IF jsonb_typeof(COALESCE(d.manifest,'{}'::jsonb)->'inputs')='array' THEN
        FOR range_input IN
          SELECT item FROM jsonb_array_elements(d.manifest->'inputs') AS input(item) WHERE item->>'kind'='range'
        LOOP
          PERFORM sync_range_scope_members(who, range_input->>'slotType',
            COALESCE(d.manifest->>'purpose','storage'), range_input->'scope', d.gather, b);
        END LOOP;
      END IF;
    END LOOP;
    FOR sc IN
      SELECT DISTINCT input_key AS range_type, purpose, scope_id::jsonb->2 AS scope
      FROM dependency WHERE learner_id=who AND build_id=b AND input_kind='range' AND scope_id IS NOT NULL
    LOOP
      PERFORM sync_range_scope_members(who, sc.range_type, sc.purpose, sc.scope, 0, b);
    END LOOP;
  END $$`,
  `CREATE OR REPLACE FUNCTION purge_projections() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE who text:=NEW.learner_id; b bigint;
  BEGIN
    UPDATE learners SET projection_floor=NEW.generation,auth_changed_tick=NEW.generation,active_build=NULL
      WHERE id=who RETURNING shadow_build INTO b;
    DELETE FROM dependency WHERE learner_id=who;
    DELETE FROM scope_member WHERE learner_id=who;
    DELETE FROM projection_head WHERE learner_id=who;
    DELETE FROM evidence_event WHERE learner_id=who;
    DELETE FROM object_edge WHERE learner_id=who;
    DELETE FROM object_part WHERE learner_id=who;
    DELETE FROM object_head WHERE learner_id=who;
    DELETE FROM change_set WHERE learner_id=who;
    PERFORM shadow_record(who,b,NEW.generation,'lifecycle','learner','erase',NEW.generation::text);
    PERFORM shadow_record(who,b,NEW.generation,'coverage','history','gap',NEW.generation::text);
    PERFORM rebuild_authority_projection(who,b);
    RETURN NULL;
  END $$`,
  `CREATE FUNCTION clean_erased_authority() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM dependency d USING added a
    WHERE a.learner_id=d.learner_id AND a.kind='fact'
      AND ((d.output_kind='fact' AND d.output_key=a.id)
        OR (d.input_kind='fact' AND d.input_key=a.id)
        OR (d.input_kind='slot' AND CASE WHEN left(d.input_key,1)='[' THEN d.input_key::jsonb->>1 END=a.id)
        OR (d.output_kind='derivation' AND EXISTS (
          SELECT 1 FROM derivations x WHERE x.learner_id=d.learner_id AND x.id=d.output_key AND x.slot_key=a.id)));
    DELETE FROM scope_member sm USING added a
    WHERE a.learner_id=sm.learner_id AND a.kind='fact' AND sm.slot_key=a.id;
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER clean_erased_authority AFTER INSERT ON tombstones
    REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION clean_erased_authority()`,
  `CREATE OR REPLACE FUNCTION rebuild_shadow(who text, job text, target bigint) RETURNS boolean LANGUAGE plpgsql AS $$
  DECLARE base learners; b bigint; r fact_revs; e record; deletion bigint;
  BEGIN
    IF NOT pg_try_advisory_xact_lock(7264042,hashtext(jsonb_build_array(current_schema(),who,'shadow')::text))
      THEN RETURN false; END IF;
    SELECT l.* INTO base FROM learners l JOIN work w ON w.learner_id=l.id
      WHERE l.id=who AND w.id=job AND w.generation=target AND w.state='ready'
        AND w.slot_type='kernel.projectionShadow' AND w.slot_key='v1' AND w.deriver='kernel.projectionShadow';
    IF NOT FOUND THEN RETURN false; END IF;
    b:=base.shadow_build+1;
    SELECT COALESCE(max(generation),0) INTO deletion FROM erasure_requests WHERE learner_id=who;
    IF deletion>0 THEN
      PERFORM shadow_record(who,b,deletion,'lifecycle','learner','erase',deletion::text);
    END IF;
    IF base.projection_floor>0 THEN
      PERFORM shadow_record(who,b,base.projection_floor,'coverage','history','gap',base.projection_floor::text);
    END IF;
    FOR e IN
      SELECT v.tick,v.capture_order AS seq,'fact' AS src,v.fact_id AS k,v.rev,NULL AS op,v.command_id AS origin,NULL AS part
      FROM fact_revs v WHERE v.learner_id=who AND v.tick>base.projection_floor
        AND NOT EXISTS (SELECT FROM tombstones WHERE learner_id=who AND kind='fact' AND id=v.fact_id)
      UNION ALL
      SELECT tick,capture_order,'command',id,NULL,'receipt',id,NULL
      FROM commands cmd WHERE learner_id=who AND tick>base.projection_floor
        AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=who AND t.kind='command' AND t.id=cmd.id)
      UNION ALL
      SELECT x.t,x.seq,'slot',jsonb_build_array(d.slot_type,d.slot_key)::text,NULL,x.op,d.id,NULL
      FROM derivations d CROSS JOIN LATERAL (VALUES
        (effective_tick,effective_order,'effective'),
        (selection_ended_tick,superseded_order,'superseded'),
        (invalidated_tick,invalidated_order,'invalidated')
      ) x(t,seq,op)
      WHERE d.learner_id=who AND NOT d.is_shadow AND x.t>base.projection_floor
      UNION ALL
      SELECT started_tick,denial_order,'denial',owner_id,NULL,'revoke',label,step_key
      FROM effects WHERE learner_id=who AND denial_order IS NOT NULL AND started_tick>base.projection_floor
      ORDER BY tick,seq
    LOOP
      IF e.seq IS NULL THEN RAISE EXCEPTION 'missing shadow source order'; END IF;
      IF e.src='fact' THEN
        SELECT * INTO STRICT r FROM fact_revs WHERE learner_id=who AND fact_id=e.k AND rev=e.rev;
        PERFORM shadow_revision(b,r,(SELECT type FROM facts WHERE learner_id=who AND id=e.k));
      ELSE
        PERFORM shadow_record(who,b,e.tick,e.src,e.k,e.op,e.origin,
          CASE WHEN e.op IN ('superseded','invalidated') THEN e.origin END,
          CASE WHEN e.op='effective' THEN e.origin END,part=>e.part);
      END IF;
    END LOOP;
    INSERT INTO object_head(learner_id,build_id,changed_tick,object_id,fact_type,kind,subkind,current_rev,
      access_epoch,lifecycle,sticky,created_tick,authority_ref)
    SELECT who,b,f.changed_tick,f.id,f.type,f.type,'unmapped',f.current_rev,f.access_epoch,
      CASE WHEN f.retracted_rev IS NULL THEN 'shadow' ELSE 'retracted' END,f.sticky,f.created_tick,
      jsonb_build_array(f.id,f.current_rev,f.access_epoch)::text
    FROM facts f JOIN fact_revs v ON (v.learner_id,v.fact_id,v.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=who AND NOT EXISTS (SELECT FROM tombstones WHERE learner_id=who AND kind='fact' AND id=f.id);
    INSERT INTO projection_head(learner_id,build_id,changed_tick,slot_type,slot_key,scope_key,derivation_id,
      generation,input_tick,effective_tick,algorithm_version,schema_version,lifecycle,freshness,coverage,
      validated_auth_tick,deletion_generation)
    SELECT who,b,s.changed_tick,s.slot_type,s.slot_key,jsonb_build_array('shadow',x.manifest->>'purpose',x.id)::text,
      x.id,COALESCE(w.generation,0),COALESCE(x.gather_tick,0),x.effective_tick,COALESCE(x.deriver,'unmapped'),1,
      COALESCE(x.lifecycle,'unbound'),COALESCE(x.freshness,'unknown'),'shadow',0,deletion
    FROM slot_state s LEFT JOIN work w USING(learner_id,slot_type,slot_key)
    LEFT JOIN derivations x ON x.learner_id=s.learner_id AND x.id=s.current_id AND NOT x.is_shadow
    WHERE s.learner_id=who AND s.slot_type NOT IN ('kernel.projectionShadow','kernel.authCleanup')
      AND s.changed_tick>deletion
      AND (s.current_id IS NULL OR x.gather_tick>=deletion)
      AND NOT EXISTS (SELECT FROM tombstones WHERE learner_id=who AND kind='fact' AND id=s.slot_key);
    PERFORM rebuild_authority_projection(who,b);
    IF NOT EXISTS (SELECT FROM learners WHERE id=who AND clock=base.clock AND shadow_build=base.shadow_build
        AND auth_changed_tick=base.auth_changed_tick FOR UPDATE) THEN
      RAISE EXCEPTION 'shadow input changed' USING ERRCODE='40001';
    END IF;
    UPDATE work SET state='satisfied',execution_ref=NULL,shadow_cursor_build=b,
      (shadow_cursor_tick,shadow_cursor_ordinal)=(SELECT tick,ordinal FROM change_set
        WHERE learner_id=who AND build_id=b ORDER BY tick DESC,ordinal DESC LIMIT 1)
      WHERE learner_id=who AND id=job AND generation=target AND state='ready';
    IF NOT FOUND THEN RAISE EXCEPTION 'shadow generation changed' USING ERRCODE='40001'; END IF;
    UPDATE work_outbox SET state='routed_delivered' WHERE learner_id=who AND work_id=job AND generation=target;
    UPDATE learners SET shadow_build=b WHERE id=who;
    RETURN true;
  END $$`,
  // Backfill existing v25 learners without manufacturing false historical intervals.
  `UPDATE derivations SET lifecycle=lifecycle WHERE NOT is_shadow`,
  `UPDATE slot_state SET current_id=current_id
    WHERE slot_type NOT IN ('kernel.projectionShadow','${authCleanupSlot}')`,
];

export async function migrateAuthorityProjections(tx: DbQuery): Promise<void> {
  for (const sql of authorityProjectionSql) await tx.query(sql);
}

export type CleanupProgress = Readonly<{
  barrier: string; cursorTick: string; cursorOrdinal: string;
  processed: number; affected: number; done: boolean;
}>;

// Process one ordered change_set page and clean affected output projections through the
// reverse dependency index. Progress commits with the page; replay after a crash is idempotent.
export async function runAuthCleanupBatch(
  tx: DbTransaction, ref?: WorkRef, limit = 128,
): Promise<CleanupProgress | undefined> {
  await lockLearner(tx, tx.learner);
  const work = await queryOne<{ id: string; generation: string; spec: Record<string, unknown> | null }>(
    tx,
    `SELECT id, generation::text, spec FROM work
     WHERE learner_id=$1 AND slot_type=$2 AND slot_key='v1' AND state='ready'
       AND ($3::text IS NULL OR id=$3) AND ($4::text IS NULL OR generation=$4::bigint)
       AND ($5::text IS NULL OR execution_ref=$5) FOR UPDATE`,
    [tx.learner, authCleanupSlot, ref?.workId ?? null, ref?.generation ?? null, ref?.executionRef ?? null],
  );
  const spec = work?.spec as { authCleanup?: { barrier?: string; cursorTick?: string; cursorOrdinal?: string } } | null;
  const cursorTick = spec?.authCleanup?.cursorTick ?? '0';
  const cursorOrdinal = spec?.authCleanup?.cursorOrdinal ?? '0';
  const learner = await queryOne<{ build: string; barrier: string; floor: string }>(
    tx,
    'SELECT shadow_build::text AS build, auth_changed_tick::text AS barrier, projection_floor::text AS floor FROM learners WHERE id=$1',
    [tx.learner],
  );
  if (!learner || !work) return undefined;
  const barrier = spec?.authCleanup?.barrier && BigInt(spec.authCleanup.barrier) > BigInt(learner.barrier)
    ? spec.authCleanup.barrier : learner.barrier;
  const changes = await queryRows<{
    tick: string; ordinal: string; source_kind: string; source_key: string;
    change_kind: string; scope_key: string | null;
  }>(
    tx,
    `SELECT tick::text, ordinal::text, source_kind, source_key, change_kind, scope_key FROM change_set
     WHERE learner_id=$1 AND build_id=$2 AND tick<=$5::bigint
       AND (tick,ordinal)>($3::bigint,$4::bigint)
       AND (source_kind IN ('selection','denial','lifecycle','coverage')
         OR (source_kind='fact' AND change_kind IN ('revoke','grant','hold','release','restore','retract','epoch','gap')))
     ORDER BY tick,ordinal LIMIT $6`,
    [tx.learner, learner.build, cursorTick, cursorOrdinal, barrier, limit],
  );
  let lastTick = cursorTick, lastOrdinal = cursorOrdinal, affected = 0;
  if (changes.length) {
    const keySet = new Set<string>();
    for (const row of changes) {
      if (row.source_kind === 'denial') continue;
      keySet.add(row.source_key);
      if ((row.change_kind === 'hold' || row.change_kind === 'release') && row.scope_key) keySet.add(row.scope_key);
    }
    const keys = [...keySet];
    const dependent = keys.length ? await queryRows<{ id: string }>(
      tx,
      `WITH RECURSIVE affected(id) AS (
         SELECT DISTINCT dep.output_key FROM dependency dep
         WHERE dep.learner_id=$1 AND dep.build_id=$2 AND dep.input_kind='fact' AND dep.input_key=ANY($3::text[])
         UNION
         SELECT DISTINCT dep.output_key FROM affected a
         JOIN dependency dep ON dep.learner_id=$1 AND dep.build_id=$2
           AND dep.input_kind='slot' AND dep.input_version=a.id
       )
       SELECT DISTINCT d.id FROM affected a
       JOIN derivations d ON d.learner_id=$1 AND d.id=a.id`,
      [tx.learner, learner.build, keys],
    ) : [];
    affected = dependent.length;
    if (dependent.length) {
      await tx.query(
        `DELETE FROM projection_head ph USING derivations d
         WHERE d.learner_id=$1 AND d.id=ANY($2::text[]) AND ph.learner_id=d.learner_id AND ph.build_id=$3
           AND ph.derivation_id=d.id AND (d.invalidated_tick IS NOT NULL OR d.lifecycle IN ('stale','rejected','failed'))`,
        [tx.learner, dependent.map(row => row.id), learner.build],
      );
    }
    if (keys.length) {
      await tx.query(
        `DELETE FROM retrieval_embeddings e WHERE e.learner_id=$1 AND e.fact_id=ANY($2::text[])
           AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.learner_id=$1 AND f.id=e.fact_id
             AND f.retracted_rev IS NULL AND f.purpose && ARRAY['teaching','all']::text[]
             AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=f.id))`,
        [tx.learner, keys],
      );
    }
    lastTick = changes.at(-1)!.tick;
    lastOrdinal = changes.at(-1)!.ordinal;
  }
  const done = changes.length < limit;
  if (done) {
    await tx.query(
      `WITH RECURSIVE seed(id) AS (
         SELECT DISTINCT dep.output_key
         FROM change_set c
         JOIN dependency dep ON dep.learner_id=c.learner_id AND dep.build_id=c.build_id
           AND dep.input_kind='fact'
           AND (dep.input_key=c.source_key OR (c.change_kind IN ('hold','release') AND dep.input_key=c.scope_key))
         WHERE c.learner_id=$1 AND c.build_id=$2 AND c.tick<=$3::bigint
           AND c.source_kind='fact'
           AND c.change_kind IN ('revoke','grant','hold','release','restore','retract','epoch','gap')
       ), affected(id) AS (
         SELECT id FROM seed
         UNION
         SELECT dep.output_key FROM affected a
         JOIN dependency dep ON dep.learner_id=$1 AND dep.build_id=$2
           AND dep.input_kind='slot' AND dep.input_version=a.id
       )
       UPDATE projection_head ph SET validated_auth_tick=$3::bigint,
         changed_tick=GREATEST(changed_tick,$3::bigint)
       WHERE ph.learner_id=$1 AND ph.build_id=$2 AND ph.lifecycle='effective' AND ph.freshness='current'
         AND ph.validated_auth_tick<$3::bigint
         AND NOT EXISTS (
           SELECT 1 FROM change_set c
           WHERE c.learner_id=$1 AND c.build_id=$2 AND c.tick<=$3::bigint
             AND c.source_kind IN ('selection','denial','lifecycle','coverage'))
         AND NOT EXISTS (SELECT 1 FROM affected a WHERE a.id=ph.derivation_id)`,
      [tx.learner, learner.build, barrier],
    );
    await tx.query(
      `UPDATE work SET state='satisfied', execution_ref=NULL, spec=COALESCE(spec,'{}')||
         jsonb_build_object('authCleanup',jsonb_build_object('barrier',$3::bigint,'cursorTick',$4::bigint,
           'cursorOrdinal',$5::bigint,'done',true)) WHERE learner_id=$1 AND id=$2 AND state='ready'`,
      [tx.learner, work.id, barrier, lastTick, lastOrdinal],
    );
  } else {
    await tx.query(
      `UPDATE work SET spec=COALESCE(spec,'{}')||jsonb_build_object('authCleanup',jsonb_build_object(
         'barrier',GREATEST(COALESCE((spec#>>'{authCleanup,barrier}')::bigint,0),$3::bigint),
         'cursorTick',$4::bigint,'cursorOrdinal',$5::bigint,'done',false))
       WHERE learner_id=$1 AND id=$2`,
      [tx.learner, work.id, barrier, lastTick, lastOrdinal],
    );
  }
  return { barrier, cursorTick: lastTick, cursorOrdinal: lastOrdinal, processed: changes.length, affected, done };
}

// Drain ordered pages until the barrier is covered. Each page commits its own cursor;
// a worker crash replays only the uncommitted page.
export async function executeAuthCleanup(db: Db, ref: WorkRef, limit = 128): Promise<CleanupProgress | undefined> {
  const scope = { learner: learnerId(ref.learner) };
  for (;;) {
    const progress = await db.tx(scope, tx => runAuthCleanupBatch(tx, ref, limit));
    if (!progress || progress.done) return progress;
  }
}
