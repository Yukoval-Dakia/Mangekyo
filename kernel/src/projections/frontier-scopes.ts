import { queryRows } from '../db/insert.ts';
import type { ReadTransaction, SqlValue } from '../db/types.ts';
import type { FactId } from '../declarations/ids.ts';
import { liveHoldTargets } from './holds.ts';

const NOT_TOMBSTONED =
  "NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)";
const ULID_SQL = `'^[0-9A-HJKMNP-TV-Z]{26}$'`;

const holdClause = (col: string, excludeHeld: boolean) =>
  excludeHeld ? `AND NOT (ARRAY[${col}] && ${liveHoldTargets})` : '';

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
  'activity.textMaterial', 'activity.intakeDocument', 'capture.source',
] as const;

export const MEMORIZE_ALLOWED_TYPES = [
  ...MEMORIZE_CORE_TYPES, 'content.asset', 'activity.workspaceEntry', 'content.knowledgeEdge',
] as const;

export const LIVING_MINE_TYPES = [
  'activity.organizerNote', 'activity.workbookAttempt', 'content.textbookPage',
  'content.asset', 'activity.workspaceEntry',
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

const seedDataRefs = `seed_refs AS MATERIALIZED (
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
    WHERE f.learner_id=$1 AND f.id=ANY($3::text[]) AND f.retracted_rev IS NULL
      AND r.kind='value' AND ${NOT_TOMBSTONED}
  ) parsed WHERE target ~ ${ULID_SQL}
)`;

const planningCte = `addresses AS MATERIALIZED (
  SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build
    AND (h.kind=ANY($3::text[])
         OR (h.kind='activity.workspaceEntry'
             AND h.subkind IN ('concept','method','archetype','question','discipline')))
  UNION
  SELECT unnest(ARRAY[e.from_id,e.to_id]) FROM object_edge e JOIN active ON TRUE
  WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
    AND e.extractor_version=2 AND (e.state='explicit' OR e.relation IN ('basis','references','source'))
)`;

const memorizeCte = `addresses AS MATERIALIZED (
  SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build
    AND (h.kind=ANY($3::text[])
         OR (h.kind IN ('content.asset','activity.workspaceEntry') AND h.subkind IN ('concept','question'))
         OR (h.kind='content.knowledgeEdge' AND h.subkind='targets_concept'))
)`;

const livingMineCte = `notes AS MATERIALIZED (
  SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build AND h.kind='activity.organizerNote'
),
note_targets AS MATERIALIZED (
  SELECT r.data->'source'->>'id' AS object_id FROM notes n
  JOIN facts f ON f.learner_id=$1 AND f.id=n.object_id AND f.retracted_rev IS NULL
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE r.kind='value' AND r.data->'source'->>'id' ~ ${ULID_SQL}
),
addresses AS MATERIALIZED (
  SELECT object_id FROM notes
  UNION SELECT object_id FROM note_targets
  UNION SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build
    AND (h.kind IN ('activity.workbookAttempt','content.textbookPage')
         OR (h.kind IN ('content.asset','activity.workspaceEntry')
             AND h.subkind IN ('concept','method','archetype','question')))
)`;

const recordsCte = `seeds AS (SELECT unnest($3::text[]) AS id),
  ${seedDataRefs},
  hop1_edges AS MATERIALIZED (
    SELECT e.edge_id,e.state,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.from_id=ANY($3::text[])
    UNION ALL
    SELECT e.edge_id,e.state,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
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
      AND (e.state='explicit' OR e.relation IN ('basis','references','source','submission','frozen_question'))
  ),
  linked_papers AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE JOIN hop1_nodes n ON n.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation IN ('targets_concept','frozen_question','source')
  ),
  attempts AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE JOIN hop1_nodes n ON n.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation IN ('targets_concept','frozen_question','submission','source')
    UNION
    SELECT e.from_id FROM object_edge e JOIN active ON TRUE JOIN linked_papers p ON p.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation='submission'
    UNION
    SELECT v.source_id FROM evidence_event v JOIN active ON TRUE JOIN hop1_nodes n ON n.id=v.concept_id
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2
    UNION
    SELECT v.source_id FROM evidence_event v JOIN active ON TRUE JOIN hop1_nodes n ON n.id=v.activity_id
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2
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
      JOIN (SELECT id FROM attempts UNION SELECT id FROM seeds) a ON a.id=v.basis_ref
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2 AND v.event_kind='grade'
  ),
  aux AS MATERIALIZED (
    SELECT h.object_id AS id FROM object_head h JOIN active ON TRUE
    WHERE h.learner_id=$1 AND h.build_id=active.build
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

const nearMissCte = `attempts AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='structural' AND e.relation='submission' AND e.to_id=$3
  ),
  appeals AS MATERIALIZED (
    SELECT v.source_id AS id FROM evidence_event v JOIN active ON TRUE JOIN attempts a ON a.id=v.basis_ref
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2 AND v.event_kind='grade'
  ),
  v1 AS MATERIALIZED (
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ('variant_of','instance_of','canonical_archetype')
      AND e.from_id=ANY($4::text[])
    UNION ALL
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ('variant_of','instance_of','canonical_archetype')
      AND e.to_id=ANY($4::text[]) AND NOT (e.from_id=ANY($4::text[]))
  ),
  v1_nodes AS MATERIALIZED (
    SELECT unnest($4::text[]) AS id UNION SELECT from_id FROM v1 UNION SELECT to_id FROM v1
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
    UNION SELECT id FROM v1_nodes UNION SELECT edge_id FROM v1
    UNION SELECT edge_id FROM v2 UNION SELECT from_id FROM v2 UNION SELECT to_id FROM v2
  )`;

const backtraceRel =
  `('targets_concept','variant_of','instance_of','canonical_archetype','maps_to_chapter','explains')`;
const backtraceCte = `seed_ids AS MATERIALIZED (
    SELECT unnest($4::text[]) AS id UNION SELECT unnest($5::text[]) AS id
  ),
  e1 AS MATERIALIZED (
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE JOIN seed_ids s ON s.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ${backtraceRel}
    UNION ALL
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE JOIN seed_ids s ON s.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ${backtraceRel}
      AND NOT EXISTS (SELECT 1 FROM seed_ids s2 WHERE s2.id=e.from_id)
  ),
  n1 AS MATERIALIZED (SELECT id FROM seed_ids UNION SELECT from_id FROM e1 UNION SELECT to_id FROM e1),
  e2 AS MATERIALIZED (
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE JOIN n1 ON n1.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ${backtraceRel}
    UNION ALL
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE JOIN n1 ON n1.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND e.state='explicit' AND e.relation IN ${backtraceRel}
      AND NOT EXISTS (SELECT 1 FROM n1 n2 WHERE n2.id=e.from_id)
  ),
  all_nodes AS MATERIALIZED (SELECT id FROM n1 UNION SELECT from_id FROM e2 UNION SELECT to_id FROM e2),
  concepts AS MATERIALIZED (
    SELECT unnest($4::text[]) AS id
    UNION SELECT h.object_id FROM all_nodes n JOIN active ON TRUE JOIN object_head h
      ON h.learner_id=$1 AND h.build_id=active.build AND h.object_id=n.id
    WHERE h.kind IN ('content.asset','activity.workspaceEntry') AND h.subkind='concept'
  ),
  questions AS MATERIALIZED (
    SELECT unnest($5::text[]) AS id
    UNION SELECT h.object_id FROM all_nodes n JOIN active ON TRUE JOIN object_head h
      ON h.learner_id=$1 AND h.build_id=active.build AND h.object_id=n.id
    WHERE h.kind IN ('content.asset','activity.workspaceEntry') AND h.subkind='question'
  ),
  attempts AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE JOIN concepts c ON c.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='targets_concept'
    UNION SELECT e.from_id FROM object_edge e JOIN active ON TRUE JOIN questions q ON q.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='frozen_question'
    UNION SELECT e.from_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='submission'
      AND (e.to_id=$3 OR e.to_id IN (
        SELECT pe.from_id FROM object_edge pe JOIN concepts c ON c.id=pe.to_id
        WHERE pe.learner_id=$1 AND pe.build_id=active.build AND pe.valid_to_tick IS NULL
          AND pe.state='structural' AND pe.extractor_version=2 AND pe.relation='targets_concept'
        UNION SELECT pe.from_id FROM object_edge pe JOIN questions q ON q.id=pe.to_id
        WHERE pe.learner_id=$1 AND pe.build_id=active.build AND pe.valid_to_tick IS NULL
          AND pe.state='structural' AND pe.extractor_version=2 AND pe.relation='frozen_question'
      ))
    UNION SELECT v.source_id FROM evidence_event v JOIN active ON TRUE JOIN concepts c ON c.id=v.concept_id
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2
  ),
  papers AS MATERIALIZED (
    SELECT $3::text AS id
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
    SELECT v.source_id AS id FROM evidence_event v JOIN active ON TRUE JOIN attempts a ON a.id=v.basis_ref
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2 AND v.event_kind='grade'
  ),
  addresses AS MATERIALIZED (
    SELECT id AS object_id FROM all_nodes UNION SELECT edge_id FROM e1 UNION SELECT edge_id FROM e2
    UNION SELECT id FROM attempts UNION SELECT id FROM papers UNION SELECT id FROM deps UNION SELECT id FROM appeals
  )`;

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
    params.push([...MEMORIZE_CORE_TYPES]);
  } else if (scope === 'livingMine') {
    cte = livingMineCte;
  } else if ('records' in scope) {
    cte = recordsCte;
    params.push([...new Set(scope.records)]);
  } else if ('nearMiss' in scope) {
    cte = nearMissCte;
    params.push(scope.nearMiss.paperId, scope.nearMiss.sourceQuestionId ? [scope.nearMiss.sourceQuestionId] : []);
  } else {
    cte = backtraceCte;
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
  allowedTypes: readonly string[],
  excludeHeld: boolean,
  ledgerEdges: string,
  ledgerBasisLinks: string,
): Promise<readonly { id: FactId }[]> {
  if (scope === 'planning') {
    return queryRows<{ id: FactId }>(tx, `WITH ${ledgerEdges}, ${ledgerBasisLinks},
      addresses AS (
        SELECT f.id FROM facts f JOIN fact_revs r
          ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
          AND (f.type=ANY($3::text[])
               OR (f.type='activity.workspaceEntry'
                   AND r.data->>'kind' IN ('concept','method','archetype','question','discipline')))
        UNION SELECT e.from_id FROM edges e UNION SELECT e.to_id FROM edges e
        UNION SELECT b.from_id FROM basis_links b UNION SELECT b.to_id FROM basis_links b
      )
      SELECT f.id FROM addresses a JOIN facts f ON f.learner_id=$1 AND f.id=a.id
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.type=ANY($2::text[])
        ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
      ORDER BY f.changed_tick DESC,f.id`, [tx.learner, [...allowedTypes], [...PLANNING_CORE_TYPES]]);
  }
  if (scope === 'memorize') {
    return queryRows<{ id: FactId }>(tx, `SELECT f.id FROM facts f
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
        ${holdClause('f.id', excludeHeld)}
        AND (f.type=ANY($2::text[])
             OR (f.type IN ('content.asset','activity.workspaceEntry') AND r.data->>'kind' IN ('concept','question'))
             OR (f.type='content.knowledgeEdge' AND r.data->>'kind'='targets_concept'))
      ORDER BY f.changed_tick DESC,f.id`, [tx.learner, [...MEMORIZE_CORE_TYPES]]);
  }
  if (scope === 'livingMine') {
    return queryRows<{ id: FactId }>(tx, `WITH notes AS MATERIALIZED (
        SELECT f.id, r.data->'source'->>'id' AS target FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type='activity.organizerNote' AND f.retracted_rev IS NULL
          AND r.kind='value' AND ${NOT_TOMBSTONED}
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
      SELECT f.id FROM addresses a JOIN facts f ON f.learner_id=$1 AND f.id=a.id
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.type=ANY($2::text[])
        ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
      ORDER BY f.changed_tick DESC,f.id`, [tx.learner, [...allowedTypes]]);
  }
  if ('nearMiss' in scope) {
    const qIds = scope.nearMiss.sourceQuestionId ? [scope.nearMiss.sourceQuestionId] : [];
    return queryRows<{ id: FactId }>(tx, `WITH ${ledgerEdges},
      attempts AS MATERIALIZED (
        SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type='activity.workbookAttempt' AND f.retracted_rev IS NULL
          AND r.kind='value' AND r.data->>'paperId'=$3 AND ${NOT_TOMBSTONED}
      ),
      appeals AS MATERIALIZED (
        SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        JOIN attempts a ON a.id=r.data->>'attemptId'
        WHERE f.learner_id=$1 AND f.type='learner.workbookAppealGrade' AND f.retracted_rev IS NULL
          AND r.kind='value' AND ${NOT_TOMBSTONED}
      ),
      v1 AS MATERIALIZED (
        SELECT edge_id,from_id,to_id FROM edges
        WHERE relation IN ('variant_of','instance_of','canonical_archetype')
          AND (from_id=ANY($4::text[]) OR to_id=ANY($4::text[]))
      ),
      v1_nodes AS MATERIALIZED (
        SELECT unnest($4::text[]) AS id UNION SELECT from_id FROM v1 UNION SELECT to_id FROM v1
      ),
      v2 AS MATERIALIZED (
        SELECT e.edge_id,e.from_id,e.to_id FROM edges e JOIN v1_nodes n ON n.id=e.from_id OR n.id=e.to_id
        WHERE e.relation IN ('variant_of','instance_of','canonical_archetype')
      ),
      addresses AS (
        SELECT $3::text AS id UNION SELECT id FROM attempts UNION SELECT id FROM appeals
        UNION SELECT id FROM v1_nodes UNION SELECT edge_id FROM v1
        UNION SELECT edge_id FROM v2 UNION SELECT from_id FROM v2 UNION SELECT to_id FROM v2
      )
      SELECT f.id FROM addresses a JOIN facts f ON f.learner_id=$1 AND f.id=a.id
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.type=ANY($2::text[])
        ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
      ORDER BY f.changed_tick DESC,f.id`, [tx.learner, [...allowedTypes], scope.nearMiss.paperId, qIds]);
  }
  if ('records' in scope) {
    return queryRows<{ id: FactId }>(tx, `WITH ${ledgerEdges}, ${ledgerBasisLinks},
      seeds AS (SELECT unnest($3::text[]) AS id),
      ${seedDataRefs},
      hop1_e AS MATERIALIZED (
        SELECT edge_id,from_id,to_id FROM edges WHERE from_id=ANY($3::text[]) OR to_id=ANY($3::text[])
      ),
      hop1_b AS MATERIALIZED (
        SELECT from_id,to_id FROM basis_links WHERE from_id=ANY($3::text[]) OR to_id=ANY($3::text[])
      ),
      hop1_nodes AS MATERIALIZED (
        SELECT id FROM seeds UNION SELECT target FROM seed_refs
        UNION SELECT edge_id FROM hop1_e UNION SELECT from_id FROM hop1_e UNION SELECT to_id FROM hop1_e
        UNION SELECT from_id FROM hop1_b UNION SELECT to_id FROM hop1_b
      ),
      hop1_arr AS (SELECT coalesce(array_agg(id),ARRAY[]::text[]) AS ids FROM hop1_nodes),
      linked_papers AS MATERIALIZED (
        SELECT f.id, r.data->>'materialId' AS mat_id FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        CROSS JOIN hop1_arr
        WHERE f.learner_id=$1 AND f.type='activity.workbookPaper' AND f.retracted_rev IS NULL
          AND r.kind='value' AND ${NOT_TOMBSTONED}
          AND (f.id=ANY(hop1_arr.ids) OR r.data->>'materialId'=ANY(hop1_arr.ids)
            OR jsonb_path_query_array(r.data,'$.questions[*].conceptIds[*]') ?| hop1_arr.ids
            OR jsonb_path_query_array(r.data,'$.questions[*].sourceQuestionRef.id') ?| hop1_arr.ids)
      ),
      attempts AS MATERIALIZED (
        SELECT f.id, r.data->>'paperId' AS paper_id FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        CROSS JOIN hop1_arr
        WHERE f.learner_id=$1 AND f.type IN ('activity.workbookAttempt','activity.retentionPosttestSubmission')
          AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
          AND (f.id=ANY(hop1_arr.ids) OR r.data->>'paperId'=ANY(hop1_arr.ids)
            OR r.data->>'paperId' IN (SELECT id FROM linked_papers)
            OR jsonb_path_query_array(coalesce(r.data->'paper',r.data),'$.questions[*].conceptIds[*]') ?| hop1_arr.ids
            OR jsonb_path_query_array(
                 coalesce(r.data->'paper',r.data),'$.questions[*].sourceQuestionRef.id') ?| hop1_arr.ids)
      ),
      appeals AS MATERIALIZED (
        SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        JOIN attempts a ON a.id=r.data->>'attemptId'
        WHERE f.learner_id=$1 AND f.type='learner.workbookAppealGrade' AND f.retracted_rev IS NULL
          AND r.kind='value' AND ${NOT_TOMBSTONED}
      ),
      paper_deps AS MATERIALIZED (
        SELECT dep FROM (
          SELECT r.data->>'materialId' AS dep FROM facts f
          JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
          WHERE f.learner_id=$1 AND f.id IN (SELECT id FROM linked_papers UNION SELECT paper_id FROM attempts)
            AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
          UNION ALL
          SELECT q.elem->'sourceQuestionRef'->>'id' FROM facts f
          JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(coalesce(r.data->'paper',r.data)->'questions')='array'
              THEN coalesce(r.data->'paper',r.data)->'questions' ELSE '[]'::jsonb END) q(elem)
          WHERE f.learner_id=$1
            AND f.id IN (SELECT id FROM linked_papers UNION SELECT id FROM attempts UNION SELECT paper_id FROM attempts)
            AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
          UNION ALL
          SELECT cid#>>'{}' FROM facts f
          JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(coalesce(r.data->'paper',r.data)->'questions')='array'
              THEN coalesce(r.data->'paper',r.data)->'questions' ELSE '[]'::jsonb END) q(elem)
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(q.elem->'conceptIds')='array' THEN q.elem->'conceptIds' ELSE '[]'::jsonb END) cid
          WHERE f.learner_id=$1
            AND f.id IN (SELECT id FROM linked_papers UNION SELECT id FROM attempts UNION SELECT paper_id FROM attempts)
            AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
        ) x WHERE dep ~ ${ULID_SQL}
      ),
      addresses AS (
        SELECT id FROM hop1_nodes
        UNION SELECT e.edge_id FROM edges e JOIN hop1_nodes n ON n.id=e.from_id
        UNION SELECT e.to_id FROM edges e JOIN hop1_nodes n ON n.id=e.from_id
        UNION SELECT b.to_id FROM basis_links b JOIN hop1_nodes n ON n.id=b.from_id
        UNION SELECT id FROM linked_papers UNION SELECT mat_id FROM linked_papers WHERE mat_id ~ ${ULID_SQL}
        UNION SELECT id FROM attempts UNION SELECT paper_id FROM attempts WHERE paper_id ~ ${ULID_SQL}
        UNION SELECT dep FROM paper_deps UNION SELECT id FROM appeals
        UNION SELECT f.id FROM facts f WHERE f.learner_id=$1
          AND f.type IN ('companion.memoryAssertion','activity.studyTurn','activity.workbookCorrection')
          AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED}
      )
      SELECT f.id FROM addresses a JOIN facts f ON f.learner_id=$1 AND f.id=a.id
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.type=ANY($2::text[])
        ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
      ORDER BY f.changed_tick DESC,f.id`, [tx.learner, [...allowedTypes], [...new Set(scope.records)]]);
  }
  return queryRows<{ id: FactId }>(tx, `WITH ${ledgerEdges},
    seed_ids AS MATERIALIZED (SELECT unnest($4::text[]) AS id UNION SELECT unnest($5::text[]) AS id),
    e1 AS MATERIALIZED (
      SELECT e.edge_id,e.from_id,e.to_id FROM edges e JOIN seed_ids s ON s.id=e.from_id OR s.id=e.to_id
      WHERE e.relation IN ${backtraceRel}
    ),
    n1 AS MATERIALIZED (SELECT id FROM seed_ids UNION SELECT from_id FROM e1 UNION SELECT to_id FROM e1),
    e2 AS MATERIALIZED (
      SELECT e.edge_id,e.from_id,e.to_id FROM edges e JOIN n1 ON n1.id=e.from_id OR n1.id=e.to_id
      WHERE e.relation IN ${backtraceRel}
    ),
    all_nodes AS MATERIALIZED (SELECT id FROM n1 UNION SELECT from_id FROM e2 UNION SELECT to_id FROM e2),
    concepts AS MATERIALIZED (
      SELECT unnest($4::text[]) AS id
      UNION SELECT f.id FROM all_nodes n JOIN facts f ON f.learner_id=$1 AND f.id=n.id
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.type IN ('content.asset','activity.workspaceEntry') AND f.retracted_rev IS NULL
        AND r.kind='value' AND r.data->>'kind'='concept' AND ${NOT_TOMBSTONED}
    ),
    questions AS MATERIALIZED (
      SELECT unnest($5::text[]) AS id
      UNION SELECT f.id FROM all_nodes n JOIN facts f ON f.learner_id=$1 AND f.id=n.id
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.type IN ('content.asset','activity.workspaceEntry') AND f.retracted_rev IS NULL
        AND r.kind='value' AND r.data->>'kind'='question' AND ${NOT_TOMBSTONED}
    ),
    c_arr AS (SELECT coalesce(array_agg(id),ARRAY[]::text[]) AS cids FROM concepts),
    q_arr AS (SELECT coalesce(array_agg(id),ARRAY[]::text[]) AS qids FROM questions),
    attempts AS MATERIALIZED (
      SELECT f.id, r.data->>'paperId' AS paper_id FROM facts f
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      CROSS JOIN c_arr CROSS JOIN q_arr
      WHERE f.learner_id=$1 AND f.type='activity.workbookAttempt' AND f.retracted_rev IS NULL
        AND r.kind='value' AND ${NOT_TOMBSTONED}
        AND (r.data->>'paperId'=$3
          OR jsonb_path_query_array(coalesce(r.data->'paper',r.data),'$.questions[*].conceptIds[*]') ?| c_arr.cids
          OR jsonb_path_query_array(
               coalesce(r.data->'paper',r.data),'$.questions[*].sourceQuestionRef.id') ?| q_arr.qids
          OR r.data->>'paperId' IN (
            SELECT p.id FROM facts p
            JOIN fact_revs pr ON (pr.learner_id,pr.fact_id,pr.rev)=(p.learner_id,p.id,p.current_rev)
            WHERE p.learner_id=$1 AND p.type='activity.workbookPaper' AND p.retracted_rev IS NULL AND pr.kind='value'
              AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=p.learner_id AND t.kind='fact' AND t.id=p.id)
              AND (jsonb_path_query_array(pr.data,'$.questions[*].conceptIds[*]') ?| c_arr.cids
                OR jsonb_path_query_array(pr.data,'$.questions[*].sourceQuestionRef.id') ?| q_arr.qids)))
    ),
    papers AS MATERIALIZED (
      SELECT $3::text AS id UNION SELECT paper_id FROM attempts WHERE paper_id IS NOT NULL
    ),
    deps AS MATERIALIZED (
      SELECT dep FROM (
        SELECT r.data->>'materialId' AS dep FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.id IN (SELECT id FROM papers) AND f.retracted_rev IS NULL
          AND r.kind='value' AND ${NOT_TOMBSTONED}
        UNION ALL
        SELECT q.elem->'sourceQuestionRef'->>'id' FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(coalesce(r.data->'paper',r.data)->'questions')='array'
            THEN coalesce(r.data->'paper',r.data)->'questions' ELSE '[]'::jsonb END) q(elem)
        WHERE f.learner_id=$1 AND f.id IN (SELECT id FROM papers UNION SELECT id FROM attempts)
          AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
        UNION ALL
        SELECT cid#>>'{}' FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(coalesce(r.data->'paper',r.data)->'questions')='array'
            THEN coalesce(r.data->'paper',r.data)->'questions' ELSE '[]'::jsonb END) q(elem)
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(q.elem->'conceptIds')='array' THEN q.elem->'conceptIds' ELSE '[]'::jsonb END) cid
        WHERE f.learner_id=$1 AND f.id IN (SELECT id FROM papers UNION SELECT id FROM attempts)
          AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
      ) x WHERE dep ~ ${ULID_SQL}
    ),
    appeals AS MATERIALIZED (
      SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      JOIN attempts a ON a.id=r.data->>'attemptId'
      WHERE f.learner_id=$1 AND f.type='learner.workbookAppealGrade' AND f.retracted_rev IS NULL
        AND r.kind='value' AND ${NOT_TOMBSTONED}
    ),
    addresses AS (
      SELECT id FROM all_nodes UNION SELECT edge_id FROM e1 UNION SELECT edge_id FROM e2
      UNION SELECT id FROM attempts UNION SELECT id FROM papers UNION SELECT dep FROM deps UNION SELECT id FROM appeals
    )
    SELECT f.id FROM addresses a JOIN facts f ON f.learner_id=$1 AND f.id=a.id
    JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.type=ANY($2::text[])
      ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
    ORDER BY f.changed_tick DESC,f.id`, [
    tx.learner, [...allowedTypes], scope.backtrace.paperId,
    [...new Set(scope.backtrace.conceptIds)], [...new Set(scope.backtrace.questionIds)],
  ]);
}
