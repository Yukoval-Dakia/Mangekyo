import type { Db, DbQuery } from './db/types.ts';
import { ensureRetrievalFeedback } from './retrieval-feedback.ts';

// Content contracts are owned by the modules. Only project the searchable fields of each shape.
const learningTypes = "('activity.textMaterial','activity.intakeDocument','content.textbookPage')";
export const learningKind = (type: 'f.type' | 'i.fact_type', data: 'r.data') => `(${type} IN ${learningTypes}
  OR (${type}='content.asset' AND ${data}->>'kind' IS NOT DISTINCT FROM 'question')
  OR (${type}='activity.workspaceEntry' AND ${data}->>'kind' IS NOT DISTINCT FROM 'page'))`;

async function defineLearningRetrieval(tx: DbQuery) {
  await tx.query(`CREATE OR REPLACE FUNCTION retrieval_learning_text(kind text, data jsonb)
    RETURNS text LANGUAGE plpgsql IMMUTABLE AS $summary$
    DECLARE body text; heading text := left(data->>'title',240);
    BEGIN
      IF data->>'archived'='true' OR data->>'withdrawn'='true' OR data->>'mergedInto' IS NOT NULL
        OR data->>'merged_into' IS NOT NULL THEN RETURN NULL; END IF;
      CASE kind
        WHEN 'activity.textMaterial' THEN body := data->>'text';
        WHEN 'activity.workspaceEntry' THEN body := data->>'body';
        WHEN 'activity.intakeDocument' THEN
          IF data#>>'{extraction,status}' IN ('failed','pending') OR data->>'purposePreset' IN ('save_only','turn_only')
            THEN RETURN NULL; END IF;
          heading := concat_ws(' ',heading,left(data#>>'{original,name}',240));
          body := data#>>'{extraction,text}';
        WHEN 'content.asset' THEN
          -- A question can also contain answer, rubric and explanation text blocks.
          SELECT block#>>'{body,text}' INTO body FROM jsonb_path_query(data,'$.blocks[*]') block
          WHERE block->>'id'=data->>'promptBlockId' AND block#>>'{body,kind}'='text' AND block->>'parentId' IS NULL
            AND block->>'id' !~* '(^|[-_.:])(ans|answers?|solutions?|rubrics?|explanation|hints?|grading|key)([-_.:0-9]|$)'
            AND jsonb_typeof(block#>'{body,text}')='string' LIMIT 1;
          IF concat_ws(chr(10),heading,body) ~ '(^|[[:cntrl:]])[[:space:]]*(参考答案|标准答案|答案|评分要点|评分标准|解析|解题思路)[[:space:]]*[：:]'
            THEN RETURN NULL; END IF;
        WHEN 'content.textbookPage' THEN
          SELECT string_agg(fragment,' ' ORDER BY pos) INTO body FROM (
            SELECT left(block#>>'{body,text}',1000) AS fragment, pos
            FROM jsonb_path_query(data,'$.blocks[*]') WITH ORDINALITY AS blocks(block,pos)
            WHERE block#>>'{body,kind}'='text' AND block#>>'{body,text}' ~ '[^[:space:]]'
            ORDER BY pos LIMIT 12
          ) excerpts;
        ELSE RETURN NULL;
      END CASE;
      IF body IS NULL OR body !~ '[^[:space:]]' THEN RETURN NULL; END IF;
      RETURN left(concat_ws(' ',heading,left(body,2000)),2000);
    END $summary$`);

  // Capture writes the preview first. The intake's immutable first revision owns the reverse link.
  await tx.query(`CREATE INDEX IF NOT EXISTS retrieval_material_origin_idx ON fact_revs(learner_id,(data->>'materialId'))
    WHERE rev=1 AND data->>'materialId' IS NOT NULL`);
  await tx.query(`CREATE OR REPLACE FUNCTION retrieval_source_refs(who text, owner_id text, fact_kind text, payload jsonb)
    RETURNS TABLE(id text, rev text, epoch text) LANGUAGE sql STABLE ROWS 4 AS $paired$
    SELECT * FROM retrieval_source_refs(fact_kind,payload)
    UNION
    SELECT COALESCE(payload->>'intakeId',payload->>'intakeDocumentId'),NULL,NULL
    WHERE fact_kind='activity.textMaterial' AND COALESCE(payload->>'intakeId',payload->>'intakeDocumentId') IS NOT NULL
    UNION
    SELECT ref->>'id',ref->>'rev',NULL FROM jsonb_path_query(payload,'$.blocks[*].body.source.fact') ref
      WHERE ref->>'id' IS NOT NULL
    UNION
    SELECT ref->>'id',ref->>'rev',NULL FROM jsonb_path_query(payload,'$.blocks[*].body.target.fact') ref
      WHERE ref->>'id' IS NOT NULL
    UNION
    SELECT f.id,NULL,NULL FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
    WHERE fact_kind='activity.textMaterial' AND r.learner_id=who AND r.rev=1 AND r.data->>'materialId'=owner_id
      AND f.type='activity.intakeDocument'
    UNION
    -- After physical erasure only the tombstone for stableId('intake-document', materialId) remains.
    SELECT t.id,NULL,NULL FROM tombstones t WHERE fact_kind='activity.textMaterial' AND t.learner_id=who AND t.kind='fact'
      AND t.id=upper(left(encode(sha256(convert_to('["intake-document",'||to_json(owner_id)::text||']','UTF8')),'hex'),26))
  $paired$`);
}

