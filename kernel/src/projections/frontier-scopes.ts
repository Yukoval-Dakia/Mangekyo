import { queryRows } from '../db/insert.ts';
import type { ReadTransaction, SqlValue } from '../db/types.ts';
import type { FactId } from '../declarations/ids.ts';
import { liveHoldTargets } from './holds.ts';

const NOT_TOMBSTONED =
  "NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)";
const LIVE_PURPOSE = `CASE WHEN f.purpose=r.purpose OR 'all'=ANY(r.purpose) THEN f.purpose
  WHEN 'all'=ANY(f.purpose) THEN r.purpose
  ELSE ARRAY(SELECT p FROM unnest(f.purpose) p WHERE p=ANY(r.purpose)) END`;
const ULID_SQL = `'^[0-9A-HJKMNP-TV-Z]{26}$'`;

const holdClause = (col: string, excludeHeld: boolean) =>
  excludeHeld ? `AND NOT (ARRAY[${col}] && ${liveHoldTargets})` : '';

const existsNonTombstoned = (idCol: string) =>
  `EXISTS (SELECT 1 FROM facts tf WHERE tf.learner_id=$1 AND tf.id=${idCol}
    AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=tf.id))`;

const edgeRecord = (alias: string) =>
  `(CASE WHEN ${alias} ? 'edge' AND jsonb_typeof(${alias}->'edge')<>'null'
    THEN ${alias}->'edge' ELSE ${alias} END)`;

const anchorRef = (value: string) =>
  `CASE WHEN jsonb_typeof(${value})='object'
    THEN coalesce(nullif(${value}->'sourceUse','null'::jsonb), nullif(${value}->'fact','null'::jsonb), ${value})
    ELSE ${value} END`;

const anchorTarget = (value: string) => {
  const ref = anchorRef(value);
  return `CASE WHEN jsonb_typeof(${ref})='object' THEN ${ref}->>'id'
    WHEN jsonb_typeof(${ref})='string' THEN ${ref}#>>'{}' END`;
};

const anchorValid = (refSql: string, targetSql: string) => {
  const epoch = `coalesce(nullif(${refSql}->'accessEpoch','null'::jsonb),nullif(${refSql}->'epoch','null'::jsonb))`;
  const revOk = `CASE WHEN NOT (${refSql} ? 'rev') THEN true
    WHEN jsonb_typeof(${refSql}->'rev')='number' AND (${refSql}->>'rev') ~ '^[1-9][0-9]{0,9}$'
    THEN (${refSql}->>'rev')::bigint<=2147483647 ELSE false END`;
  return `${targetSql} ~ ${ULID_SQL}
    AND ${existsNonTombstoned(targetSql)}
    AND CASE WHEN jsonb_typeof(${refSql})='object' THEN (
      (jsonb_typeof(${refSql}->'learner') IS DISTINCT FROM 'string'
        OR char_length(${refSql}->>'learner') NOT BETWEEN 1 AND 256 OR ${refSql}->>'learner'=$1)
      AND (${revOk})
      AND (${epoch} IS NULL OR (jsonb_typeof(${epoch}) IN ('string','number')
        AND (${epoch}#>>'{}') ~ '^(0|[1-9][0-9]{0,17})$'))
    ) ELSE true END`;
};

export const PLANNING_CORE_TYPES = [
  'content.asset', 'content.knowledgeEdge', 'content.textbookPage',
  'activity.workbookPaper', 'activity.workbookAttempt', 'activity.workbookCorrection',
  'learner.workbookAppealGrade', 'activity.retentionPaper', 'activity.retentionPosttest',
  'activity.retentionPosttestSubmission', 'activity.recallIssuance', 'activity.recallSubmission',
  'activity.helpExposure', 'activity.studyTurn', 'activity.textMaterial', 'activity.intakeDocument',
  'activity.studyRecord', 'activity.studyGoal', 'learner.studyMark',
  'learner.cognitiveRebuttal', 'plan.organizerTask', 'plan.rule', 'companion.memoryAssertion',
  'capture.source',
] as const;

export const MEMORIZE_CORE_TYPES = [
  'activity.workbookPaper', 'activity.workbookAttempt', 'learner.workbookAppealGrade',
  'activity.textMaterial', 'activity.intakeDocument', 'capture.source', 'activity.studyRecord',
] as const;

export const MEMORIZE_EDGE_SUBKINDS = [
  'targets_concept', 'encompasses', 'subskill_of', 'part_of',
  'prereq_of', 'prerequisite', 'confuses_with', 'confusable', 'contrasts_with',
] as const;

export const MEMORIZE_ALLOWED_TYPES = [
  ...MEMORIZE_CORE_TYPES, 'content.asset', 'activity.workspaceEntry', 'content.knowledgeEdge',
] as const;

export const LIVING_MINE_TYPES = [
  'activity.organizerNote', 'activity.workbookAttempt', 'content.textbookPage',
  'content.asset', 'activity.workspaceEntry', 'activity.textMaterial',
] as const;

export const NEAR_MISS_TYPES = [
  'content.asset', 'content.knowledgeEdge', 'activity.workbookPaper',
  'activity.workbookAttempt', 'learner.workbookAppealGrade',
] as const;

export const BACKTRACE_TYPES = [
  'content.asset', 'activity.workspaceEntry', 'content.knowledgeEdge', 'content.textbookPage',
  'activity.workbookPaper', 'activity.workbookAttempt', 'learner.workbookAppealGrade',
  'activity.textMaterial',
] as const;

const RECORD_HOP1_STRUCT_RELS = `('basis','references','source','submission','frozen_question','targets_concept')`;
const RECORD_HOP2_STRUCT_RELS = `('basis','references','source','submission','frozen_question')`;
const RECORD_EVENT_TYPES_SQL =
  `('activity.workbookAttempt','activity.retentionPosttestSubmission','learner.cognitiveRebuttal',` +
  `'activity.helpExposure','activity.workbookCorrection','learner.workbookAppealGrade')`;
const ATTEMPT_TYPES_SQL = `('activity.workbookAttempt','activity.retentionPosttestSubmission')`;
const STRUCT_ASSET_TYPES_SQL = `('content.asset','activity.workspaceEntry','content.textbookPage','capture.source')`;
const WB_DOC_TYPES_SQL =
  `('activity.workbookPaper','activity.workbookAttempt','activity.retentionPosttestSubmission')`;
const BACKTRACE_REL =
  `('targets_concept','variant_of','instance_of','canonical_archetype','maps_to_chapter','explains')`;

export type ExtendedFlowScope =
  | 'planning'
  | 'memorize'
  | 'livingMine'
  | { readonly records: readonly string[] }
  | { readonly nearMiss: Readonly<{ paperId: string; sourceQuestionId?: string }> }
  | {
    readonly backtrace: Readonly<{
      paperId: string; conceptIds: readonly string[]; questionIds: readonly string[];
    }>;
  };

