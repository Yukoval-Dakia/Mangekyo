import { listLiveFactRows, type LiveFactRow } from '../commands/fact-queries.ts';
import { queryRows } from '../db/insert.ts';
import type { ReadTransaction } from '../db/types.ts';
import { liveHoldTargets } from './holds.ts';
import type { FactId } from '../declarations/ids.ts';

type Neighbor = { id: FactId; from: FactId; to: FactId; kind: string; priority: number };

// Erasure purges projections synchronously and a new shadow generation starts as shadow rows.
// Serve a projection only when every live fact it depends on is indexed in the active build.
async function catalogCovers(tx: ReadTransaction, types: readonly string[], purpose: string) {
  const rows = await queryRows<{ missing: boolean }>(tx, `
    SELECT EXISTS (
      SELECT FROM facts f JOIN learners l ON l.id=f.learner_id
      LEFT JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev,h.access_epoch)
        =(f.learner_id,l.shadow_build,f.id,f.current_rev,f.access_epoch)
      WHERE f.learner_id=$1 AND f.type=ANY($2::text[]) AND f.retracted_rev IS NULL
        AND f.purpose && ARRAY[$3,'all']::text[]
        AND (h.lifecycle IS DISTINCT FROM 'indexed' OR h.extractor_version<>2
             OR h.changed_tick IS DISTINCT FROM f.changed_tick)
    ) AS missing`, [tx.learner, types, purpose]);
  return rows[0]?.missing === false;
}

// Separate the two index prefixes. An OR can turn each hop into a scan of all live edges.
const direction = (column: 'from_id' | 'to_id') => `
  SELECT edge_id,edge_rev,edge_epoch,relation,from_id,to_id FROM object_edge
  WHERE learner_id=$1 AND build_id=(SELECT shadow_build FROM learners WHERE id=$1)
    AND state='explicit' AND valid_to_tick IS NULL AND extractor_version=2 AND ${column}=ANY($2::text[])`;

const neighborsCatalog = `
  WITH incident AS MATERIALIZED (
    ${direction('from_id')}
    UNION ALL ${direction('to_id')} AND NOT (from_id=ANY($2::text[]))
  )
  SELECT e.edge_id AS id, e.from_id AS "from", e.to_id AS "to", e.relation AS kind, ranks.priority
  FROM incident e JOIN unnest($4::text[], $5::int[]) ranks(relation,priority) USING (relation)
  WHERE (ranks.priority,e.edge_id COLLATE "C")>($6,$7)
    AND (SELECT f.type='content.knowledgeEdge' AND f.retracted_rev IS NULL AND r.kind='value'
           AND f.current_rev=e.edge_rev AND f.access_epoch=e.edge_epoch
           AND f.purpose && ARRAY[$3,'all']::text[] AND r.purpose && ARRAY[$3,'all']::text[]
           AND r.data->>'kind'=e.relation AND r.data#>>'{from,sourceUse,id}'=e.from_id
           AND r.data#>>'{to,sourceUse,id}'=e.to_id
         FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.learner_id=$1 AND f.id=e.edge_id)
    AND NOT EXISTS (
      SELECT FROM unnest(ARRAY[e.from_id,e.to_id]) endpoint(id)
      WHERE (SELECT n.retracted_rev IS NULL AND v.kind='value'
               AND n.purpose && ARRAY[$3,'all']::text[] AND v.purpose && ARRAY[$3,'all']::text[]
             FROM facts n JOIN fact_revs v ON (v.learner_id,v.fact_id,v.rev)=(n.learner_id,n.id,n.current_rev)
             WHERE n.learner_id=$1 AND n.id=endpoint.id) IS NOT TRUE)
    AND NOT (ARRAY[e.edge_id,e.from_id,e.to_id] && ${liveHoldTargets})
    AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact'
      AND t.id IN (e.edge_id,e.from_id,e.to_id))
  ORDER BY ranks.priority,e.edge_id COLLATE "C" LIMIT $8`;

