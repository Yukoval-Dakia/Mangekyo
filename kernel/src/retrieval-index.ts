import type { DbQuery } from './db/types.ts';
import { defineRetrievalUtilizationFunctions, migrateRetrievalUtilization } from './retrieval-utilization.ts';

const indexedTypes = "('content.asset','content.knowledgeName','activity.workspaceEntry','companion.memoryAssertion','companion.mistakeCrystal','learner.studyMark','activity.workbookAttempt','learner.playbook','companion.claim','content.examSpec','content.corpusExcerpt','content.localRubricOverlay')";

export async function migrateRetrievalIndex(tx: DbQuery) {
  await tx.query(`CREATE TABLE retrieval_index (
    learner_id text NOT NULL, fact_id text NOT NULL, rev integer NOT NULL, fact_type text NOT NULL,
    tier text NOT NULL CHECK (tier IN ('hot','warm','cold')), valid_at timestamptz NOT NULL,
    invalid_at timestamptz, occurred_at timestamptz NOT NULL, recorded_tick bigint NOT NULL, valid_until timestamptz,
    importance_floor real NOT NULL DEFAULT 0.35, search_tsv tsvector NOT NULL, alias_text text NOT NULL,
    concept_ids text[] NOT NULL, basis_ids text[] NOT NULL, tag_terms text[] NOT NULL,
    utilization_hits integer NOT NULL DEFAULT 0, utilization_misses integer NOT NULL DEFAULT 0,
    miss_streak integer NOT NULL DEFAULT 0, last_used_at timestamptz,
    cognitive_state text NOT NULL DEFAULT 'active' CHECK (cognitive_state IN ('active','disputed','resolved','relapse_watch')),
    resolved_at timestamptz, exposure_kind text CHECK (exposure_kind IN ('independent','hinted','solution_seen')),
    error_stage text, procedure_kind text CHECK (procedure_kind IN ('verified_playbook','verified_bridge')),
    embed_text text NOT NULL DEFAULT '',
    conclusion_tier text NOT NULL DEFAULT 'explicit' CHECK (conclusion_tier IN ('explicit','deductive','inductive','contradiction')),
    source_ids text[] NOT NULL DEFAULT '{}', source_max_tick bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (learner_id,fact_id), UNIQUE (learner_id,fact_id,rev),
    FOREIGN KEY (learner_id,fact_id,rev) REFERENCES fact_revs(learner_id,fact_id,rev) ON DELETE CASCADE
  )`);
  await tx.query(`CREATE TABLE retrieval_embeddings (
    learner_id text NOT NULL, fact_id text NOT NULL, rev integer NOT NULL, model text NOT NULL,
    dim integer NOT NULL CHECK (dim BETWEEN 1 AND 4096), vec real[] NOT NULL CHECK (cardinality(vec)=dim),
    PRIMARY KEY (learner_id,fact_id,rev,model),
    FOREIGN KEY (learner_id,fact_id,rev) REFERENCES retrieval_index(learner_id,fact_id,rev) ON DELETE CASCADE
  )`);
  await migrateRetrievalUtilization(tx);
  await tx.query('CREATE INDEX retrieval_search_gin ON retrieval_index USING gin(search_tsv)');
  await tx.query('CREATE INDEX retrieval_concepts_gin ON retrieval_index USING gin(concept_ids)');
  await tx.query('CREATE INDEX retrieval_basis_gin ON retrieval_index USING gin(basis_ids)');
  await tx.query('CREATE INDEX retrieval_current_tier_idx ON retrieval_index(learner_id,tier,valid_at DESC) WHERE invalid_at IS NULL');
  await defineRetrievalFunctions(tx);
  await tx.query(`CREATE TRIGGER clear_retrieval_update AFTER UPDATE OF current_rev,access_epoch,purpose,retracted_rev ON facts
    FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION clear_retrieval_fact()`);
  await tx.query('CREATE TRIGGER clear_retrieval_erase AFTER DELETE ON facts FOR EACH ROW EXECUTE FUNCTION clear_retrieval_fact()');
  await tx.query('CREATE TRIGGER clear_retrieval_tombstone AFTER INSERT ON tombstones FOR EACH ROW EXECUTE FUNCTION clear_retrieval_fact()');
  await tx.query('CREATE TRIGGER refresh_retrieval_revision AFTER INSERT ON fact_revs FOR EACH ROW EXECUTE FUNCTION refresh_retrieval_fact()');
  await tx.query(`SELECT rebuild_retrieval_fact(learner_id,id) FROM facts WHERE type IN ${indexedTypes} AND retracted_rev IS NULL`);
}