const seedDataRefs = (param: string) => `seed_refs AS MATERIALIZED (
  SELECT target FROM (
    SELECT CASE WHEN jsonb_typeof(elem)='string' THEN elem#>>'{}'
      WHEN jsonb_typeof(elem)='object' THEN coalesce(elem->>'id', elem->'fact'->>'id') END AS target
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    CROSS JOIN LATERAL (
      SELECT elem FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.data->'links')='array' THEN r.data->'links' ELSE '[]'::jsonb END) elem
      UNION ALL SELECT elem FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.data->'evidence')='array' THEN r.data->'evidence' ELSE '[]'::jsonb END) elem
      UNION ALL SELECT elem FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.data->'evidence_refs')='array'
          THEN r.data->'evidence_refs' ELSE '[]'::jsonb END) elem
      UNION ALL SELECT r.data->'sourceRef' WHERE r.data ? 'sourceRef'
    ) refs(elem)
    WHERE f.learner_id=$1 AND f.id=ANY(${param}::text[]) AND f.retracted_rev IS NULL
      AND r.kind='value' AND ${NOT_TOMBSTONED}
  ) parsed WHERE target ~ ${ULID_SQL}
)`;

const variantFamiliesCte = (src: string, excludeHeld: boolean) => `variant_families AS MATERIALIZED (
  SELECT DISTINCT ${edgeRecord('r.data')}->'variant'->>'familyId' AS family_id
  FROM ${src} s
  JOIN facts f ON f.learner_id=$1 AND f.id=s.edge_id AND f.current_rev=s.edge_rev AND f.retracted_rev IS NULL
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE s.relation='variant_of' AND r.kind='value' AND (${LIVE_PURPOSE}) && ARRAY[$2,'all']::text[]
    AND ${NOT_TOMBSTONED} ${holdClause('f.id', excludeHeld)}
    AND jsonb_typeof(${edgeRecord('r.data')}->'variant')='object'
    AND jsonb_typeof(${edgeRecord('r.data')}->'variant'->'familyId')='string'
    AND (${edgeRecord('r.data')}->'variant'->>'familyId')<>''
)`;

const coveredVariantFamilyEdgesCte = `vf AS MATERIALIZED (
  SELECT e.edge_id, e.from_id, e.to_id
  FROM object_head h JOIN active ON TRUE
  JOIN object_edge e ON e.learner_id=h.learner_id AND e.build_id=h.build_id
    AND e.edge_id=h.object_id AND e.edge_rev=h.current_rev AND e.valid_to_tick IS NULL
  JOIN facts f ON (f.learner_id,f.id,f.current_rev,f.access_epoch)
                 =(h.learner_id,h.object_id,h.current_rev,h.access_epoch)
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  JOIN variant_families fam ON fam.family_id=(${edgeRecord('r.data')}->'variant'->>'familyId')
  WHERE h.learner_id=$1 AND h.build_id=active.build AND h.kind='content.knowledgeEdge'
    AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap')
    AND e.extractor_version=2 AND e.state='explicit' AND e.relation='variant_of'
    AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
)`;

const ledgerVariantFamilyEdgesCte = `vf AS MATERIALIZED (
  SELECT e.edge_id, e.from_id, e.to_id
  FROM valid_edges e
  JOIN facts f ON f.learner_id=$1 AND f.id=e.edge_id AND f.current_rev=e.edge_rev
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  JOIN variant_families fam ON fam.family_id=(${edgeRecord('r.data')}->'variant'->>'familyId')
  WHERE e.relation='variant_of' AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
)`;

const planningCte = `addresses AS MATERIALIZED (
  SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build
    AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap')
    AND (h.kind=ANY($3::text[])
         OR (h.kind='activity.workspaceEntry'
             AND h.subkind IN ('concept','method','archetype','question','discipline')))
  UNION
  SELECT unnest(ARRAY[e.from_id,e.to_id]) FROM object_edge e JOIN active ON TRUE
  WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
    AND e.extractor_version=2
    AND (e.state='explicit' OR (e.state='structural' AND e.relation IN ('basis','references','source')))
)`;

const memorizeCte = `addresses AS MATERIALIZED (
  SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build
    AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap')
    AND (h.kind=ANY($3::text[])
         OR (h.kind IN ('content.asset','activity.workspaceEntry') AND h.subkind IN ('concept','question'))
         OR (h.kind='content.knowledgeEdge' AND h.subkind=ANY($4::text[])))
)`;

const livingMineCte = (excludeHeld: boolean) => `notes AS MATERIALIZED (
  SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build AND h.kind='activity.organizerNote'
    AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap')
),
note_targets AS MATERIALIZED (
  SELECT r.data->'source'->>'id' AS object_id FROM notes n
  JOIN facts f ON f.learner_id=$1 AND f.id=n.object_id AND f.retracted_rev IS NULL
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE r.kind='value' AND (${LIVE_PURPOSE}) && ARRAY[$2,'all']::text[]
    AND ${NOT_TOMBSTONED} ${holdClause('f.id', excludeHeld)}
    AND r.data->'source'->>'id' ~ ${ULID_SQL}
),
addresses AS MATERIALIZED (
  SELECT object_id FROM notes
  UNION SELECT object_id FROM note_targets
  UNION SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build
    AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap')
    AND (h.kind IN ('activity.workbookAttempt','content.textbookPage')
         OR (h.kind IN ('content.asset','activity.workspaceEntry')
             AND h.subkind IN ('concept','method','archetype','question')))
)`;