const neighborsLedger = `
  WITH ranks(relation,priority) AS (SELECT * FROM unnest($4::text[],$5::int[]))
  SELECT f.id AS id, r.data#>>'{from,sourceUse,id}' AS "from", r.data#>>'{to,sourceUse,id}' AS "to",
    r.data->>'kind' AS kind, ranks.priority
  FROM facts f
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  JOIN ranks ON ranks.relation=r.data->>'kind'
  WHERE f.learner_id=$1 AND f.type='content.knowledgeEdge' AND f.retracted_rev IS NULL AND r.kind='value'
    AND f.purpose && ARRAY[$3,'all']::text[] AND r.purpose && ARRAY[$3,'all']::text[]
    AND (r.data#>>'{from,sourceUse,id}'=ANY($2::text[]) OR r.data#>>'{to,sourceUse,id}'=ANY($2::text[]))
    AND (ranks.priority,f.id COLLATE "C")>($6,$7)
    AND NOT EXISTS (
      SELECT FROM unnest(ARRAY[r.data#>>'{from,sourceUse,id}',r.data#>>'{to,sourceUse,id}']) endpoint(id)
      WHERE (SELECT n.retracted_rev IS NULL AND v.kind='value'
               AND n.purpose && ARRAY[$3,'all']::text[] AND v.purpose && ARRAY[$3,'all']::text[]
             FROM facts n JOIN fact_revs v ON (v.learner_id,v.fact_id,v.rev)=(n.learner_id,n.id,n.current_rev)
             WHERE n.learner_id=$1 AND n.id=endpoint.id) IS NOT TRUE)
    AND NOT (ARRAY[f.id,r.data#>>'{from,sourceUse,id}',r.data#>>'{to,sourceUse,id}'] && ${liveHoldTargets})
    AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact'
      AND t.id IN (f.id,r.data#>>'{from,sourceUse,id}',r.data#>>'{to,sourceUse,id}'))
  ORDER BY ranks.priority,f.id COLLATE "C" LIMIT $8`;

// Candidate addresses only. The caller must reopen both endpoints and the edge with its domain policy.
export async function* projectedNeighbors(
  tx: ReadTransaction, roots: readonly string[], purpose: string, order: Readonly<Record<string, number>>,
) {
  if (!roots.length || !purpose || !Object.keys(order).length) return;
  const sql = await catalogCovers(tx, ['content.knowledgeEdge'], purpose) ? neighborsCatalog : neighborsLedger;
  const size = 24;
  let priority = -1, after = '';
  for (;;) {
    const rows = await queryRows<Neighbor>(tx, sql,
      [tx.learner, roots, purpose, Object.keys(order), Object.values(order), priority, after, size]);
    for (const row of rows) yield row;
    if (rows.length < size) return;
    priority = rows.at(-1)!.priority;
    after = rows.at(-1)!.id;
  }
}

export type FlowDirectory = 'names' | 'bank' | { questions: readonly string[] };

const names = `SELECT object_id FROM object_head WHERE learner_id=$1 AND build_id=active.build
  AND kind IN ('content.asset','activity.workspaceEntry') AND subkind IN ('concept','method','archetype')`;

const bank = `SELECT object_id FROM object_head WHERE learner_id=$1 AND build_id=active.build
    AND kind='content.asset' AND subkind IN ('question','archetype')
  UNION SELECT unnest(ARRAY[edge_id,from_id,to_id]) FROM object_edge
    WHERE learner_id=$1 AND build_id=active.build AND valid_to_tick IS NULL AND state='explicit'
      AND relation IN ('targets_concept','instance_of','canonical_archetype','variant_of')
  UNION SELECT e.to_id FROM object_edge e JOIN object_head q
    ON (q.learner_id,q.build_id,q.object_id,q.current_rev)=(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.relation='basis'
      AND q.kind='content.asset' AND q.subkind='question'`;