// Overload for learning records only. The v24 two-argument projector continues to own all other shapes.
async function defineLearningProjector(tx: DbQuery) {
  await tx.query(`CREATE OR REPLACE FUNCTION rebuild_retrieval_fact(who text,target text,revision integer)
    RETURNS void LANGUAGE plpgsql SET jit = off AS $learning$
    DECLARE subject record; terms text; dependencies text[]; concepts text[]; labels text[]; upstream_tick bigint;
    BEGIN
      SELECT f.type,f.changed_tick,r.data INTO subject FROM facts f
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE (f.learner_id,f.id,f.current_rev)=(who,target,revision) AND ${learningKind('f.type', 'r.data')}
        AND f.retracted_rev IS NULL AND r.kind='value'
        AND f.purpose&&ARRAY['teaching','all'] AND r.purpose&&ARRAY['teaching','all']
        AND NOT EXISTS(SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=target);
      IF NOT FOUND THEN RETURN; END IF;
      terms := retrieval_learning_text(subject.type,subject.data);
      IF terms IS NULL THEN RETURN; END IF;

      WITH RECURSIVE upstream(id,rev,epoch,path,parent_type) AS (
        SELECT ref.id,ref.rev,ref.epoch,ARRAY[target],subject.type
        FROM retrieval_source_refs(who,target,subject.type,subject.data) ref
        UNION ALL
        SELECT ref.id,ref.rev,ref.epoch,up.path||up.id,f.type FROM upstream up
        -- Each hop follows a single current revision by primary key. Keep the recursive
        -- estimate from turning each hop into a scan of all revisions of the learner.
        CROSS JOIN LATERAL (
          SELECT fact.id, fact.type, rev.data FROM facts fact
          JOIN fact_revs rev ON (rev.learner_id,rev.fact_id,rev.rev)=(fact.learner_id,fact.id,fact.current_rev)
          WHERE fact.learner_id=who AND fact.id=up.id LIMIT 1
        ) f
        CROSS JOIN LATERAL retrieval_source_refs(who,f.id,f.type,f.data) ref
        WHERE NOT up.id=ANY(up.path) AND cardinality(up.path)<9
          AND NOT (ref.id=up.path[cardinality(up.path)] AND (f.type,up.parent_type) IN (
            ('activity.textMaterial','activity.intakeDocument'),('activity.intakeDocument','activity.textMaterial')))
      ), bounded AS (SELECT * FROM upstream LIMIT 65)
      SELECT COALESCE(array_agg(DISTINCT up.id),'{}'),max(f.changed_tick) INTO dependencies,upstream_tick
      FROM bounded up LEFT JOIN LATERAL (
        SELECT * FROM facts WHERE learner_id=who AND id=up.id LIMIT 1
      ) f ON true
      LEFT JOIN LATERAL (
        SELECT * FROM fact_revs WHERE (learner_id,fact_id,rev)=(f.learner_id,f.id,f.current_rev) LIMIT 1
      ) r ON true
      HAVING count(*)<=64 AND NOT COALESCE(bool_or(
        f.id IS NULL OR r.rev IS NULL OR f.retracted_rev IS NOT NULL OR r.kind<>'value'
        OR NOT f.purpose&&ARRAY['teaching','all'] OR NOT r.purpose&&ARRAY['teaching','all']
        OR (up.rev IS NOT NULL AND f.current_rev::text<>up.rev) OR (up.epoch IS NOT NULL AND f.access_epoch::text<>up.epoch)
        OR up.id=ANY(up.path) OR cardinality(up.path)>=9
        OR (f.type='activity.intakeDocument' AND r.data->>'purposePreset' IN ('save_only','turn_only'))
        OR (subject.type='activity.textMaterial' AND f.type='activity.intakeDocument'
          AND r.data#>>'{extraction,status}' IN ('failed','pending'))
        OR EXISTS(SELECT 1 FROM tombstones t WHERE t.learner_id=who AND t.kind='fact' AND t.id=up.id)
      ),false);
      IF NOT FOUND THEN RETURN; END IF;

      concepts := ARRAY(SELECT DISTINCT cid FROM (
        SELECT ref#>>'{}' AS cid FROM jsonb_path_query(subject.data,'$.conceptIds[*]') ref WHERE jsonb_typeof(ref)='string'
        UNION ALL SELECT link->>'kcId' FROM jsonb_path_query(subject.data,'$.assessment_contract[*].kcLinks[*]') link
          WHERE subject.type='content.asset' AND jsonb_typeof(link->'kcId')='string'
        UNION ALL SELECT ref->>'id' FROM jsonb_path_query(subject.data,'$.blocks[*].body.allOf[*]') ref
          WHERE ref->>'field'='knowledge'
      ) ids WHERE cid<>'' ORDER BY cid LIMIT 64);
      labels := ARRAY(SELECT DISTINCT lower(left(tag,32)) FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(subject.data->'tags')='array' THEN subject.data->'tags' ELSE '[]' END
      ) tag WHERE length(tag)>=2 ORDER BY 1 LIMIT 8);
      INSERT INTO retrieval_index(learner_id,fact_id,rev,fact_type,tier,valid_at,occurred_at,recorded_tick,
        search_tsv,alias_text,concept_ids,basis_ids,tag_terms,embed_text,source_ids,source_max_tick)
      VALUES(who,target,revision,subject.type,'warm',statement_timestamp(),statement_timestamp(),subject.changed_tick,
        retrieval_terms(terms),terms,concepts,dependencies,labels,terms,dependencies,greatest(subject.changed_tick,upstream_tick))
      ON CONFLICT (learner_id,fact_id) DO NOTHING;
    END $learning$`);
}