const recordsCte = `seeds AS (SELECT unnest($3::text[]) AS id),
  ${seedDataRefs('$3')},
  hop1_edges AS MATERIALIZED (
    SELECT e.edge_id,e.state,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND (e.state='explicit' OR (e.state='structural' AND e.relation IN ${RECORD_HOP1_STRUCT_RELS}))
      AND e.from_id=ANY($3::text[])
    UNION ALL
    SELECT e.edge_id,e.state,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND (e.state='explicit' OR (e.state='structural' AND e.relation IN ${RECORD_HOP1_STRUCT_RELS}))
      AND e.to_id=ANY($3::text[]) AND NOT (e.from_id=ANY($3::text[]))
  ),
  hop1_nodes AS MATERIALIZED (
    SELECT id FROM seeds
    UNION SELECT target FROM seed_refs
    UNION SELECT from_id FROM hop1_edges
    UNION SELECT to_id FROM hop1_edges
    UNION SELECT edge_id FROM hop1_edges WHERE state='explicit'
  ),
  hop2_up AS MATERIALIZED (
    SELECT e.edge_id,e.state,e.to_id FROM object_edge e JOIN active ON TRUE
      JOIN hop1_nodes n ON n.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND (e.state='explicit' OR (e.state='structural' AND e.relation IN ${RECORD_HOP2_STRUCT_RELS}))
  ),
  linked_papers AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE JOIN hop1_nodes n ON n.id=e.to_id
    JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev)
                         =(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation IN ('targets_concept','frozen_question','source')
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND h.kind='activity.workbookPaper'
  ),
  attempts AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE JOIN hop1_nodes n ON n.id=e.to_id
    JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev)
                         =(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation IN ('targets_concept','frozen_question','submission','source')
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND h.kind IN ${ATTEMPT_TYPES_SQL}
    UNION
    SELECT e.from_id FROM object_edge e JOIN active ON TRUE JOIN linked_papers p ON p.id=e.to_id
    JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev)
                         =(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation='submission'
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND h.kind IN ${ATTEMPT_TYPES_SQL}
    UNION
    SELECT v.source_id FROM evidence_event v JOIN active ON TRUE JOIN hop1_nodes n ON n.id=v.concept_id
    JOIN object_head vh ON (vh.learner_id,vh.build_id,vh.object_id,vh.current_rev,vh.access_epoch)
                          =(v.learner_id,v.build_id,v.source_id,v.source_rev,v.source_epoch)
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2
      AND vh.extractor_version=2 AND vh.lifecycle IN ('indexed','gap') AND vh.kind IN ${RECORD_EVENT_TYPES_SQL}
    UNION
    SELECT v.source_id FROM evidence_event v JOIN active ON TRUE JOIN hop1_nodes n ON n.id=v.activity_id
    JOIN object_head vh ON (vh.learner_id,vh.build_id,vh.object_id,vh.current_rev,vh.access_epoch)
                          =(v.learner_id,v.build_id,v.source_id,v.source_rev,v.source_epoch)
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2
      AND vh.extractor_version=2 AND vh.lifecycle IN ('indexed','gap') AND vh.kind IN ${RECORD_EVENT_TYPES_SQL}
  ),
  papers AS MATERIALIZED (
    SELECT id FROM linked_papers
    UNION SELECT e.to_id FROM object_edge e JOIN active ON TRUE JOIN attempts a ON a.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation='submission'
  ),
  paper_deps AS MATERIALIZED (
    SELECT e.to_id AS id FROM object_edge e JOIN active ON TRUE
      JOIN (SELECT id FROM papers UNION SELECT id FROM attempts) src ON src.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation IN ('source','frozen_question','targets_concept')
  ),
  appeals AS MATERIALIZED (
    SELECT v.source_id AS id FROM evidence_event v JOIN active ON TRUE
      JOIN object_head vh ON (vh.learner_id,vh.build_id,vh.object_id,vh.current_rev,vh.access_epoch)
                            =(v.learner_id,v.build_id,v.source_id,v.source_rev,v.source_epoch)
      JOIN (SELECT id FROM attempts UNION SELECT id FROM seeds) a ON a.id=v.basis_ref
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2 AND v.event_kind='grade'
      AND vh.extractor_version=2 AND vh.lifecycle IN ('indexed','gap')
      AND vh.kind='learner.workbookAppealGrade'
  ),
  aux AS MATERIALIZED (
    SELECT h.object_id AS id FROM object_head h JOIN active ON TRUE
    WHERE h.learner_id=$1 AND h.build_id=active.build
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap')
      AND h.kind IN ('companion.memoryAssertion','activity.studyTurn','activity.workbookCorrection')
  ),
  addresses AS MATERIALIZED (
    SELECT id AS object_id FROM hop1_nodes
    UNION SELECT to_id FROM hop2_up
    UNION SELECT edge_id FROM hop2_up WHERE state='explicit'
    UNION SELECT id FROM attempts
    UNION SELECT id FROM papers
    UNION SELECT id FROM paper_deps
    UNION SELECT id FROM appeals
    UNION SELECT id FROM aux
  )`;

const nearMissCte = (excludeHeld: boolean) => `attempts AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE
    JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev)
                         =(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation='submission' AND e.to_id=$3
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND h.kind='activity.workbookAttempt'
  ),
  appeals AS MATERIALIZED (
    SELECT v.source_id AS id FROM evidence_event v JOIN active ON TRUE
    JOIN object_head vh ON (vh.learner_id,vh.build_id,vh.object_id,vh.current_rev,vh.access_epoch)
                          =(v.learner_id,v.build_id,v.source_id,v.source_rev,v.source_epoch)
    JOIN attempts a ON a.id=v.basis_ref
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2 AND v.event_kind='grade'
      AND vh.extractor_version=2 AND vh.lifecycle IN ('indexed','gap')
      AND vh.kind='learner.workbookAppealGrade'
  ),
  v1 AS MATERIALIZED (
    SELECT e.edge_id,e.edge_rev,e.from_id,e.to_id,e.relation FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ('variant_of','instance_of','canonical_archetype')
      AND e.from_id=ANY($4::text[])
    UNION ALL
    SELECT e.edge_id,e.edge_rev,e.from_id,e.to_id,e.relation FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ('variant_of','instance_of','canonical_archetype')
      AND e.to_id=ANY($4::text[]) AND NOT (e.from_id=ANY($4::text[]))
  ),
  ${variantFamiliesCte('v1', excludeHeld)},
  ${coveredVariantFamilyEdgesCte},
  v1_nodes AS MATERIALIZED (
    SELECT unnest($4::text[]) AS id UNION SELECT from_id FROM v1 UNION SELECT to_id FROM v1
    UNION SELECT from_id FROM vf UNION SELECT to_id FROM vf
  ),
  v2 AS MATERIALIZED (
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE JOIN v1_nodes n ON n.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ('variant_of','instance_of','canonical_archetype')
    UNION ALL
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE JOIN v1_nodes n ON n.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ('variant_of','instance_of','canonical_archetype')
      AND NOT EXISTS (SELECT 1 FROM v1_nodes n2 WHERE n2.id=e.from_id)
  ),
  addresses AS MATERIALIZED (
    SELECT $3::text AS object_id
    UNION SELECT id FROM attempts UNION SELECT id FROM appeals
    UNION SELECT id FROM v1_nodes UNION SELECT edge_id FROM v1 UNION SELECT edge_id FROM vf
    UNION SELECT edge_id FROM v2 UNION SELECT from_id FROM v2 UNION SELECT to_id FROM v2
  )`;