const selected = `SELECT unnest($3::text[]) AS object_id
  UNION SELECT unnest(ARRAY[edge_id,to_id]) FROM object_edge
    WHERE learner_id=$1 AND build_id=active.build AND valid_to_tick IS NULL AND state='explicit'
      AND relation='targets_concept' AND from_id=ANY($3::text[])`;

const ULID_SQL = `'^[0-9A-HJKMNP-TV-Z]{26}$'`;
const edgeRecord = (alias: string) =>
  `(CASE WHEN ${alias} ? 'edge' AND jsonb_typeof(${alias}->'edge')<>'null'
    THEN ${alias}->'edge' ELSE ${alias} END)`;
function anchorTarget(value: string) {
  const ref = `CASE WHEN jsonb_typeof(${value})='object'
    THEN coalesce(${value}->'sourceUse', ${value}->'fact', ${value}) ELSE ${value} END`;
  return `CASE WHEN jsonb_typeof(${ref})='object' THEN ${ref}->>'id'
    WHEN jsonb_typeof(${ref})='string' THEN ${ref}#>>'{}' END`;
}
const edgeSide = (side: 'from' | 'to') => {
  const body = edgeRecord('r.data');
  return anchorTarget(`coalesce(${body}->'${side}_ref', ${body}->'${side}')`);
};

const ledgerEdges = `edges AS MATERIALIZED (
  SELECT edge_id, edge_rev, from_id, to_id, relation FROM (
    SELECT f.id AS edge_id, f.current_rev AS edge_rev, ${edgeSide('from')} AS from_id,
      ${edgeSide('to')} AS to_id, ${edgeRecord('r.data')}->>'kind' AS relation
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type='content.knowledgeEdge' AND f.retracted_rev IS NULL AND r.kind='value'
      AND jsonb_typeof(${edgeRecord('r.data')}->'kind')='string'
      AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=f.id)
  ) parsed WHERE from_id ~ ${ULID_SQL} AND to_id ~ ${ULID_SQL}
    AND relation IS NOT NULL AND relation<>'' AND char_length(relation)<=256
)`;

const directorySql = `f.type IN ('content.asset','activity.workspaceEntry','content.knowledgeEdge',
  'activity.intakeDocument','activity.workbookPaper')`;

const ledgerNames = `SELECT f.id FROM facts f JOIN fact_revs r
    ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.learner_id=$1 AND f.type IN ('content.asset','activity.workspaceEntry')
    AND f.retracted_rev IS NULL AND r.kind='value' AND r.data->>'kind' IN ('concept','method','archetype')
    AND NOT (ARRAY[f.id] && ${liveHoldTargets})
    AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=f.id)
  ORDER BY f.changed_tick DESC,f.id`;

const ledgerBank = `WITH ${ledgerEdges},
  question_assets AS MATERIALIZED (
    SELECT f.id, f.current_rev,
      CASE WHEN jsonb_typeof(r.data->'basis')='array' THEN r.data->'basis' ELSE '[]'::jsonb END AS basis
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type='content.asset' AND f.retracted_rev IS NULL AND r.kind='value'
      AND r.data->>'kind'='question'
      AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=f.id)
  ),
  addresses AS (
    SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type='content.asset' AND f.retracted_rev IS NULL AND r.kind='value'
      AND r.data->>'kind' IN ('question','archetype')
      AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=f.id)
    UNION SELECT e.edge_id FROM edges e
      WHERE e.relation IN ('targets_concept','instance_of','canonical_archetype','variant_of')
    UNION SELECT e.from_id FROM edges e
      WHERE e.relation IN ('targets_concept','instance_of','canonical_archetype','variant_of')
    UNION SELECT e.to_id FROM edges e
      WHERE e.relation IN ('targets_concept','instance_of','canonical_archetype','variant_of')
    UNION SELECT e.to_id FROM edges e JOIN question_assets q ON q.id=e.from_id AND q.current_rev=e.edge_rev
      WHERE e.relation='basis'
    UNION SELECT ${anchorTarget('b.elem')} FROM question_assets q
      CROSS JOIN LATERAL jsonb_array_elements(q.basis) b(elem)
      WHERE ${anchorTarget('b.elem')} ~ ${ULID_SQL}
  )
  SELECT f.id FROM addresses a
  JOIN facts f ON f.learner_id=$1 AND f.id=a.id
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.retracted_rev IS NULL AND r.kind='value' AND ${directorySql}
    AND NOT (ARRAY[f.id] && ${liveHoldTargets})
    AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=f.id)
  ORDER BY f.changed_tick DESC,f.id`;