// The access projection covers retrieval_source_refs(kind,data). The learning overload
// additionally follows block references and the paired intake/material in both directions.
async function defineLearningDependents(tx: DbQuery) {
  await tx.query(`CREATE OR REPLACE FUNCTION learning_block_sources(payload jsonb)
    RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $sources$
    SELECT ARRAY(
      SELECT COALESCE(payload->>'intakeId',payload->>'intakeDocumentId')
      UNION SELECT ref->>'id' FROM jsonb_path_query(payload,'$.blocks[*].body.source.fact') ref
      UNION SELECT ref->>'id' FROM jsonb_path_query(payload,'$.blocks[*].body.target.fact') ref
    )
  $sources$`);
  const extra = "data ?| ARRAY['blocks','intakeId','intakeDocumentId']";
  await tx.query(`CREATE INDEX IF NOT EXISTS retrieval_learning_block_sources_idx
    ON fact_revs USING gin(learning_block_sources(data)) WHERE ${extra}`);
  await tx.query(`CREATE OR REPLACE FUNCTION learning_retrieval_dependents(who text, root_id text)
    RETURNS TABLE(id text) LANGUAGE sql STABLE ROWS 8 AS $walk$
    WITH RECURSIVE
    -- These two types are not in the access projection. Restrict to their current
    -- revisions before extracting links and share that small set across the walk.
    transient AS MATERIALIZED (
      SELECT f.id, f.type, r.rev, r.data FROM facts f
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=who AND f.type IN ('activity.interactiveCheck','activity.calcArtifact')
        AND f.retracted_rev IS NULL AND f.purpose&&ARRAY['teaching','all']
    ), transient_links AS MATERIALIZED (
      SELECT t.id, t.rev::text AS ver, ref.id AS source_id FROM transient t
      CROSS JOIN LATERAL retrieval_source_refs(t.type,t.data) ref
    ), touched(key, depth) AS (
      SELECT root_id, 0
      UNION
      SELECT child.id, up.depth+1 FROM touched up
      CROSS JOIN LATERAL (
        SELECT d.output_key AS id, d.output_version AS ver
        FROM dependency d
        WHERE d.learner_id=who AND d.input_kind='fact' AND d.input_key=up.key
          AND d.build_id=(SELECT shadow_build FROM learners WHERE id=who)
          AND d.role='access' AND d.output_kind='fact'
        UNION ALL
        SELECT r.fact_id, r.rev::text FROM fact_revs r
        WHERE r.learner_id=who AND r.${extra} AND learning_block_sources(r.data) @> ARRAY[up.key]
        UNION ALL
        SELECT r.data->>'materialId', NULL FROM fact_revs r
        JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
        WHERE r.learner_id=who AND r.fact_id=up.key AND r.rev=1 AND f.type='activity.intakeDocument'
        UNION ALL
        SELECT t.id, t.ver FROM transient_links t WHERE t.source_id=up.key
      ) link
      -- Probe the unique current row after resolving each link. Before ANALYZE a reversed
      -- join can re-extract every block source once per unrelated child.
      CROSS JOIN LATERAL (
        SELECT f.id FROM facts f WHERE f.learner_id=who AND f.id=link.id AND f.retracted_rev IS NULL
          AND (link.ver IS NULL OR f.current_rev::text=link.ver)
          AND f.purpose&&ARRAY['teaching','all'] LIMIT 1
      ) child
      WHERE up.depth<8 AND child.id<>root_id
    )
    SELECT DISTINCT key FROM touched WHERE depth>0
  $walk$`);
}