const backtraceCte = (excludeHeld: boolean) => `seed_ids AS MATERIALIZED (
    SELECT unnest($4::text[]) AS id UNION SELECT unnest($5::text[]) AS id
  ),
  e1 AS MATERIALIZED (
    SELECT e.edge_id,e.edge_rev,e.from_id,e.to_id,e.relation FROM object_edge e JOIN active ON TRUE
      JOIN seed_ids s ON s.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ${BACKTRACE_REL}
    UNION ALL
    SELECT e.edge_id,e.edge_rev,e.from_id,e.to_id,e.relation FROM object_edge e JOIN active ON TRUE
      JOIN seed_ids s ON s.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ${BACKTRACE_REL}
      AND NOT EXISTS (SELECT 1 FROM seed_ids s2 WHERE s2.id=e.from_id)
  ),
  ${variantFamiliesCte('e1', excludeHeld)},
  ${coveredVariantFamilyEdgesCte},
  n1 AS MATERIALIZED (
    SELECT id FROM seed_ids UNION SELECT from_id FROM e1 UNION SELECT to_id FROM e1
    UNION SELECT from_id FROM vf UNION SELECT to_id FROM vf
  ),
  e2 AS MATERIALIZED (
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE JOIN n1 ON n1.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ${BACKTRACE_REL}
    UNION ALL
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE JOIN n1 ON n1.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ${BACKTRACE_REL}
      AND NOT EXISTS (SELECT 1 FROM n1 n2 WHERE n2.id=e.from_id)
  ),
  all_nodes AS MATERIALIZED (SELECT id FROM n1 UNION SELECT from_id FROM e2 UNION SELECT to_id FROM e2),
  concepts AS MATERIALIZED (
    SELECT unnest($4::text[]) AS id
    UNION SELECT h.object_id FROM all_nodes n JOIN active ON TRUE JOIN object_head h
      ON h.learner_id=$1 AND h.build_id=active.build AND h.object_id=n.id
    WHERE h.extractor_version=2 AND h.lifecycle IN ('indexed','gap')
      AND h.kind IN ('content.asset','activity.workspaceEntry') AND h.subkind='concept'
  ),
  questions AS MATERIALIZED (
    SELECT unnest($5::text[]) AS id
    UNION SELECT h.object_id FROM all_nodes n JOIN active ON TRUE JOIN object_head h
      ON h.learner_id=$1 AND h.build_id=active.build AND h.object_id=n.id
    WHERE h.extractor_version=2 AND h.lifecycle IN ('indexed','gap')
      AND h.kind IN ('content.asset','activity.workspaceEntry') AND h.subkind='question'
  ),
  matched_papers AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE JOIN concepts c ON c.id=e.to_id
    JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev)
                         =(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='targets_concept'
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND h.kind='activity.workbookPaper'
    UNION SELECT e.from_id FROM object_edge e JOIN active ON TRUE JOIN questions q ON q.id=e.to_id
    JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev)
                         =(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='frozen_question'
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND h.kind='activity.workbookPaper'
  ),
  attempts AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE JOIN concepts c ON c.id=e.to_id
    JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev)
                         =(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='targets_concept'
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND h.kind='activity.workbookAttempt'
    UNION SELECT e.from_id FROM object_edge e JOIN active ON TRUE JOIN questions q ON q.id=e.to_id
    JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev)
                         =(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='frozen_question'
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND h.kind='activity.workbookAttempt'
    UNION SELECT e.from_id FROM object_edge e JOIN active ON TRUE
    JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev)
                         =(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='submission'
      AND h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND h.kind='activity.workbookAttempt'
      AND (e.to_id=$3 OR e.to_id IN (SELECT id FROM matched_papers))
    UNION SELECT v.source_id FROM evidence_event v JOIN active ON TRUE JOIN concepts c ON c.id=v.concept_id
    JOIN object_head vh ON (vh.learner_id,vh.build_id,vh.object_id,vh.current_rev,vh.access_epoch)
                          =(v.learner_id,v.build_id,v.source_id,v.source_rev,v.source_epoch)
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2
      AND vh.extractor_version=2 AND vh.lifecycle IN ('indexed','gap') AND vh.kind='activity.workbookAttempt'
  ),
  papers AS MATERIALIZED (
    SELECT $3::text AS id
    UNION SELECT id FROM matched_papers
    UNION SELECT e.to_id FROM object_edge e JOIN active ON TRUE JOIN attempts a ON a.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='submission'
  ),
  deps AS MATERIALIZED (
    SELECT e.to_id AS id FROM object_edge e JOIN active ON TRUE
      JOIN (SELECT id FROM papers UNION SELECT id FROM attempts) src ON src.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2
      AND e.relation IN ('source','frozen_question','targets_concept')
  ),
  appeals AS MATERIALIZED (
    SELECT v.source_id AS id FROM evidence_event v JOIN active ON TRUE
    JOIN object_head vh ON (vh.learner_id,vh.build_id,vh.object_id,vh.current_rev,vh.access_epoch)
                          =(v.learner_id,v.build_id,v.source_id,v.source_rev,v.source_epoch)
    JOIN attempts a ON a.id=v.basis_ref
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2 AND v.event_kind='grade'
      AND vh.extractor_version=2 AND vh.lifecycle IN ('indexed','gap')
      AND vh.kind='learner.workbookAppealGrade'
  ),
  addresses AS MATERIALIZED (
    SELECT id AS object_id FROM all_nodes UNION SELECT edge_id FROM e1 UNION SELECT edge_id FROM vf
    UNION SELECT edge_id FROM e2
    UNION SELECT id FROM attempts UNION SELECT id FROM papers UNION SELECT id FROM deps UNION SELECT id FROM appeals
  )`;

// Ledger CTEs mirroring extract.ts + catalog.ts for strict covered/ledger equivalence.
const validEdgesCte = `valid_edges AS MATERIALIZED (
  SELECT e.edge_id, e.edge_rev, e.from_id, e.to_id, e.relation
  FROM edges e
  WHERE ${existsNonTombstoned('e.from_id')} AND ${existsNonTombstoned('e.to_id')}
)`;

const assetStructEdgesCte = `asset_struct_edges AS MATERIALIZED (
  SELECT from_id, from_type, relation, to_id FROM (
    SELECT f.id AS from_id, f.type AS from_type, 'basis'::text AS relation,
      ${anchorTarget('b.elem')} AS to_id, ${anchorRef('b.elem')} AS ref
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(r.data->'basis')='array' THEN r.data->'basis' ELSE '[]'::jsonb END
    ) b(elem)
    WHERE f.learner_id=$1 AND f.type IN ${STRUCT_ASSET_TYPES_SQL}
      AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
    UNION ALL
    SELECT f.id AS from_id, f.type AS from_type,
      CASE WHEN blk.elem->'body'->>'kind'='reference' THEN 'references' ELSE 'source' END AS relation,
      CASE WHEN blk.elem->'body'->>'kind'='reference'
        THEN ${anchorTarget("blk.elem->'body'->'target'")}
        ELSE ${anchorTarget("blk.elem->'body'->'source'")} END AS to_id,
      CASE WHEN blk.elem->'body'->>'kind'='reference'
        THEN ${anchorRef("blk.elem->'body'->'target'")}
        ELSE ${anchorRef("blk.elem->'body'->'source'")} END AS ref
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    CROSS JOIN LATERAL (
      SELECT DISTINCT ON (raw.elem->>'id') raw.elem
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.data->'blocks')='array' THEN r.data->'blocks' ELSE '[]'::jsonb END
      ) WITH ORDINALITY raw(elem, ord)
      WHERE jsonb_typeof(raw.elem)='object'
        AND jsonb_typeof(raw.elem->'id')='string'
        AND char_length(raw.elem->>'id') BETWEEN 1 AND 256
      ORDER BY raw.elem->>'id', raw.ord
    ) blk
    WHERE f.learner_id=$1 AND f.type IN ${STRUCT_ASSET_TYPES_SQL}
      AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
      AND jsonb_typeof(blk.elem->'body')='object'
      AND blk.elem->'body'->>'kind' IN ('reference','image')
  ) parsed WHERE ${anchorValid('parsed.ref', 'parsed.to_id')}
)`;

const wbDocsCte = `wb_docs AS MATERIALIZED (
  SELECT f.id, f.type, r.data,
    CASE WHEN f.type='activity.workbookPaper' THEN r.data
      WHEN jsonb_typeof(r.data->'paper')='object' THEN r.data->'paper'
      ELSE '{}'::jsonb END AS paper
  FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.learner_id=$1 AND f.type IN ${WB_DOC_TYPES_SQL}
    AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
),
wb_questions AS MATERIALIZED (
  SELECT d.id, d.type, d.data, d.paper, q.elem AS q, q.elem->>'id' AS item_id
  FROM wb_docs d
  CROSS JOIN LATERAL (
    SELECT DISTINCT ON (raw.elem->>'id') raw.elem
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(d.paper->'questions')='array' THEN d.paper->'questions' ELSE '[]'::jsonb END
    ) WITH ORDINALITY raw(elem, ord)
    WHERE jsonb_typeof(raw.elem)='object'
      AND jsonb_typeof(raw.elem->'id')='string'
      AND char_length(raw.elem->>'id') BETWEEN 1 AND 256
    ORDER BY raw.elem->>'id', raw.ord
  ) q
)`;