/** Idempotent (re)definition of every retrieval function; shared by the v20 install and the v21 in-place upgrade. */
export async function defineRetrievalFunctions(tx: DbQuery) {
  await tx.query(`CREATE OR REPLACE FUNCTION retrieval_trgm(text,text) RETURNS real IMMUTABLE LANGUAGE sql AS 'SELECT 0::real'`);
  await tx.query(`CREATE OR REPLACE FUNCTION retrieval_trgm_match(text,text) RETURNS boolean STABLE LANGUAGE sql AS 'SELECT false'`);
  await tx.query(`DO $migration$
    DECLARE extension_schema text;
    BEGIN
      BEGIN
        CREATE EXTENSION IF NOT EXISTS pg_trgm;
      EXCEPTION WHEN feature_not_supported OR insufficient_privilege OR undefined_file THEN NULL;
      END;
      SELECT n.nspname INTO extension_schema FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
      WHERE e.extname='pg_trgm';
      IF extension_schema IS NOT NULL THEN
        EXECUTE format('CREATE INDEX IF NOT EXISTS retrieval_alias_gin ON retrieval_index USING gin (alias_text %I.gin_trgm_ops)',extension_schema);
        EXECUTE format('CREATE OR REPLACE FUNCTION retrieval_trgm(text,text) RETURNS real IMMUTABLE LANGUAGE sql AS %L',
          format('SELECT %I.word_similarity($1,$2)',extension_schema));
        EXECUTE format('CREATE OR REPLACE FUNCTION retrieval_trgm_match(text,text) RETURNS boolean STABLE LANGUAGE sql AS %L',
          format('SELECT $1 OPERATOR(%I.<%%) $2',extension_schema));
      END IF;
    END $migration$`);
  await tx.query(`CREATE OR REPLACE FUNCTION retrieval_terms(input text) RETURNS tsvector LANGUAGE sql IMMUTABLE AS $terms$
    SELECT to_tsvector('simple', input || ' ' || COALESCE((
      SELECT string_agg(substr(input,offset_at,2),' ')
      FROM generate_series(1,length(input)-1) offset_at
      WHERE substr(input,offset_at,2) ~ '^[[:alnum:]]{2}$'
        AND substr(input,offset_at,2) ~ '[㐀-䶿一-鿿豈-﫿]'
    ),''))
  $terms$`);
  await tx.query(`CREATE OR REPLACE FUNCTION retrieval_source_refs(kind text, data jsonb)
    RETURNS TABLE(id text, rev text, epoch text) LANGUAGE sql IMMUTABLE AS $refs$
    WITH direct_refs AS (
      SELECT ref FROM jsonb_path_query(data,'$.basis[*]') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.sourceUses[*]') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.evidence[*]') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.evidence_refs[*]') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.reflection.evidence_refs[*]') ref WHERE kind='learner.playbook'
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.belief.objectBasis[*]') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.scope.basis[*]') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.links[*]') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.evidence_refs[*].question_evidence.paper') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.evidence_refs[*].question_evidence.question') ref
      UNION ALL SELECT data#>'{belief,supersedes}'
      UNION ALL SELECT jsonb_build_object('id',data#>'{belief,turn}') WHERE kind='companion.memoryAssertion'
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.sourceRefs[*]') ref
      UNION ALL SELECT jsonb_build_object('id',data->>'conceptId') WHERE kind='companion.mistakeCrystal'
      UNION ALL SELECT data->'verification'
      UNION ALL SELECT data->'source' WHERE kind='activity.organizerNote'
      UNION ALL SELECT data#>'{sourceRef,fact}'
      UNION ALL SELECT data->'attempt' WHERE kind='activity.workbookCorrection'
      UNION ALL SELECT jsonb_build_object('id',data->'entityId') WHERE kind='content.knowledgeName'
      UNION ALL SELECT jsonb_build_object('id',data#>'{scope,object}') WHERE data#>>'{scope,kind}'='object'
      UNION ALL SELECT jsonb_build_object('id',data->'materialId','rev',data->'materialRev') WHERE data->>'materialId' IS NOT NULL
      UNION ALL SELECT jsonb_build_object('id',data->'paperId','rev',data->'paperRev') WHERE data->>'paperId' IS NOT NULL
      UNION ALL SELECT jsonb_build_object('id',data->'attemptId') WHERE data->>'attemptId' IS NOT NULL
      UNION ALL SELECT item->'sourceQuestionRef' || jsonb_build_object('epoch',item->'sourceAccessEpoch')
        FROM jsonb_path_query(data,'$.paper.questions[*]') item WHERE item->>'sourceQuestionRef' IS NOT NULL
      UNION ALL SELECT item->'sourceQuestionRef' || jsonb_build_object('epoch',item->'sourceAccessEpoch')
        FROM jsonb_path_query(data,'$.questions[*]') item WHERE item->>'sourceQuestionRef' IS NOT NULL
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.paper.questions[*].sourceBasis[*]') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.questions[*].sourceBasis[*]') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.paper.questions[*].sharedMaterials[*].source') ref
      UNION ALL SELECT ref FROM jsonb_path_query(data,'$.questions[*].sharedMaterials[*].source') ref
    )
    SELECT DISTINCT ref->>'id',ref->>'rev',COALESCE(ref->>'accessEpoch',ref->>'epoch') FROM direct_refs WHERE ref->>'id' IS NOT NULL
  $refs$`);
  await tx.query(`CREATE OR REPLACE FUNCTION rebuild_retrieval_fact(who text,target text) RETURNS void LANGUAGE plpgsql AS $project$
    DECLARE subject record; terms text; dependencies text[]; concepts text[]; labels text[]; available boolean;
      expires timestamptz; begins timestamptz; occurred timestamptz; base_time timestamptz := statement_timestamp();
      exp_kind text; err_stage text; proc_kind text; tier_concl text := 'explicit'; raw_exp text; up_max_tick bigint := 0;
    BEGIN
      SELECT f.*,r.data INTO subject FROM facts f JOIN fact_revs r
        ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=who AND f.id=target AND f.retracted_rev IS NULL AND f.type IN ${indexedTypes}
        AND f.purpose&&ARRAY['teaching','all'] AND r.purpose&&ARRAY['teaching','all']
        AND NOT EXISTS(SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=target);
      IF NOT FOUND THEN RETURN; END IF;
      IF subject.type IN ('content.asset','activity.workspaceEntry') THEN
        IF subject.data->>'kind' NOT IN ('concept','method','archetype') OR subject.data->>'merged_into' IS NOT NULL THEN RETURN; END IF;
        terms := concat_ws(' ',left(subject.data->>'title',240), (
          SELECT string_agg(left(alias,120),' ') FROM jsonb_array_elements_text(COALESCE(subject.data->'aliases','[]')) alias));
        concepts := ARRAY[target];
      ELSIF subject.type='content.knowledgeName' THEN
        terms := left(subject.data->>'normalized',240);
        concepts := ARRAY[subject.data->>'entityId'];
      ELSIF subject.type='companion.mistakeCrystal' THEN
        IF subject.data->>'withdrawn' IS NOT NULL OR COALESCE(subject.data->>'rule','')='' THEN RETURN; END IF;
        terms := left(subject.data->>'rule',500);
        concepts := ARRAY[subject.data->>'conceptId'];
        tier_concl := 'deductive';
      ELSIF subject.type='learner.studyMark' THEN
        IF subject.data->>'withdrawn'='true' THEN RETURN; END IF;
        terms := left(subject.data->>'head',300);
      ELSIF subject.type='companion.memoryAssertion' THEN
        IF subject.data#>>'{belief,forgotten}'='true' OR
           COALESCE(subject.data->>'kind','misconception') NOT IN ('observation','misconception','state') OR
           NOT (subject.data ? 'evidence' OR subject.data ? 'evidence_refs')
           THEN RETURN; END IF;
        IF EXISTS(SELECT 1 FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
          WHERE f.learner_id=who AND f.type=subject.type AND r.data#>>'{belief,supersedes,id}'=target) THEN RETURN; END IF;
        terms := left(subject.data->>'text',2000);
        tier_concl := CASE WHEN COALESCE(subject.data->>'kind','misconception')='misconception' THEN 'inductive' ELSE 'deductive' END;
        SELECT array_agg(id) INTO concepts FROM (
          SELECT ref->>'id' AS id FROM jsonb_path_query(subject.data,'$.links[*]') ref WHERE ref->>'kind'='concept'
          UNION SELECT subject.data#>>'{scope,object}' WHERE subject.data#>>'{scope,kind}'='object'
        ) AS concepts;
      ELSIF subject.type='activity.workbookAttempt' THEN
        IF NOT jsonb_path_exists(subject.data,'$.feedback[*] ? (@.result == "incorrect" || @.result == "partial")') THEN RETURN; END IF;
        SELECT COALESCE(string_agg(concat_ws(' ', fb->>'questionId', fb->>'errorStage', fb->>'note'), ' '), ''),
          (array_agg(fb->>'errorStage') FILTER (WHERE fb->>'errorStage' IS NOT NULL))[1]
        INTO terms, err_stage
        FROM jsonb_path_query(subject.data,'$.feedback[*] ? (@.result == "incorrect" || @.result == "partial")') fb;
        IF subject.data->>'helpLevel' IN ('independent','hinted','solution_seen') THEN exp_kind := subject.data->>'helpLevel'; END IF;
        SELECT array_agg(DISTINCT cid) INTO concepts FROM (
          SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(fb->'conceptIds')='array' THEN fb->'conceptIds' ELSE '[]'::jsonb END) AS cid
          FROM jsonb_path_query(subject.data,'$.feedback[*] ? (@.result == "incorrect" || @.result == "partial")') fb
        ) AS cids;
      ELSIF subject.type='learner.playbook' THEN
        IF subject.data->>'withdrawn'='true' OR subject.data->>'status'='retired' THEN RETURN; END IF;
        terms := left(concat_ws(' ', subject.data->>'strategyId',
          (SELECT string_agg(s,' ') FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(subject.data->'strategy_steps')='array' THEN subject.data->'strategy_steps' ELSE '[]'::jsonb END) s),
          subject.data#>>'{reflection,rationale}'), 2000);
        IF subject.data->>'status'='verified' THEN proc_kind := 'verified_playbook'; END IF;
        tier_concl := 'deductive';
      ELSIF subject.type='companion.claim' THEN
        IF subject.data->>'action'='forget' OR (subject.data->>'authority' IS DISTINCT FROM 'directive' AND subject.data->>'category' IS DISTINCT FROM 'refusal') THEN RETURN; END IF;
        terms := left(COALESCE(subject.data->>'text', subject.data->>'quote', ''), 2000);
        tier_concl := 'explicit';
      ELSIF subject.type IN ('content.examSpec','content.corpusExcerpt','content.localRubricOverlay') THEN
        terms := left(concat_ws(' ', subject.data->>'title', subject.data->>'region', subject.data->>'subject',
          subject.data->>'summary', subject.data->>'excerpt', subject.data->>'rule'), 2000);
        tier_concl := 'explicit';
      END IF;
      IF subject.type<>'activity.workbookAttempt' AND COALESCE(terms,'')='' THEN RETURN; END IF;
      IF subject.data->>'conclusion_tier' IN ('explicit','deductive','inductive','contradiction') THEN
        tier_concl := subject.data->>'conclusion_tier';
      END IF;
      SELECT COALESCE(array_agg(label),'{}') INTO labels FROM (
        SELECT DISTINCT lower(left(label,32)) AS label FROM (
          SELECT label FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(subject.data->'tags')='array' THEN subject.data->'tags' ELSE '[]'::jsonb END) label
          UNION ALL SELECT subject.data#>>'{scope,subject}'
        ) AS tags WHERE length(label)>=2 ORDER BY label LIMIT 8
      ) AS named;

      WITH RECURSIVE upstream(id,rev,epoch,path) AS (
        SELECT ref.id,ref.rev,ref.epoch,ARRAY[target] FROM retrieval_source_refs(subject.type,subject.data) ref
        UNION ALL
        SELECT ref.id,ref.rev,ref.epoch,up.path||up.id FROM upstream up
        JOIN facts f ON f.learner_id=who AND f.id=up.id
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        CROSS JOIN LATERAL retrieval_source_refs(f.type,r.data) ref
        WHERE NOT up.id=ANY(up.path) AND cardinality(up.path)<9
      ), bounded AS (SELECT * FROM upstream LIMIT 65)
      SELECT COALESCE(array_agg(DISTINCT up.id) FILTER(WHERE up.id<>target),'{}'),
        count(*)<=64 AND COALESCE(bool_and(f.id IS NOT NULL AND r.rev IS NOT NULL AND f.retracted_rev IS NULL AND f.purpose&&ARRAY['teaching','all']
          AND r.purpose&&ARRAY['teaching','all'] AND (up.rev IS NULL OR f.current_rev::text=up.rev)
          AND (up.epoch IS NULL OR f.access_epoch::text=up.epoch)
          AND NOT (up.id=ANY(up.path)) AND cardinality(up.path)<9
          AND NOT EXISTS(SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=up.id)),true),
        max(CASE WHEN pg_input_is_valid(r.data->>'submittedAt','timestamptz') THEN (r.data->>'submittedAt')::timestamptz END),
        COALESCE(max(f.changed_tick), 0)
      INTO dependencies,available,occurred,up_max_tick FROM bounded up
      LEFT JOIN facts f ON f.learner_id=who AND f.id=up.id
      LEFT JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev);
      IF NOT available OR cardinality(dependencies)>64 THEN RETURN; END IF;
      IF subject.type='companion.memoryAssertion' AND cardinality(dependencies)=0 THEN RETURN; END IF;
      IF subject.type='companion.mistakeCrystal' AND cardinality(dependencies)<3 THEN RETURN; END IF;
      IF subject.type IN ('content.knowledgeName','learner.studyMark','activity.workbookAttempt')
        AND cardinality(dependencies)=0 THEN RETURN; END IF;

      raw_exp := COALESCE(subject.data->>'ttl',subject.data#>>'{scope,validUntil}',subject.data->>'valid_until');
      IF raw_exp IS NOT NULL AND pg_input_is_valid(raw_exp,'timestamptz') THEN expires := raw_exp::timestamptz; END IF;
      occurred := COALESCE(CASE WHEN pg_input_is_valid(subject.data->>'submittedAt','timestamptz') THEN (subject.data->>'submittedAt')::timestamptz END,occurred,base_time);
      begins := COALESCE(CASE WHEN pg_input_is_valid(subject.data#>>'{scope,validFrom}','timestamptz') THEN (subject.data#>>'{scope,validFrom}')::timestamptz END,occurred);
      IF expires IS NOT NULL AND expires<=base_time THEN RETURN; END IF;
      INSERT INTO retrieval_index(learner_id,fact_id,rev,fact_type,tier,valid_at,occurred_at,recorded_tick,
        valid_until,invalid_at,search_tsv,alias_text,concept_ids,basis_ids,tag_terms,
        exposure_kind,error_stage,procedure_kind,embed_text,conclusion_tier,source_ids,source_max_tick)
      VALUES(who,target,subject.current_rev,subject.type,
        CASE WHEN subject.type IN ('content.asset','content.knowledgeName','activity.workspaceEntry','companion.mistakeCrystal') THEN 'warm'
          WHEN occurred >= base_time - interval '14 days' THEN 'hot' ELSE 'warm' END, begins,occurred,subject.changed_tick,
        expires,expires,retrieval_terms(terms),terms,array_remove(COALESCE(concepts,'{}'),NULL),dependencies,labels,
        exp_kind,err_stage,proc_kind,COALESCE(left(terms,2000),''),tier_concl,dependencies,GREATEST(subject.changed_tick,up_max_tick))
      ON CONFLICT (learner_id,fact_id) DO UPDATE SET
        search_tsv=EXCLUDED.search_tsv,alias_text=EXCLUDED.alias_text,concept_ids=EXCLUDED.concept_ids,
        basis_ids=EXCLUDED.basis_ids,tag_terms=EXCLUDED.tag_terms,exposure_kind=EXCLUDED.exposure_kind,
        error_stage=EXCLUDED.error_stage,procedure_kind=EXCLUDED.procedure_kind,embed_text=EXCLUDED.embed_text,
        conclusion_tier=EXCLUDED.conclusion_tier,source_ids=EXCLUDED.source_ids,source_max_tick=EXCLUDED.source_max_tick;
      IF subject.type IN ('content.asset','companion.memoryAssertion','companion.mistakeCrystal','learner.studyMark','learner.playbook','companion.claim','content.examSpec','content.corpusExcerpt','content.localRubricOverlay')
        AND jsonb_typeof(subject.data#>'{embedding,vector}')='array'
        AND jsonb_array_length(subject.data#>'{embedding,vector}') BETWEEN 1 AND 4096
        AND subject.data#>>'{embedding,model}' IS NOT NULL THEN
        INSERT INTO retrieval_embeddings(learner_id,fact_id,rev,model,dim,vec)
        SELECT who,target,subject.current_rev,subject.data#>>'{embedding,model}',
          jsonb_array_length(subject.data#>'{embedding,vector}'),
          ARRAY(SELECT part::real FROM jsonb_array_elements_text(subject.data#>'{embedding,vector}') part)
        ON CONFLICT DO NOTHING;
      END IF;
    END $project$`);
  await tx.query(`CREATE OR REPLACE FUNCTION rebuild_retrieval_dependents(who text, source_id text) RETURNS void LANGUAGE plpgsql AS $dependents$
    DECLARE dep record;
    BEGIN
      -- Re-authorizing a source (e.g. save_only -> teaching) re-indexes the facts that cite it. The index rows
      -- of those dependents were already removed fail-closed, so dependents are walked forward from the
      -- fact revisions themselves; rebuild_retrieval_fact then re-verifies EVERY (transitive) dependency and
      -- only re-admits a fact when all of them are live, teaching-visible and free of tombstones.
      FOR dep IN (
        WITH RECURSIVE downstream(id, path) AS (
          SELECT DISTINCT f.id, ARRAY[source_id, f.id] FROM facts f
          JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
          WHERE f.learner_id=who AND f.id<>source_id AND f.retracted_rev IS NULL
            AND EXISTS (SELECT 1 FROM retrieval_source_refs(f.type, r.data) ref WHERE ref.id=source_id)
          UNION
          SELECT DISTINCT nxt.id, up.path||nxt.id FROM downstream up
          JOIN facts nxt ON nxt.learner_id=who AND nxt.retracted_rev IS NULL
          JOIN fact_revs nr ON (nr.learner_id,nr.fact_id,nr.rev)=(nxt.learner_id,nxt.id,nxt.current_rev)
          WHERE NOT nxt.id=ANY(up.path) AND cardinality(up.path)<9
            AND EXISTS (SELECT 1 FROM retrieval_source_refs(nxt.type, nr.data) ref WHERE ref.id=up.id)
        ), ranked AS (SELECT DISTINCT f.id, f.changed_tick FROM downstream up JOIN facts f ON f.learner_id=who AND f.id=up.id
          WHERE f.type IN ${indexedTypes} AND f.retracted_rev IS NULL ORDER BY f.changed_tick, f.id LIMIT 64)
        SELECT id FROM ranked
      ) LOOP
        PERFORM rebuild_retrieval_fact(who, dep.id);
      END LOOP;
    END $dependents$`);
  await tx.query(`CREATE OR REPLACE FUNCTION clear_retrieval_fact() RETURNS trigger LANGUAGE plpgsql AS $clear$
    DECLARE who text; target text; queue text; item text; regranted boolean := false;
      same_rev boolean := false; self_rebuild boolean := false;
    BEGIN
      IF TG_TABLE_NAME='tombstones' THEN
        IF NEW.kind <> 'fact' THEN RETURN NULL; END IF;
        who := NEW.learner_id; target := NEW.id;
        DELETE FROM memory_utilization u WHERE (u.learner_id,u.fact_id)=(who,target) AND u.feedback='forget';
      ELSE
        who := OLD.learner_id; target := OLD.id;
        IF TG_TABLE_NAME='facts' AND TG_OP='UPDATE' THEN
          IF NEW.type='companion.memoryAssertion' AND 'memory-undo'=ANY(NEW.purpose) AND NOT 'memory-undo'=ANY(OLD.purpose) THEN
            INSERT INTO memory_utilization(learner_id,fact_id,rev,event_id,scene,feedback,basis_ids)
            SELECT i.learner_id,i.fact_id,i.rev,'forget:'||NEW.current_rev,'companion_turn','forget',i.basis_ids
            FROM retrieval_index i WHERE (i.learner_id,i.fact_id)=(who,target)
            ON CONFLICT DO NOTHING;
          ELSE
            DELETE FROM memory_utilization u WHERE (u.learner_id,u.fact_id)=(who,target) AND u.feedback='forget';
          END IF;
          -- A still-live source that changed revision or purpose re-opens its dependents for rebuild.
          -- NEW/OLD are facts rows only inside this branch; never reference facts-only columns elsewhere
          -- because this function also fires for tombstones (which has no such fields).
          IF NEW.retracted_rev IS NULL THEN
            SELECT string_agg(fact_id, ',') INTO queue FROM retrieval_index
            WHERE learner_id=who AND fact_id<>target AND basis_ids @> ARRAY[target];
            regranted := NEW.purpose&&ARRAY['teaching','all'] AND NOT OLD.purpose&&ARRAY['teaching','all'];
            IF NEW.current_rev = OLD.current_rev THEN
              same_rev := true;
              self_rebuild := NEW.type IN ${indexedTypes} AND NEW.purpose&&ARRAY['teaching','all'];
            ELSE
              IF queue IS NOT NULL THEN
                PERFORM set_config('mangekyo.rebuild_queue',
                  concat_ws(',', NULLIF(current_setting('mangekyo.rebuild_queue', true), ''), queue), true);
              END IF;
              IF regranted THEN
                PERFORM set_config('mangekyo.regrant_queue',
                  concat_ws(',', NULLIF(current_setting('mangekyo.regrant_queue', true), ''), target), true);
              END IF;
            END IF;
          END IF;
        ELSE
          DELETE FROM memory_utilization u WHERE (u.learner_id,u.fact_id)=(who,target) AND u.feedback='forget';
        END IF;
      END IF;
      DELETE FROM retrieval_index i WHERE i.learner_id=who AND (i.fact_id=target OR i.basis_ids @> ARRAY[target]);
      PERFORM clear_retrieval_use(who,target);
      IF same_rev THEN
        IF self_rebuild THEN
          PERFORM rebuild_retrieval_fact(who, target);
        END IF;
        IF queue IS NOT NULL THEN
          FOR item IN SELECT DISTINCT unnest(string_to_array(queue, ',')) LOOP
            PERFORM rebuild_retrieval_fact(who, item);
          END LOOP;
        END IF;
        IF regranted THEN
          PERFORM rebuild_retrieval_dependents(who, target);
        END IF;
      END IF;
      RETURN NULL;
    END $clear$`);
  await tx.query(`CREATE OR REPLACE FUNCTION refresh_retrieval_fact() RETURNS trigger LANGUAGE plpgsql AS $refresh$
    DECLARE replaced text; kind text; queue text; regrants text; item text; can_teach boolean := false;
    BEGIN
      IF NEW.kind='value' THEN
        SELECT f.type, f.retracted_rev IS NULL AND f.purpose&&ARRAY['teaching','all'] INTO kind, can_teach
        FROM facts f WHERE (f.learner_id,f.id)=(NEW.learner_id,NEW.fact_id);
        IF kind='companion.memoryAssertion' THEN
          replaced := NEW.data#>>'{belief,supersedes,id}';
          IF replaced IS NOT NULL THEN
            DELETE FROM retrieval_index i WHERE i.learner_id=NEW.learner_id AND (i.fact_id=replaced OR i.basis_ids @> ARRAY[replaced]);
          END IF;
        END IF;
        IF kind IN ${indexedTypes} THEN PERFORM rebuild_retrieval_fact(NEW.learner_id,NEW.fact_id); END IF;
        IF kind='companion.memoryHold' AND NEW.data->>'held'='true' THEN
          PERFORM record_retrieval_use(NEW.learner_id,i.fact_id,i.rev,NEW.fact_id,'companion_turn','hold',NEW.fact_id)
          FROM retrieval_index i WHERE i.learner_id=NEW.learner_id AND i.fact_id=NEW.data->>'target';
        ELSIF kind='activity.retentionPosttestSubmission' THEN
          PERFORM record_retrieval_posttest(NEW.learner_id,NEW.fact_id,NEW.data);
        END IF;
      END IF;
      regrants := COALESCE(NULLIF(current_setting('mangekyo.regrant_queue', true), ''), '');
      IF regrants <> '' THEN
        PERFORM set_config('mangekyo.regrant_queue', '', true);
      END IF;
      IF NEW.kind='value' AND can_teach AND NEW.purpose&&ARRAY['teaching','all'] AND NEW.rev>1
        AND EXISTS (SELECT 1 FROM fact_revs prev WHERE (prev.learner_id,prev.fact_id,prev.rev)=(NEW.learner_id,NEW.fact_id,NEW.rev-1)
          AND NOT prev.purpose&&ARRAY['teaching','all']) THEN
        regrants := concat_ws(',', NULLIF(regrants, ''), NEW.fact_id);
      END IF;
      IF regrants <> '' THEN
        FOR item IN SELECT DISTINCT unnest(string_to_array(regrants, ',')) LOOP
          PERFORM rebuild_retrieval_dependents(NEW.learner_id, item);
        END LOOP;
      END IF;
      queue := COALESCE(NULLIF(current_setting('mangekyo.rebuild_queue', true), ''), '');
      IF queue <> '' THEN
        PERFORM set_config('mangekyo.rebuild_queue', '', true);
        FOR item IN SELECT DISTINCT unnest(string_to_array(queue, ',')) LOOP
          PERFORM rebuild_retrieval_fact(NEW.learner_id, item);
        END LOOP;
      END IF;
      RETURN NULL;
    END $refresh$`);
}

