import { EXTERNAL_SOURCE_DENIAL_LABEL } from '../external-source-guard.ts';

// The selection revision is its authority epoch. The fact itself normally stays storage-only.
// Use the same continuous recipient/purpose identity as the external selection protocol.
export const authority = [
  // Full persisted type grammar from external-source-host.moduleFor. Legacy connector
  // selections keep their original fact type even after canonical commands update them.
  `CREATE FUNCTION shadow_selection_type(typ text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT typ='capture.externalSelection' OR typ COLLATE "C" SIMILAR TO 'capture.[a-zA-Z0-9_-]+Selection'
  $$`,
  `CREATE FUNCTION shadow_uses(r fact_revs)
    RETURNS TABLE(recipient text, purpose text, since_epoch text) LANGUAGE sql STABLE AS $$
    SELECT u->>'id',u->>'purpose',COALESCE(u->>'sinceEpoch',r.rev::text)
    FROM jsonb_array_elements(CASE
      WHEN r.data->>'preset' IN ('turn-only','temporary') THEN r.data->'recipients'
      WHEN r.data ? 'continuity' THEN r.data->'continuity'
      WHEN r.data->>'preset' IN ('storage','learning') THEN
        jsonb_build_array(jsonb_build_object('id',r.learner_id,'purpose','storage')) || (r.data->'recipients')
      ELSE '[]'::jsonb END) u
    WHERE r.kind='value' AND r.data->'active'='true'::jsonb
  $$`,
  `CREATE FUNCTION shadow_authority(b bigint, r fact_revs) RETURNS void LANGUAGE plpgsql AS $$
  DECLARE prior fact_revs; delta record; changed boolean:=false;
  BEGIN
    SELECT * INTO prior FROM fact_revs WHERE learner_id=r.learner_id AND fact_id=r.fact_id AND rev=r.rev-1;
    FOR delta IN
      WITH before_uses AS (SELECT * FROM shadow_uses(prior)),
           after_uses AS (SELECT * FROM shadow_uses(r))
      SELECT a.recipient AS old_id,z.recipient AS new_id,a.purpose AS old_use,z.purpose AS new_use
      FROM before_uses a FULL JOIN after_uses z
        ON (a.recipient,a.purpose,a.since_epoch,prior.data->'root',COALESCE(prior.data->'connectorId','null'::jsonb)) =
           (z.recipient,z.purpose,z.since_epoch,r.data->'root',COALESCE(r.data->'connectorId','null'::jsonb))
      WHERE a.recipient IS NULL OR z.recipient IS NULL
      ORDER BY a.recipient COLLATE "C",a.purpose COLLATE "C",z.recipient COLLATE "C",z.purpose COLLATE "C"
    LOOP
      changed:=true;
      PERFORM shadow_record(r.learner_id,b,r.tick,'selection',r.fact_id,
        CASE WHEN delta.old_id IS NULL THEN 'grant' ELSE 'revoke' END,r.command_id,
        prior.rev::text,r.rev::text,prior.rev,r.rev,
        array_remove(ARRAY[delta.old_use],NULL),array_remove(ARRAY[delta.new_use],NULL),NULL,
        jsonb_build_array(COALESCE(delta.old_id,delta.new_id),COALESCE(delta.old_use,delta.new_use))::text);
    END LOOP;
    IF NOT changed THEN
      PERFORM shadow_record(r.learner_id,b,r.tick,'selection',r.fact_id,'epoch',r.command_id,
        prior.rev::text,r.rev::text,prior.rev,r.rev);
    END IF;
  END $$`,
  // Match listExternalSourceDenials, including persisted connector-specific denial labels.
  `CREATE FUNCTION order_denial() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    NEW.denial_order:=nextval('shadow_source_order');
    RETURN NEW;
  END $$`,
  `CREATE TRIGGER stamp_denial BEFORE INSERT ON effects FOR EACH ROW WHEN
    (NEW.owner_kind='session' AND (NEW.label='${EXTERNAL_SOURCE_DENIAL_LABEL}' OR NEW.label LIKE '%-access-denial'))
    EXECUTE FUNCTION order_denial()`,
  `CREATE FUNCTION log_denial() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE b bigint;
  BEGIN
    UPDATE learners SET auth_changed_tick=GREATEST(auth_changed_tick,NEW.started_tick)
      WHERE id=NEW.learner_id RETURNING shadow_build INTO STRICT b;
    PERFORM shadow_record(NEW.learner_id,b,NEW.started_tick,'denial',NEW.owner_id,'revoke',NEW.label,part=>NEW.step_key);
    RETURN NULL;
  END $$`,
  `CREATE TRIGGER record_denial AFTER INSERT ON effects FOR EACH ROW WHEN (NEW.denial_order IS NOT NULL)
    EXECUTE FUNCTION log_denial()`,
];