const wbStructEdgesCte = `${wbDocsCte},
wb_struct_edges AS MATERIALIZED (
  SELECT from_id, from_type, relation, to_id FROM (
    SELECT d.id AS from_id, d.type AS from_type, 'source'::text AS relation,
      ${anchorTarget("d.paper->'materialId'")} AS to_id, ${anchorRef("d.paper->'materialId'")} AS ref
    FROM wb_docs d WHERE d.paper ? 'materialId' AND d.paper->'materialId'<>'null'::jsonb
    UNION ALL
    SELECT d.id AS from_id, d.type AS from_type, 'submission'::text AS relation,
      d.data->>'paperId' AS to_id,
      jsonb_strip_nulls(jsonb_build_object(
        'id', d.data->'paperId',
        'rev', coalesce(nullif(d.data->'paperRev','null'::jsonb),
          d.paper->'assessmentRelease'->'releaseRef'->'rev')
      )) AS ref
    FROM wb_docs d
    WHERE d.type IN ${ATTEMPT_TYPES_SQL} AND jsonb_typeof(d.data->'paperId')='string'
    UNION ALL
    SELECT q.id AS from_id, q.type AS from_type, 'source'::text AS relation,
      ${anchorTarget('b.elem')} AS to_id, ${anchorRef('b.elem')} AS ref
    FROM wb_questions q
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(q.q->'intakeBasis')='array' THEN q.q->'intakeBasis' ELSE '[]'::jsonb END
    ) b(elem)
    UNION ALL
    SELECT q.id AS from_id, q.type AS from_type, 'frozen_question'::text AS relation,
      ${anchorTarget("q.q->'sourceQuestionRef'")} AS to_id,
      CASE WHEN jsonb_typeof(q.q->'sourceQuestionRef')='object' AND q.q ? 'sourceAccessEpoch'
        AND q.q->'sourceAccessEpoch'<>'null'::jsonb
        THEN (${anchorRef("q.q->'sourceQuestionRef'")}) || jsonb_build_object('accessEpoch', q.q->'sourceAccessEpoch')
        ELSE ${anchorRef("q.q->'sourceQuestionRef'")} END AS ref
    FROM wb_questions q
    WHERE q.q ? 'sourceQuestionRef' AND q.q->'sourceQuestionRef'<>'null'::jsonb
    UNION ALL
    SELECT q.id AS from_id, q.type AS from_type, 'targets_concept'::text AS relation,
      ${anchorTarget('c.elem')} AS to_id, ${anchorRef('c.elem')} AS ref
    FROM wb_questions q
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(q.q->'conceptIds')='array' THEN q.q->'conceptIds' ELSE '[]'::jsonb END
    ) c(elem)
    UNION ALL
    SELECT q.id AS from_id, q.type AS from_type, 'targets_concept'::text AS relation,
      ${anchorTarget("kc.elem->'kcId'")} AS to_id, ${anchorRef("kc.elem->'kcId'")} AS ref
    FROM wb_questions q
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(q.paper->'assessmentRelease'->'items')='array'
        THEN q.paper->'assessmentRelease'->'items' ELSE '[]'::jsonb END
    ) ri(elem)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(ri.elem->'criteria')='array' THEN ri.elem->'criteria' ELSE '[]'::jsonb END
    ) cr(elem)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(cr.elem->'kcLinks')='array' THEN cr.elem->'kcLinks' ELSE '[]'::jsonb END
    ) kc(elem)
    WHERE jsonb_typeof(ri.elem)='object' AND ri.elem->>'itemId'=q.item_id
      AND jsonb_typeof(cr.elem)='object' AND jsonb_typeof(kc.elem)='object'
  ) parsed WHERE ${anchorValid('parsed.ref', 'parsed.to_id')}
)`;

const ledgerAppealEventsCte = `appeal_events AS MATERIALIZED (
  SELECT source_id, activity_id, basis_ref FROM (
    SELECT f.id AS source_id, r.data->>'paperId' AS activity_id,
      coalesce(
        CASE WHEN jsonb_typeof(r.data->'attemptId')='string' AND r.data->>'attemptId' ~ ${ULID_SQL}
          THEN r.data->>'attemptId' END,
        CASE WHEN jsonb_typeof(r.data->'attempt')='object' AND jsonb_typeof(r.data->'attempt'->'id')='string'
          AND r.data->'attempt'->>'id' ~ ${ULID_SQL} THEN r.data->'attempt'->>'id' END,
        f.id
      ) AS basis_ref
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type='learner.workbookAppealGrade'
      AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
      AND jsonb_typeof(r.data->'paperId')='string' AND r.data->>'paperId' ~ ${ULID_SQL}
      AND jsonb_typeof(r.data->'itemId')='string' AND char_length(r.data->>'itemId') BETWEEN 1 AND 256
  ) raw_ap
  WHERE NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact'
    AND (t.id=raw_ap.activity_id OR t.id=raw_ap.basis_ref))
)`;

