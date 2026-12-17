import { authority } from './authority.ts';

// One reserved routed work key per learner. Only the current generation can be relayed.
// No business payload, second delivery lane or independent notification protocol.
export const shadowSlot = 'kernel.projectionShadow';
export const tables = ['object_head', 'object_part', 'object_edge', 'evidence_event', 'dependency',
  'scope_member', 'projection_head', 'change_set'];

export const capture = [
  `CREATE FUNCTION shadow_queue(who text, at_tick bigint) RETURNS void LANGUAGE plpgsql AS $$
  DECLARE job text; target bigint; intent text;
  BEGIN
    INSERT INTO slot_state(learner_id,slot_type,slot_key,scope_keys,changed_tick)
      VALUES(who,'${shadowSlot}','v1','{}',at_tick) ON CONFLICT DO NOTHING;
    INSERT INTO work(learner_id,id,slot_type,slot_key,deriver,state,generation,requested_tick,execution_ref,family)
      VALUES(who,gen_random_uuid()::text,'${shadowSlot}','v1','${shadowSlot}','ready',1,at_tick,gen_random_uuid()::text,'projection')
      ON CONFLICT (learner_id,slot_type,slot_key) DO UPDATE SET
        generation=work.generation+1,requested_tick=excluded.requested_tick,
        execution_ref=excluded.execution_ref,state='ready'
      WHERE work.requested_tick<excluded.requested_tick OR
        (work.requested_tick=excluded.requested_tick AND work.state='satisfied')
      RETURNING id,generation,execution_ref INTO job,target,intent;
    IF NOT FOUND THEN RETURN; END IF;
    DELETE FROM work_outbox WHERE learner_id=who AND work_id=job AND state='routed_pending';
    INSERT INTO work_outbox(learner_id,intent_id,work_id,generation,state)
      VALUES(who,intent,job,target,'routed_pending');
    PERFORM pg_notify('work_outbox_ready_' || lower(store_id),
      json_build_object('kind','work','state','routed_pending','executionRef',intent)::text)
      FROM kernel_runtime_identity WHERE singleton;
  END $$`,
  `CREATE FUNCTION shadow_record(who text, b bigint, t bigint, src text, k text, op text, origin text,
    prev text DEFAULT NULL, next_ver text DEFAULT NULL, prev_epoch bigint DEFAULT NULL, epoch bigint DEFAULT NULL,
    prev_uses text[] DEFAULT NULL, uses text[] DEFAULT NULL, part text DEFAULT NULL, scope text DEFAULT NULL)
    RETURNS void LANGUAGE plpgsql AS $$
  DECLARE pos bigint; deletion bigint;
  BEGIN
    SELECT COALESCE(max(generation),0) INTO deletion FROM erasure_requests WHERE learner_id=who AND generation<=t;
    SELECT COALESCE(max(ordinal),0)+1 INTO pos FROM change_set WHERE learner_id=who AND build_id=b AND tick=t;
    INSERT INTO change_set(learner_id,build_id,changed_tick,tick,ordinal,change_id,source_kind,source_key,change_kind,
      old_version,new_version,old_epoch,new_epoch,old_purposes,new_purposes,part_id,scope_key,generation,deletion_generation,origin_ref)
    VALUES(who,b,t,t,pos,jsonb_build_array(src,k,t,op,origin,prev,next_ver,part,scope)::text,src,k,op,
      prev,next_ver,prev_epoch,epoch,prev_uses,uses,part,scope,t,deletion,origin);
    IF pos=1 AND b=(SELECT shadow_build FROM learners WHERE id=who) THEN
      PERFORM shadow_queue(who,t);
    END IF;
  END $$`,
  ...authority,
  `CREATE FUNCTION shadow_revision(b bigint, r fact_revs, typ text) RETURNS void LANGUAGE plpgsql AS $$
  DECLARE prior fact_revs; op text; address text; target text;
  BEGIN
    IF r.rev>1 THEN
      SELECT purpose,revision_epoch INTO prior.purpose,prior.revision_epoch FROM fact_revs
        WHERE learner_id=r.learner_id AND fact_id=r.fact_id AND rev=r.rev-1;
    END IF;
    IF prior.revision_epoch IS NULL AND r.rev>1 AND r.write_kind<>'unknown' THEN
      prior.revision_epoch:=r.revision_epoch-CASE WHEN r.write_kind IN ('restore','set_purpose','retract') THEN 1 ELSE 0 END;
    END IF;
    IF typ='activity.workbookCorrection' THEN address:=r.data->>'itemId'; END IF;
    IF typ='companion.memoryHold' THEN
      target:=COALESCE(r.data->>'target',(SELECT data->>'target' FROM fact_revs
        WHERE learner_id=r.learner_id AND fact_id=r.fact_id AND rev=r.rev-1));
    END IF;
    FOR op IN
      SELECT CASE WHEN r.kind='retraction' THEN 'retract'
        WHEN r.write_kind='restore' THEN 'restore'
        WHEN r.write_kind='correct' OR typ='activity.workbookCorrection' THEN 'correction'
        WHEN r.rev=1 THEN 'create' ELSE 'content' END
        WHERE r.write_kind IS DISTINCT FROM 'set_purpose'
      UNION ALL SELECT 'gap' WHERE r.write_kind='unknown'
      UNION ALL SELECT 'revoke' WHERE r.kind='retraction'
        OR (NOT ('all'=ANY(r.purpose)) AND NOT (prior.purpose <@ r.purpose))
      UNION ALL SELECT 'grant' WHERE r.kind='value' AND
        ((NOT ('all'=ANY(prior.purpose)) AND NOT (r.purpose <@ prior.purpose)) OR r.write_kind='restore')
      UNION ALL SELECT 'epoch' WHERE r.write_kind='set_purpose' AND
        ((prior.purpose @> r.purpose AND prior.purpose <@ r.purpose) OR ('all'=ANY(prior.purpose) AND 'all'=ANY(r.purpose)))
      UNION ALL SELECT CASE WHEN r.data->'held'='true'::jsonb AND r.kind='value' THEN 'hold' ELSE 'release' END
        WHERE typ='companion.memoryHold' AND r.write_kind IS DISTINCT FROM 'set_purpose'
    LOOP
      PERFORM shadow_record(r.learner_id,b,r.tick,'fact',r.fact_id,op,r.command_id,
        NULLIF(r.rev-1,0)::text,r.rev::text,prior.revision_epoch,r.revision_epoch,prior.purpose,r.purpose,address,target);
    END LOOP;
    IF shadow_selection_type(typ) THEN PERFORM shadow_authority(b,r); END IF;
  END $$`,
  `CREATE FUNCTION capture_revision() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    SELECT access_epoch INTO STRICT NEW.revision_epoch FROM facts WHERE learner_id=NEW.learner_id AND id=NEW.fact_id;
    IF NEW.rev>1 AND NEW.write_kind IS NULL THEN NEW.write_kind:='unknown'; END IF;
    RETURN NEW;
  END $$`,
  `CREATE FUNCTION log_revision() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE typ text; b bigint;
  BEGIN
    SELECT f.type,l.shadow_build INTO STRICT typ,b FROM facts f JOIN learners l ON l.id=f.learner_id
      WHERE f.learner_id=NEW.learner_id AND f.id=NEW.fact_id;
    IF typ='companion.memoryHold' OR shadow_selection_type(typ)
      OR NEW.write_kind IN ('set_purpose','restore','unknown') OR NEW.kind='retraction' THEN
      UPDATE learners SET auth_changed_tick=GREATEST(auth_changed_tick,NEW.tick) WHERE id=NEW.learner_id;
    END IF;
    PERFORM shadow_revision(b,NEW,typ);
    RETURN NULL;
  END $$`,
  'CREATE TRIGGER revision_epoch BEFORE INSERT ON fact_revs FOR EACH ROW EXECUTE FUNCTION capture_revision()',
  'CREATE TRIGGER record_revision AFTER INSERT ON fact_revs FOR EACH ROW EXECUTE FUNCTION log_revision()',
  `CREATE FUNCTION log_command() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    PERFORM shadow_record(NEW.learner_id,shadow_build,NEW.tick,'command',NEW.id,'receipt',NEW.id)
      FROM learners WHERE id=NEW.learner_id;
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER record_command AFTER INSERT ON commands FOR EACH ROW
     WHEN (NEW.tick IS NOT NULL) EXECUTE FUNCTION log_command()`,
  `CREATE FUNCTION order_selection() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.effective_tick IS NOT NULL AND OLD.effective_tick IS NULL THEN
      NEW.effective_order:=nextval('shadow_source_order');
    END IF;
    IF NEW.selection_ended_tick IS NOT NULL AND OLD.selection_ended_tick IS NULL THEN
      NEW.superseded_order:=nextval('shadow_source_order');
    END IF;
    IF NEW.invalidated_tick IS NOT NULL AND OLD.invalidated_tick IS NULL THEN
      NEW.invalidated_order:=nextval('shadow_source_order');
    END IF;
    RETURN NEW;
  END $$`,
  `CREATE TRIGGER stamp_selection BEFORE INSERT OR UPDATE OF effective_tick,selection_ended_tick,invalidated_tick
    ON derivations FOR EACH ROW WHEN (NOT NEW.is_shadow) EXECUTE FUNCTION order_selection()`,
  `CREATE FUNCTION log_selection() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE b bigint; k text; who text:=NEW.learner_id;
  BEGIN
    SELECT shadow_build INTO b FROM learners WHERE id=who;
    k:=jsonb_build_array(NEW.slot_type,NEW.slot_key)::text;
    IF NEW.effective_tick IS NOT NULL AND OLD.effective_tick IS NULL THEN
      PERFORM shadow_record(who,b,NEW.effective_tick,'slot',k,'effective',NEW.id,NULL,NEW.id);
    END IF;
    IF NEW.selection_ended_tick IS NOT NULL AND OLD.selection_ended_tick IS NULL THEN
      PERFORM shadow_record(who,b,NEW.selection_ended_tick,'slot',k,'superseded',NEW.id,NEW.id);
    END IF;
    IF NEW.invalidated_tick IS NOT NULL AND OLD.invalidated_tick IS NULL AND NOT EXISTS
      (SELECT FROM erasure_requests WHERE learner_id=who AND generation=NEW.invalidated_tick) THEN
      PERFORM shadow_record(who,b,NEW.invalidated_tick,'slot',k,'invalidated',NEW.id,NEW.id);
    END IF;
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER record_selection AFTER INSERT OR UPDATE OF effective_tick,selection_ended_tick,invalidated_tick
    ON derivations FOR EACH ROW WHEN (NOT NEW.is_shadow) EXECUTE FUNCTION log_selection()`,
  // The graph is incomplete until P3. Remove every generation rather than guessing reachability.
  `CREATE FUNCTION purge_projections() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE who text:=NEW.learner_id; b bigint;
  BEGIN
    UPDATE learners SET projection_floor=NEW.generation,auth_changed_tick=NEW.generation,active_build=NULL
      WHERE id=who RETURNING shadow_build INTO b;
    ${tables.map(table => `DELETE FROM ${table} WHERE learner_id=who;`).join('\n    ')}
    PERFORM shadow_record(who,b,NEW.generation,'lifecycle','learner','erase',NEW.generation::text);
    PERFORM shadow_record(who,b,NEW.generation,'coverage','history','gap',NEW.generation::text);
    RETURN NULL;
  END $$`,
  'CREATE TRIGGER purge_shadow AFTER INSERT ON erasure_requests FOR EACH ROW EXECUTE FUNCTION purge_projections()',
];