// v24 already clears both the root and every index row containing its id in basis_ids.
// Run after that invalidation, including when a grant changes without a new revision.
async function defineLearningRefresh(tx: DbQuery) {
  await tx.query(`CREATE OR REPLACE FUNCTION refresh_learning_retrieval() RETURNS trigger LANGUAGE plpgsql AS $refresh$
    DECLARE who text := NEW.learner_id; target text; revision integer; material text; refill boolean; queued text[];
    BEGIN
      IF TG_TABLE_NAME='facts' THEN
        target := NEW.id; revision := NEW.current_rev; refill := true;
      ELSE
        target := NEW.fact_id; revision := NEW.rev;
        IF NEW.rev=1 AND NEW.data->>'materialId' IS NOT NULL AND EXISTS (
          SELECT 1 FROM facts WHERE learner_id=who AND id=target AND type='activity.intakeDocument'
        ) THEN
          material := NEW.data->>'materialId';
          WITH removed AS (
            DELETE FROM retrieval_index i USING fact_revs r
            WHERE (i.learner_id,i.fact_id,i.rev)=(r.learner_id,r.fact_id,r.rev)
              AND i.learner_id=who AND (i.fact_id=material OR i.basis_ids @> ARRAY[material])
              AND ${learningKind('i.fact_type', 'r.data')} RETURNING i.fact_id
          ) SELECT array_append(array_agg(fact_id),material) INTO queued FROM removed;
        ELSIF revision>1 THEN
          -- Before refresh_retrieval_revision consumes the v24 queue, reuse the exact invalidated ids.
          queued := string_to_array(current_setting('mangekyo.rebuild_queue',true),',');
          refill := EXISTS (SELECT 1 FROM fact_revs prev
            WHERE (prev.learner_id,prev.fact_id,prev.rev)=(who,target,revision-1)
              AND (prev.kind='retraction' OR NOT prev.purpose&&ARRAY['teaching','all']));
          IF EXISTS (SELECT 1 FROM facts WHERE learner_id=who AND id=target AND type='activity.intakeDocument') THEN
            queued := array_append(queued,NEW.data->>'materialId');
          END IF;
        END IF;
      END IF;
      IF NOT NEW.purpose&&ARRAY['teaching','all'] THEN RETURN NULL; END IF;
      PERFORM rebuild_retrieval_fact(who,target,revision);
      IF refill THEN
        -- Regrant only wakes current downstream candidates. The projector reopens every witness.
        PERFORM rebuild_retrieval_fact(who,f.id,f.current_rev)
        FROM learning_retrieval_dependents(who,target) wake JOIN facts f ON f.id=wake.id AND f.learner_id=who
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(who,f.id,f.current_rev)
        WHERE f.learner_id=who AND f.id<>target AND f.retracted_rev IS NULL AND f.purpose&&ARRAY['teaching','all']
          AND ${learningKind('f.type', 'r.data')}
          AND NOT EXISTS (SELECT 1 FROM retrieval_index i WHERE (i.learner_id,i.fact_id)=(who,f.id));
      ELSIF cardinality(queued)>0 THEN
        PERFORM rebuild_retrieval_fact(who,f.id,f.current_rev) FROM facts f WHERE f.learner_id=who AND f.id=ANY(queued);
      END IF;
      RETURN NULL;
    END $refresh$`);
  await tx.query(`CREATE OR REPLACE TRIGGER refresh_learning_revision AFTER INSERT ON fact_revs
    FOR EACH ROW WHEN (NEW.kind='value') EXECUTE FUNCTION refresh_learning_retrieval()`);
  await tx.query(`CREATE OR REPLACE TRIGGER refresh_study_grant AFTER UPDATE OF access_epoch,purpose,retracted_rev ON facts
    FOR EACH ROW WHEN (NEW.current_rev=OLD.current_rev AND NEW.retracted_rev IS NULL AND NEW.* IS DISTINCT FROM OLD.*)
    EXECUTE FUNCTION refresh_learning_retrieval()`);
}

/** Install under the schema migration lock on both clean and already deployed v24 databases. */
export async function ensureLearningRetrieval(db: Db) {
  await db.schemaTransaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(7264040, hashtext(current_schema()::text))');
    await defineLearningRetrieval(tx);
    // Both recursive checks cap the upstream set at 65 rows. After ANALYZE their estimated costs
    // can still trigger LLVM compilation per fact. Match the learning projector on the v24 overload
    // for both fresh and upgraded databases. PostgreSQL restores the caller's jit setting on return.
    await tx.query('ALTER FUNCTION rebuild_retrieval_fact(text, text) SET jit = off');
    await defineLearningProjector(tx);
    await defineLearningDependents(tx);
    await defineLearningRefresh(tx);
    await ensureRetrievalFeedback(tx);
    await tx.query(`SELECT rebuild_retrieval_fact(f.learner_id,f.id,f.current_rev) FROM facts f
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.retracted_rev IS NULL AND f.purpose&&ARRAY['teaching','all'] AND ${learningKind('f.type', 'r.data')}
        AND NOT EXISTS (SELECT 1 FROM retrieval_index i WHERE (i.learner_id,i.fact_id)=(f.learner_id,f.id))`);
  });
}