const ledgerEventsCte = `wb_attempt_events AS (
  SELECT q.id AS source_id, q.type AS source_type, q.data->>'paperId' AS activity_id,
    c.cid AS concept_id,
    CASE WHEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(q.data->'feedback')='array' THEN q.data->'feedback' ELSE '[]'::jsonb END
      ) fb(elem)
      WHERE jsonb_typeof(fb.elem)='object' AND fb.elem->>'questionId'=q.item_id
        AND fb.elem->>'result' IN ('correct','partial','incorrect')
    ) THEN ARRAY['attempt','grade']::text[] ELSE ARRAY['attempt']::text[] END AS kinds,
    q.id AS basis_ref
  FROM wb_questions q
  LEFT JOIN LATERAL (
    SELECT DISTINCT cid FROM (
      SELECT elem#>>'{}' AS cid FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(q.q->'conceptIds')='array' THEN q.q->'conceptIds' ELSE '[]'::jsonb END
      ) elem WHERE jsonb_typeof(elem)='string'
      UNION ALL
      SELECT kc.elem->>'kcId' AS cid
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(q.paper->'assessmentRelease'->'items')='array'
          THEN q.paper->'assessmentRelease'->'items' ELSE '[]'::jsonb END
      ) ri(elem)
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(ri.elem->'criteria')='array' THEN ri.elem->'criteria' ELSE '[]'::jsonb END
      ) cr(elem)
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(cr.elem->'kcLinks')='array' THEN cr.elem->'kcLinks' ELSE '[]'::jsonb END
      ) kc(elem)
      WHERE jsonb_typeof(ri.elem)='object' AND ri.elem->>'itemId'=q.item_id
        AND jsonb_typeof(cr.elem)='object' AND jsonb_typeof(kc.elem)='object'
        AND jsonb_typeof(kc.elem->'kcId')='string'
    ) raw_c WHERE cid ~ ${ULID_SQL}
  ) c ON TRUE
  WHERE q.type IN ${ATTEMPT_TYPES_SQL}
    AND jsonb_typeof(q.data->'paperId')='string' AND q.data->>'paperId' ~ ${ULID_SQL}
),
ledger_events AS MATERIALIZED (
  SELECT source_id, source_type, activity_id, concept_id, event_kind, basis_ref FROM (
    SELECT e.source_id, e.source_type, e.activity_id, e.concept_id, k.kind AS event_kind, e.basis_ref
    FROM wb_attempt_events e CROSS JOIN LATERAL unnest(e.kinds) k(kind)
    UNION ALL
    SELECT f.id, f.type,
      CASE WHEN r.data ? 'targetSubmissionId' AND r.data->'targetSubmissionId'<>'null'::jsonb
        THEN r.data->>'targetSubmissionId' ELSE f.id END,
      CASE WHEN jsonb_typeof(r.data->'conceptId')='string' AND r.data->>'conceptId' ~ ${ULID_SQL}
        THEN r.data->>'conceptId' ELSE NULL END,
      'rebuttal'::text, f.id
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type='learner.cognitiveRebuttal'
      AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
      AND (CASE WHEN r.data ? 'targetSubmissionId' AND r.data->'targetSubmissionId'<>'null'::jsonb
        THEN jsonb_typeof(r.data->'targetSubmissionId')='string' AND r.data->>'targetSubmissionId' ~ ${ULID_SQL}
        ELSE true END)
    UNION ALL
    SELECT f.id, f.type, m.mount->>'activityId', NULL::text, 'help'::text, f.id
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    CROSS JOIN LATERAL (
      SELECT coalesce(
        nullif(r.data->'mount','null'::jsonb),
        nullif(r.data->'target','null'::jsonb),
        CASE WHEN jsonb_typeof(r.data->'answer')='object' THEN r.data->'answer'->'target' END
      ) AS mount
    ) m
    WHERE f.learner_id=$1 AND f.type='activity.helpExposure'
      AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
      AND jsonb_typeof(m.mount)='object'
      AND jsonb_typeof(m.mount->'activityId')='string' AND m.mount->>'activityId' ~ ${ULID_SQL}
      AND (
        (jsonb_typeof(m.mount->'item')='object' AND jsonb_typeof(m.mount->'item'->'itemId')='string'
          AND char_length(m.mount->'item'->>'itemId') BETWEEN 1 AND 256)
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(r.data->'alsoAppliesTo')='array' THEN r.data->'alsoAppliesTo' ELSE '[]'::jsonb END
          ) extra(elem)
          WHERE jsonb_typeof(extra.elem)='object' AND jsonb_typeof(extra.elem->'itemId')='string'
            AND char_length(extra.elem->>'itemId') BETWEEN 1 AND 256
        )
      )
    UNION ALL
    SELECT f.id, f.type, r.data->>'paperId', NULL::text,
      CASE WHEN f.type='activity.workbookCorrection' THEN 'correction' ELSE 'grade' END,
      coalesce(
        CASE WHEN jsonb_typeof(r.data->'attemptId')='string' AND r.data->>'attemptId' ~ ${ULID_SQL}
          THEN r.data->>'attemptId' END,
        CASE WHEN jsonb_typeof(r.data->'attempt')='object' AND jsonb_typeof(r.data->'attempt'->'id')='string'
          AND r.data->'attempt'->>'id' ~ ${ULID_SQL} THEN r.data->'attempt'->>'id' END,
        f.id
      )
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type IN ('activity.workbookCorrection','learner.workbookAppealGrade')
      AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
      AND jsonb_typeof(r.data->'paperId')='string' AND r.data->>'paperId' ~ ${ULID_SQL}
      AND jsonb_typeof(r.data->'itemId')='string' AND char_length(r.data->>'itemId') BETWEEN 1 AND 256
  ) raw_ev
  WHERE NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact'
    AND (t.id=raw_ev.activity_id OR (raw_ev.concept_id IS NOT NULL AND t.id=raw_ev.concept_id)
      OR t.id=raw_ev.basis_ref))
)`;

const finalLedgerSelect = (excludeHeld: boolean) => `
  SELECT f.id FROM addresses a JOIN facts f ON f.learner_id=$1 AND f.id=a.id
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.purpose && ARRAY[$2,'all']::text[]
    AND f.type=ANY($3::text[]) ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
  ORDER BY f.changed_tick DESC,f.id`;

export function extendedAllowedTypes(scope: ExtendedFlowScope, flowFactTypes: readonly string[]): readonly string[] {
  if (scope === 'memorize') return MEMORIZE_ALLOWED_TYPES;
  if (scope === 'livingMine') return LIVING_MINE_TYPES;
  if (typeof scope === 'object' && 'nearMiss' in scope) return NEAR_MISS_TYPES;
  if (typeof scope === 'object' && 'backtrace' in scope) return BACKTRACE_TYPES;
  return flowFactTypes;
}

export async function queryExtendedCovered(
  tx: ReadTransaction,
  scope: ExtendedFlowScope,
  purpose: string,
  allowedTypes: readonly string[],
  excludeHeld: boolean,
): Promise<readonly { id: FactId }[]> {
  let cte: string;
  const params: SqlValue[] = [tx.learner, purpose];
  if (scope === 'planning') {
    cte = planningCte;
    params.push([...PLANNING_CORE_TYPES]);
  } else if (scope === 'memorize') {
    cte = memorizeCte;
    params.push([...MEMORIZE_CORE_TYPES], [...MEMORIZE_EDGE_SUBKINDS]);
  } else if (scope === 'livingMine') {
    cte = livingMineCte(excludeHeld);
  } else if ('records' in scope) {
    cte = recordsCte;
    params.push([...new Set(scope.records)]);
  } else if ('nearMiss' in scope) {
    cte = nearMissCte(excludeHeld);
    params.push(scope.nearMiss.paperId, scope.nearMiss.sourceQuestionId ? [scope.nearMiss.sourceQuestionId] : []);
  } else {
    cte = backtraceCte(excludeHeld);
    params.push(
      scope.backtrace.paperId,
      [...new Set(scope.backtrace.conceptIds)],
      [...new Set(scope.backtrace.questionIds)],
    );
  }
  const typesRef = `$${params.push([...allowedTypes])}::text[]`;
  return queryRows<{ id: FactId }>(tx, `
    WITH active AS (SELECT shadow_build AS build FROM learners WHERE id=$1),
      ${cte}
    SELECT h.object_id AS id FROM addresses a
    JOIN active ON TRUE
    JOIN object_head h ON h.learner_id=$1 AND h.build_id=active.build AND h.object_id=a.object_id
    JOIN facts f ON (f.learner_id,f.id,f.current_rev,f.access_epoch,f.changed_tick,f.type)
                   =(h.learner_id,h.object_id,h.current_rev,h.access_epoch,h.changed_tick,h.fact_type)
    WHERE h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND f.retracted_rev IS NULL
      AND f.purpose && ARRAY[$2,'all']::text[] AND ${NOT_TOMBSTONED}
      ${holdClause('h.object_id', excludeHeld)} AND h.kind=f.type AND h.kind=ANY(${typesRef})
    ORDER BY h.changed_tick DESC,h.object_id`, params);
}

