import { shadowSlot, tables } from './capture.ts';

// Shadow-only maintenance. Build under a consistent snapshot, then fence publication.
// A concurrent learner write forces a retry, never a partial head. No active reader uses B.
export const recovery = [
  // Prefix acknowledgment is scoped to a build and generation. A missing or out-of-order
  // batch leaves the cursor on the last verified signal. Full recovery handles explicit gaps.
  `CREATE FUNCTION advance_shadow(who text, job text, target bigint, b bigint, deliveries text[])
    RETURNS boolean LANGUAGE plpgsql AS $$
  DECLARE cursor_row work; next_rows text[]; last_tick bigint; last_ordinal bigint; complete boolean;
  BEGIN
    IF COALESCE(cardinality(deliveries),0) NOT BETWEEN 1 AND 512 THEN RETURN false; END IF;
    PERFORM 1 FROM learners WHERE id=who AND shadow_build=b FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO cursor_row FROM work WHERE learner_id=who AND id=job AND generation=target AND state='ready'
      AND family='projection' AND shadow_cursor_build=b;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT array_agg(change_id ORDER BY tick,ordinal),max(tick),(array_agg(ordinal ORDER BY tick DESC,ordinal DESC))[1]
      INTO next_rows,last_tick,last_ordinal FROM (
        SELECT tick,ordinal,change_id,change_kind FROM change_set
        WHERE learner_id=who AND build_id=b AND (tick,ordinal)>(cursor_row.shadow_cursor_tick,cursor_row.shadow_cursor_ordinal)
        ORDER BY tick,ordinal LIMIT cardinality(deliveries)
      ) batch WHERE change_kind<>'gap' AND (ordinal=1 OR
        EXISTS (SELECT FROM change_set p WHERE p.learner_id=who AND p.build_id=b
          AND p.tick=batch.tick AND p.ordinal=batch.ordinal-1));
    IF deliveries IS DISTINCT FROM next_rows THEN RETURN false; END IF;
    complete:=last_tick=cursor_row.requested_tick AND NOT EXISTS (SELECT FROM change_set
      WHERE learner_id=who AND build_id=b AND (tick,ordinal)>(last_tick,last_ordinal));
    UPDATE work SET shadow_cursor_tick=last_tick,shadow_cursor_ordinal=last_ordinal,
      state=CASE WHEN complete THEN 'satisfied' ELSE state END,
      execution_ref=CASE WHEN complete THEN NULL ELSE execution_ref END
      WHERE learner_id=who AND id=job AND generation=target AND state='ready';
    IF NOT FOUND THEN RETURN false; END IF;
    IF complete THEN
      UPDATE work_outbox SET state='routed_delivered' WHERE learner_id=who AND work_id=job AND generation=target;
    END IF;
    RETURN true;
  END $$`,
  `CREATE FUNCTION rebuild_shadow(who text, job text, target bigint) RETURNS boolean LANGUAGE plpgsql AS $$
  DECLARE base learners; b bigint; r fact_revs; e record; deletion bigint;
  BEGIN
    -- Competing builders must not insert the same next build. No foreground path takes this lock.
    IF NOT pg_try_advisory_xact_lock(7264042,hashtext(jsonb_build_array(current_schema(),who,'shadow')::text))
      THEN RETURN false; END IF;
    SELECT l.* INTO base FROM learners l JOIN work w ON w.learner_id=l.id
      WHERE l.id=who AND w.id=job AND w.generation=target AND w.state='ready'
        AND w.slot_type='${shadowSlot}' AND w.slot_key='v1' AND w.deriver='${shadowSlot}';
    IF NOT FOUND THEN RETURN false; END IF;
    b:=base.shadow_build+1;
    SELECT COALESCE(max(generation),0) INTO deletion FROM erasure_requests WHERE learner_id=who;
    IF deletion>0 THEN
      PERFORM shadow_record(who,b,deletion,'lifecycle','learner','erase',deletion::text);
    END IF;
    IF base.projection_floor>0 THEN
      PERFORM shadow_record(who,b,base.projection_floor,'coverage','history','gap',base.projection_floor::text);
    END IF;
    -- Merge source metadata before opening any revision bodies. The shared order is assigned
    -- on the original rows even when a legacy writer supplies no command-local ordinal.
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
    WHERE s.learner_id=who AND s.slot_type NOT IN ('${shadowSlot}','kernel.authCleanup') AND s.changed_tick>deletion
      AND (s.current_id IS NULL OR x.gather_tick>=deletion)
      AND NOT EXISTS (SELECT FROM tombstones WHERE learner_id=who AND kind='fact' AND id=s.slot_key);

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
  // Explicit maintenance, never invoked on a production read. Keep the current shadow and any active build.
  `CREATE FUNCTION discard_shadow(who text, obsolete bigint) RETURNS void LANGUAGE plpgsql AS $$
  BEGIN
    IF NOT EXISTS (SELECT FROM learners WHERE id=who AND shadow_build>obsolete AND active_build IS DISTINCT FROM obsolete)
      THEN RAISE EXCEPTION 'cannot discard current generation'; END IF;
    ${tables.map(table => `DELETE FROM ${table} WHERE learner_id=who AND build_id=obsolete;`).join('\n    ')}
  END $$`,
];