/** v21: a database already at v20 keeps its old trigger bodies unless they are redefined; crystals are then indexed. */
export async function upgradeRetrievalFunctions(tx: DbQuery) {
  await defineRetrievalFunctions(tx);
  await tx.query("SELECT rebuild_retrieval_fact(learner_id,id) FROM facts WHERE type='companion.mistakeCrystal' AND retracted_rev IS NULL");
}

/** v24: cognitive_state, bitemporal resolution, 4-tier conclusions, staleness watermark, and pgvector halfvec(512) HNSW. */
export async function migrateRetrievalCognitiveV2(tx: DbQuery) {
  await tx.query(`ALTER TABLE retrieval_index
    ADD COLUMN IF NOT EXISTS cognitive_state text NOT NULL DEFAULT 'active' CHECK (cognitive_state IN ('active','disputed','resolved','relapse_watch')),
    ADD COLUMN IF NOT EXISTS resolved_at timestamptz,
    ADD COLUMN IF NOT EXISTS exposure_kind text CHECK (exposure_kind IN ('independent','hinted','solution_seen')),
    ADD COLUMN IF NOT EXISTS error_stage text,
    ADD COLUMN IF NOT EXISTS procedure_kind text CHECK (procedure_kind IN ('verified_playbook','verified_bridge')),
    ADD COLUMN IF NOT EXISTS embed_text text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS conclusion_tier text NOT NULL DEFAULT 'explicit' CHECK (conclusion_tier IN ('explicit','deductive','inductive','contradiction')),
    ADD COLUMN IF NOT EXISTS source_ids text[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS source_max_tick bigint NOT NULL DEFAULT 0`);
  await tx.query('CREATE INDEX IF NOT EXISTS retrieval_cognitive_filter_idx ON retrieval_index (learner_id, cognitive_state, fact_type, tier) WHERE invalid_at IS NULL');
  await tx.query('CREATE INDEX IF NOT EXISTS retrieval_conclusion_tier_idx ON retrieval_index (learner_id, conclusion_tier) WHERE invalid_at IS NULL');
  await tx.query(`DO $migration$
    DECLARE ext_schema text;
    BEGIN
      BEGIN
        CREATE EXTENSION IF NOT EXISTS vector;
      EXCEPTION WHEN feature_not_supported OR insufficient_privilege OR undefined_file THEN NULL;
      END;
      SELECT n.nspname INTO ext_schema FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector';
      IF ext_schema IS NOT NULL THEN
        EXECUTE format('ALTER TABLE retrieval_embeddings ADD COLUMN IF NOT EXISTS vec_half %I.halfvec(512)', ext_schema);
        EXECUTE format('UPDATE retrieval_embeddings SET vec_half = vec::%I.halfvec(512) WHERE dim = 512 AND vec_half IS NULL', ext_schema);
        EXECUTE format('CREATE INDEX IF NOT EXISTS retrieval_embeddings_hnsw_idx ON retrieval_embeddings USING hnsw (vec_half %I.halfvec_cosine_ops) WITH (m = 16, ef_construction = 128)', ext_schema);
        EXECUTE format($fn$
          CREATE OR REPLACE FUNCTION sync_retrieval_embedding_halfvec() RETURNS trigger LANGUAGE plpgsql AS $trg$
          BEGIN
            IF NEW.dim = 512 AND NEW.vec IS NOT NULL AND (NEW.vec_half IS NULL OR (TG_OP = 'UPDATE' AND NEW.vec IS DISTINCT FROM OLD.vec)) THEN
              NEW.vec_half := NEW.vec::%I.halfvec(512);
            END IF;
            RETURN NEW;
          END $trg$
        $fn$, ext_schema);
        DROP TRIGGER IF EXISTS sync_retrieval_embedding_halfvec_trg ON retrieval_embeddings;
        CREATE TRIGGER sync_retrieval_embedding_halfvec_trg BEFORE INSERT OR UPDATE ON retrieval_embeddings
          FOR EACH ROW EXECUTE FUNCTION sync_retrieval_embedding_halfvec();
      END IF;
    END $migration$`);
  await defineRetrievalFunctions(tx);
  await defineRetrievalUtilizationFunctions(tx);
  await tx.query(`SELECT rebuild_retrieval_fact(learner_id,id) FROM facts
    WHERE type IN ('learner.playbook','companion.claim','companion.memoryAssertion','activity.workbookAttempt','companion.mistakeCrystal','content.examSpec','content.corpusExcerpt','content.localRubricOverlay')
      AND retracted_rev IS NULL`);
}