export async function queryExtendedLedger(
  tx: ReadTransaction,
  scope: ExtendedFlowScope,
  purpose: string,
  allowedTypes: readonly string[],
  excludeHeld: boolean,
  ledgerEdges: string,
): Promise<readonly { id: FactId }[]> {
  if (scope === 'planning') {
    return queryRows<{ id: FactId }>(tx, `WITH ${ledgerEdges}, ${validEdgesCte},
      ${assetStructEdgesCte}, ${wbStructEdgesCte},
      addresses AS (
        SELECT f.id FROM facts f JOIN fact_revs r
          ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
          AND (f.type=ANY($4::text[])
               OR (f.type='activity.workspaceEntry'
                   AND r.data->>'kind' IN ('concept','method','archetype','question','discipline')))
        UNION SELECT e.from_id FROM valid_edges e UNION SELECT e.to_id FROM valid_edges e
        UNION SELECT s.from_id FROM asset_struct_edges s UNION SELECT s.to_id FROM asset_struct_edges s
        UNION SELECT w.from_id FROM wb_struct_edges w WHERE w.relation='source'
        UNION SELECT w.to_id FROM wb_struct_edges w WHERE w.relation='source'
      )
      ${finalLedgerSelect(excludeHeld)}`, [tx.learner, purpose, [...allowedTypes], [...PLANNING_CORE_TYPES]]);
  }
  if (scope === 'memorize') {
    return queryRows<{ id: FactId }>(tx, `SELECT f.id FROM facts f
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
        AND f.purpose && ARRAY[$2,'all']::text[] ${holdClause('f.id', excludeHeld)}
        AND (f.type=ANY($3::text[])
             OR (f.type IN ('content.asset','activity.workspaceEntry') AND r.data->>'kind' IN ('concept','question'))
             OR (f.type='content.knowledgeEdge' AND r.data->>'kind'=ANY($4::text[])))
      ORDER BY f.changed_tick DESC,f.id`,
    [tx.learner, purpose, [...MEMORIZE_CORE_TYPES], [...MEMORIZE_EDGE_SUBKINDS]]);
  }
  if (scope === 'livingMine') {
    return queryRows<{ id: FactId }>(tx, `WITH notes AS MATERIALIZED (
        SELECT f.id, r.data->'source'->>'id' AS target FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type='activity.organizerNote' AND f.retracted_rev IS NULL
          AND r.kind='value' AND (${LIVE_PURPOSE}) && ARRAY[$2,'all']::text[]
          ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
      ),
      addresses AS (
        SELECT id FROM notes
        UNION SELECT target FROM notes WHERE target ~ ${ULID_SQL}
        UNION SELECT f.id FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
          AND (f.type IN ('activity.workbookAttempt','content.textbookPage')
               OR (f.type IN ('content.asset','activity.workspaceEntry')
                   AND r.data->>'kind' IN ('concept','method','archetype','question')))
      )
      ${finalLedgerSelect(excludeHeld)}`, [tx.learner, purpose, [...allowedTypes]]);
  }
  if ('nearMiss' in scope) {
    const qIds = scope.nearMiss.sourceQuestionId ? [scope.nearMiss.sourceQuestionId] : [];
    return queryRows<{ id: FactId }>(tx, `WITH ${ledgerEdges}, ${validEdgesCte},
      ${wbStructEdgesCte}, ${ledgerAppealEventsCte},
      attempts AS MATERIALIZED (
        SELECT w.from_id AS id FROM wb_struct_edges w
        WHERE w.from_type='activity.workbookAttempt' AND w.relation='submission' AND w.to_id=$4
      ),
      appeals AS MATERIALIZED (
        SELECT a.source_id AS id FROM appeal_events a JOIN attempts t ON t.id=a.basis_ref
      ),
      v1 AS MATERIALIZED (
        SELECT edge_id,edge_rev,from_id,to_id,relation FROM valid_edges
        WHERE relation IN ('variant_of','instance_of','canonical_archetype')
          AND (from_id=ANY($5::text[]) OR to_id=ANY($5::text[]))
      ),
      ${variantFamiliesCte('v1', excludeHeld)},
      ${ledgerVariantFamilyEdgesCte},
      v1_nodes AS MATERIALIZED (
        SELECT unnest($5::text[]) AS id UNION SELECT from_id FROM v1 UNION SELECT to_id FROM v1
        UNION SELECT from_id FROM vf UNION SELECT to_id FROM vf
      ),
      v2 AS MATERIALIZED (
        SELECT e.edge_id,e.from_id,e.to_id FROM valid_edges e JOIN v1_nodes n ON n.id=e.from_id OR n.id=e.to_id
        WHERE e.relation IN ('variant_of','instance_of','canonical_archetype')
      ),
      addresses AS (
        SELECT $4::text AS id UNION SELECT id FROM attempts UNION SELECT id FROM appeals
        UNION SELECT id FROM v1_nodes UNION SELECT edge_id FROM v1 UNION SELECT edge_id FROM vf
        UNION SELECT edge_id FROM v2 UNION SELECT from_id FROM v2 UNION SELECT to_id FROM v2
      )
      ${finalLedgerSelect(excludeHeld)}`, [tx.learner, purpose, [...allowedTypes], scope.nearMiss.paperId, qIds]);
  }
  if ('records' in scope) {
    return queryRows<{ id: FactId }>(tx, `WITH ${ledgerEdges}, ${validEdgesCte},
      ${assetStructEdgesCte}, ${wbStructEdgesCte}, ${ledgerEventsCte},
      struct_edges AS MATERIALIZED (
        SELECT from_id, from_type, relation, to_id FROM asset_struct_edges
        UNION ALL SELECT from_id, from_type, relation, to_id FROM wb_struct_edges
      ),
      seeds AS (SELECT unnest($4::text[]) AS id),
      ${seedDataRefs('$4')},
      hop1_e AS MATERIALIZED (
        SELECT edge_id,from_id,to_id FROM valid_edges WHERE from_id=ANY($4::text[]) OR to_id=ANY($4::text[])
      ),
      hop1_s AS MATERIALIZED (
        SELECT from_id,to_id FROM struct_edges
        WHERE relation IN ${RECORD_HOP1_STRUCT_RELS} AND (from_id=ANY($4::text[]) OR to_id=ANY($4::text[]))
      ),
      hop1_nodes AS MATERIALIZED (
        SELECT id FROM seeds UNION SELECT target FROM seed_refs
        UNION SELECT edge_id FROM hop1_e UNION SELECT from_id FROM hop1_e UNION SELECT to_id FROM hop1_e
        UNION SELECT from_id FROM hop1_s UNION SELECT to_id FROM hop1_s
      ),
      linked_papers AS MATERIALIZED (
        SELECT s.from_id AS id FROM wb_struct_edges s JOIN hop1_nodes n ON n.id=s.to_id
        WHERE s.from_type='activity.workbookPaper' AND s.relation IN ('targets_concept','frozen_question','source')
      ),
      attempts AS MATERIALIZED (
        SELECT s.from_id AS id FROM wb_struct_edges s JOIN hop1_nodes n ON n.id=s.to_id
        WHERE s.from_type IN ${ATTEMPT_TYPES_SQL}
          AND s.relation IN ('targets_concept','frozen_question','submission','source')
        UNION
        SELECT s.from_id FROM wb_struct_edges s JOIN linked_papers p ON p.id=s.to_id
        WHERE s.from_type IN ${ATTEMPT_TYPES_SQL} AND s.relation='submission'
        UNION
        SELECT v.source_id FROM ledger_events v JOIN hop1_nodes n ON n.id=v.concept_id
        UNION
        SELECT v.source_id FROM ledger_events v JOIN hop1_nodes n ON n.id=v.activity_id
      ),
      papers AS MATERIALIZED (
        SELECT id FROM linked_papers
        UNION SELECT s.to_id FROM wb_struct_edges s JOIN attempts a ON a.id=s.from_id
        WHERE s.relation='submission'
      ),
      paper_deps AS MATERIALIZED (
        SELECT s.to_id AS id FROM struct_edges s
          JOIN (SELECT id FROM papers UNION SELECT id FROM attempts) src ON src.id=s.from_id
        WHERE s.relation IN ('source','frozen_question','targets_concept')
      ),
      appeals AS MATERIALIZED (
        SELECT v.source_id AS id FROM ledger_events v
          JOIN (SELECT id FROM attempts UNION SELECT id FROM seeds) a ON a.id=v.basis_ref
        WHERE v.event_kind='grade' AND v.source_type='learner.workbookAppealGrade'
      ),
      addresses AS (
        SELECT id FROM hop1_nodes
        UNION SELECT e.edge_id FROM valid_edges e JOIN hop1_nodes n ON n.id=e.from_id
        UNION SELECT e.to_id FROM valid_edges e JOIN hop1_nodes n ON n.id=e.from_id
        UNION SELECT s.to_id FROM struct_edges s JOIN hop1_nodes n ON n.id=s.from_id
          WHERE s.relation IN ${RECORD_HOP2_STRUCT_RELS}
        UNION SELECT id FROM attempts
        UNION SELECT id FROM papers
        UNION SELECT id FROM paper_deps
        UNION SELECT id FROM appeals
        UNION SELECT f.id FROM facts f WHERE f.learner_id=$1
          AND f.type IN ('companion.memoryAssertion','activity.studyTurn','activity.workbookCorrection')
          AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED}
      )
      ${finalLedgerSelect(excludeHeld)}`, [tx.learner, purpose, [...allowedTypes], [...new Set(scope.records)]]);
  }
  return queryRows<{ id: FactId }>(tx, `WITH ${ledgerEdges}, ${validEdgesCte},
    ${assetStructEdgesCte}, ${wbStructEdgesCte}, ${ledgerEventsCte},
    struct_edges AS MATERIALIZED (
      SELECT from_id, from_type, relation, to_id FROM asset_struct_edges
      UNION ALL SELECT from_id, from_type, relation, to_id FROM wb_struct_edges
    ),
    seed_ids AS MATERIALIZED (SELECT unnest($5::text[]) AS id UNION SELECT unnest($6::text[]) AS id),
    e1 AS MATERIALIZED (
      SELECT e.edge_id,e.edge_rev,e.from_id,e.to_id,e.relation FROM valid_edges e
        JOIN seed_ids s ON s.id=e.from_id OR s.id=e.to_id
      WHERE e.relation IN ${BACKTRACE_REL}
    ),
    ${variantFamiliesCte('e1', excludeHeld)},
    ${ledgerVariantFamilyEdgesCte},
    n1 AS MATERIALIZED (
      SELECT id FROM seed_ids UNION SELECT from_id FROM e1 UNION SELECT to_id FROM e1
      UNION SELECT from_id FROM vf UNION SELECT to_id FROM vf
    ),
    e2 AS MATERIALIZED (
      SELECT e.edge_id,e.from_id,e.to_id FROM valid_edges e JOIN n1 ON n1.id=e.from_id OR n1.id=e.to_id
      WHERE e.relation IN ${BACKTRACE_REL}
    ),
    all_nodes AS MATERIALIZED (SELECT id FROM n1 UNION SELECT from_id FROM e2 UNION SELECT to_id FROM e2),
    concepts AS MATERIALIZED (
      SELECT unnest($5::text[]) AS id
      UNION SELECT f.id FROM all_nodes n JOIN facts f ON f.learner_id=$1 AND f.id=n.id
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.type IN ('content.asset','activity.workspaceEntry') AND f.retracted_rev IS NULL
        AND r.kind='value' AND r.data->>'kind'='concept' AND ${NOT_TOMBSTONED}
    ),
    questions AS MATERIALIZED (
      SELECT unnest($6::text[]) AS id
      UNION SELECT f.id FROM all_nodes n JOIN facts f ON f.learner_id=$1 AND f.id=n.id
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.type IN ('content.asset','activity.workspaceEntry') AND f.retracted_rev IS NULL
        AND r.kind='value' AND r.data->>'kind'='question' AND ${NOT_TOMBSTONED}
    ),
    matched_papers AS MATERIALIZED (
      SELECT s.from_id AS id FROM wb_struct_edges s JOIN concepts c ON c.id=s.to_id
      WHERE s.from_type='activity.workbookPaper' AND s.relation='targets_concept'
      UNION SELECT s.from_id FROM wb_struct_edges s JOIN questions q ON q.id=s.to_id
      WHERE s.from_type='activity.workbookPaper' AND s.relation='frozen_question'
    ),
    attempts AS MATERIALIZED (
      SELECT s.from_id AS id FROM wb_struct_edges s JOIN concepts c ON c.id=s.to_id
      WHERE s.from_type='activity.workbookAttempt' AND s.relation='targets_concept'
      UNION SELECT s.from_id FROM wb_struct_edges s JOIN questions q ON q.id=s.to_id
      WHERE s.from_type='activity.workbookAttempt' AND s.relation='frozen_question'
      UNION SELECT s.from_id FROM wb_struct_edges s
      WHERE s.from_type='activity.workbookAttempt' AND s.relation='submission'
        AND (s.to_id=$4 OR s.to_id IN (SELECT id FROM matched_papers))
      UNION SELECT v.source_id FROM ledger_events v JOIN concepts c ON c.id=v.concept_id
      WHERE v.source_type='activity.workbookAttempt'
    ),
    papers AS MATERIALIZED (
      SELECT $4::text AS id
      UNION SELECT id FROM matched_papers
      UNION SELECT s.to_id FROM wb_struct_edges s JOIN attempts a ON a.id=s.from_id
      WHERE s.relation='submission'
    ),
    deps AS MATERIALIZED (
      SELECT s.to_id AS id FROM struct_edges s
        JOIN (SELECT id FROM papers UNION SELECT id FROM attempts) src ON src.id=s.from_id
      WHERE s.relation IN ('source','frozen_question','targets_concept')
    ),
    appeals AS MATERIALIZED (
      SELECT v.source_id AS id FROM ledger_events v JOIN attempts a ON a.id=v.basis_ref
      WHERE v.event_kind='grade' AND v.source_type='learner.workbookAppealGrade'
    ),
    addresses AS (
      SELECT id FROM all_nodes UNION SELECT edge_id FROM e1 UNION SELECT edge_id FROM vf
      UNION SELECT edge_id FROM e2
      UNION SELECT id FROM attempts UNION SELECT id FROM papers UNION SELECT id FROM deps UNION SELECT id FROM appeals
    )
    ${finalLedgerSelect(excludeHeld)}`, [
    tx.learner, purpose, [...allowedTypes], scope.backtrace.paperId,
    [...new Set(scope.backtrace.conceptIds)], [...new Set(scope.backtrace.questionIds)],
  ]);
}