const ledgerSelected = `WITH ${ledgerEdges},
  addresses AS (
    SELECT unnest($2::text[]) AS id
    UNION SELECT e.edge_id FROM edges e WHERE e.relation='targets_concept' AND e.from_id=ANY($2::text[])
    UNION SELECT e.to_id FROM edges e WHERE e.relation='targets_concept' AND e.from_id=ANY($2::text[])
  )
  SELECT f.id FROM addresses a
  JOIN facts f ON f.learner_id=$1 AND f.id=a.id
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.retracted_rev IS NULL AND r.kind='value' AND ${directorySql}
    AND NOT (ARRAY[f.id] && ${liveHoldTargets})
    AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=f.id)
  ORDER BY f.changed_tick DESC,f.id`;

const namedTypes = ['content.asset', 'activity.workspaceEntry'] as const;
const directoryTypes = [...namedTypes, 'content.knowledgeEdge', 'activity.intakeDocument', 'activity.workbookPaper'] as const;

// Preserve changed_desc order across pages. Only reopen the current version through the live purpose/tombstone gate.
export async function readFlowDirectory(tx: ReadTransaction, scope: FlowDirectory, purpose: string) {
  const questions = typeof scope === 'object' ? scope.questions : undefined;
  if (questions?.length === 0 || !purpose) return [];
  const selector = scope === 'names' ? names : scope === 'bank' ? bank : selected;
  const rows = await catalogCovers(tx, scope === 'names' ? namedTypes : directoryTypes, purpose)
    ? await queryRows<{ id: FactId }>(tx, `
      WITH addresses AS MATERIALIZED (
        SELECT candidates.object_id, active.build
        FROM (SELECT shadow_build AS build FROM learners WHERE id=$1) active
        CROSS JOIN LATERAL (${selector}) candidates
      )
      SELECT h.object_id AS id FROM addresses a
      JOIN object_head h ON h.learner_id=$1 AND h.build_id=a.build AND h.object_id=a.object_id
      JOIN facts f ON (f.learner_id,f.id,f.current_rev,f.access_epoch,f.changed_tick,f.type)
                     =(h.learner_id,h.object_id,h.current_rev,h.access_epoch,h.changed_tick,h.fact_type)
      WHERE h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND f.retracted_rev IS NULL
        AND f.purpose && ARRAY[$2,'all']::text[]
        AND NOT (ARRAY[h.object_id] && ${liveHoldTargets}) AND h.kind=f.type
        AND h.kind IN ('content.asset','activity.workspaceEntry','content.knowledgeEdge',
                       'activity.intakeDocument','activity.workbookPaper')
      ORDER BY h.changed_tick DESC,h.object_id`, [tx.learner, purpose, ...(questions ? [questions] : [])])
    : await queryRows<{ id: FactId }>(tx,
        scope === 'names' ? ledgerNames : scope === 'bank' ? ledgerBank : ledgerSelected,
        questions ? [tx.learner, questions] : [tx.learner]);
  const result: LiveFactRow[] = [];
  for (let i = 0; i < rows.length; i += 256) {
    const ids = rows.slice(i, i + 256).map(row => row.id);
    result.push(...await listLiveFactRows(tx, { ids, purpose }));
  }
  return result;
}
