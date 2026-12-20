import { type LiveFactRow } from '../commands/fact-queries.ts';
import { queryRows } from '../db/insert.ts';
import type { ReadTransaction, SqlValue } from '../db/types.ts';
import type { FactId } from '../declarations/ids.ts';
import { catalogCovers, readObjectCatalog, reopenOrdered } from './directory.ts';
import {
  extendedAllowedTypes, queryExtendedCovered, queryExtendedLedger, type ExtendedFlowScope,
} from './frontier-scopes.ts';
import { liveHoldTargets } from './holds.ts';

type Neighbor = { id: FactId; from: FactId; to: FactId; kind: string; priority: number };

const NOT_TOMBSTONED =
  "NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)";
const LIVE_PURPOSE = `CASE WHEN f.purpose=r.purpose OR 'all'=ANY(r.purpose) THEN f.purpose
  WHEN 'all'=ANY(f.purpose) THEN r.purpose
  ELSE ARRAY(SELECT p FROM unnest(f.purpose) p WHERE p=ANY(r.purpose)) END`;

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
  const covered = await catalogCovers(tx, { types: ['content.knowledgeEdge'], purposes: [purpose] });
  const sql = covered ? neighborsCatalog : neighborsLedger;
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

const ULID_SQL = `'^[0-9A-HJKMNP-TV-Z]{26}$'`;
const STRUCTURAL_OWNER_TYPES = [
  'content.asset', 'activity.workspaceEntry', 'content.textbookPage', 'capture.source',
] as const;
const SUPPORTED_STRUCTURAL_RELATIONS = new Set(['basis', 'references']);
const edgeRecord = (alias: string) =>
  `(CASE WHEN ${alias} ? 'edge' AND jsonb_typeof(${alias}->'edge')<>'null'
    THEN ${alias}->'edge' ELSE ${alias} END)`;
function anchorRef(value: string) {
  return `CASE WHEN jsonb_typeof(${value})='object'
    THEN coalesce(nullif(${value}->'sourceUse','null'::jsonb), nullif(${value}->'fact','null'::jsonb), ${value})
    ELSE ${value} END`;
}
function anchorTarget(value: string) {
  const ref = anchorRef(value);
  return `CASE WHEN jsonb_typeof(${ref})='object' THEN ${ref}->>'id'
    WHEN jsonb_typeof(${ref})='string' THEN ${ref}#>>'{}' END`;
}
function anchorValid(refSql: string, targetSql: string) {
  const epoch = `coalesce(nullif(${refSql}->'accessEpoch','null'::jsonb),nullif(${refSql}->'epoch','null'::jsonb))`;
  const revOk = `CASE WHEN NOT (${refSql} ? 'rev') THEN true
    WHEN jsonb_typeof(${refSql}->'rev')='number' AND (${refSql}->>'rev') ~ '^[1-9][0-9]{0,9}$'
    THEN (${refSql}->>'rev')::bigint<=2147483647 ELSE false END`;
  return `${targetSql} ~ ${ULID_SQL}
    AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=$1 AND t.kind='fact' AND t.id=${targetSql})
    AND CASE WHEN jsonb_typeof(${refSql})='object' THEN (
      (jsonb_typeof(${refSql}->'learner') IS DISTINCT FROM 'string'
        OR char_length(${refSql}->>'learner') NOT BETWEEN 1 AND 256 OR ${refSql}->>'learner'=$1)
      AND (${revOk})
      AND (${epoch} IS NULL OR (jsonb_typeof(${epoch}) IN ('string','number')
        AND (${epoch}#>>'{}') ~ '^(0|[1-9][0-9]{0,17})$'))
    ) ELSE true END`;
}
const structuralBasisLinks = `SELECT parsed.to_id FROM (
  SELECT ${anchorTarget('b.elem')} AS to_id, ${anchorRef('b.elem')} AS ref
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(r.data->'basis')='array' THEN r.data->'basis' ELSE '[]'::jsonb END
  ) b(elem)
) parsed WHERE ${anchorValid('parsed.ref', 'parsed.to_id')}`;
const structuralReferenceLinks = `SELECT parsed.to_id FROM (
  SELECT ${anchorTarget("blk.elem->'body'->'target'")} AS to_id,
    ${anchorRef("blk.elem->'body'->'target'")} AS ref
  FROM (
    SELECT DISTINCT ON (raw.elem->>'id') raw.elem
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(r.data->'blocks')='array' THEN r.data->'blocks' ELSE '[]'::jsonb END
    ) WITH ORDINALITY raw(elem, ord)
    WHERE jsonb_typeof(raw.elem)='object'
      AND jsonb_typeof(raw.elem->'id')='string'
      AND char_length(raw.elem->>'id') BETWEEN 1 AND 256
    ORDER BY raw.elem->>'id', raw.ord
  ) blk
  WHERE jsonb_typeof(blk.elem->'body')='object' AND blk.elem->'body'->>'kind'='reference'
) parsed WHERE ${anchorValid('parsed.ref', 'parsed.to_id')}`;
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
      AND jsonb_typeof(${edgeRecord('r.data')}->'kind')='string' AND ${NOT_TOMBSTONED}
  ) parsed WHERE from_id ~ ${ULID_SQL} AND to_id ~ ${ULID_SQL}
    AND relation IS NOT NULL AND relation<>'' AND char_length(relation)<=256
)`;

export type EdgeDirectoryQuery = Readonly<{
  anchors: readonly string[];
  direction?: 'out' | 'in' | 'both';
  relations?: readonly string[];
  state?: 'explicit' | 'structural';
  sourceTypes?: readonly string[];
  purpose?: string;
  order?: 'id' | 'changed_desc';
  limit?: number;
}>;

// Anchor-indexed lookup over Kagami object_edge with automatic ledger fallback while uncovered.
export async function readEdgeDirectory(tx: ReadTransaction, q: EdgeDirectoryQuery): Promise<readonly LiveFactRow[]> {
  if (!q.anchors.length || q.relations?.length === 0 || q.sourceTypes?.length === 0 || q.purpose === '') return [];
  if (q.limit !== undefined && (!Number.isFinite(q.limit) || q.limit <= 0)) return [];
  const anchors = [...new Set(q.anchors)];
  const dir = q.direction ?? 'both';
  const state = q.state ?? 'explicit';
  const order = q.order ?? 'id';
  const types = state === 'explicit' ? ['content.knowledgeEdge'] : (q.sourceTypes ?? []);
  if (!types.length) return [];
  const covered = await catalogCovers(tx, { types, ...(q.purpose !== undefined && { purposes: [q.purpose] }) });
  const purposes = q.purpose !== undefined ? [q.purpose, 'all'] : undefined;
  const orderCol = (p: 'h' | 'f') => order === 'changed_desc'
    ? `${p}.changed_tick DESC,${p === 'h' ? 'h.object_id' : 'f.id'}` : (p === 'h' ? 'h.object_id' : 'f.id');
  let rows: readonly { id: FactId }[];
  if (covered) {
    const params: SqlValue[] = [tx.learner, anchors];
    const relClause = q.relations ? ` AND e.relation=ANY($${params.push([...q.relations])}::text[])` : '';
    const pRef = purposes ? `$${params.push(purposes)}::text[]` : undefined;
    const limitSql = q.limit === undefined ? '' : ` LIMIT $${params.push(Math.floor(q.limit))}`;
    const typesRef = `$${params.push([...types])}::text[]`;
    const stateRef = state === 'explicit' ? "'explicit'" : "'structural'";
    const half = (col: 'from_id' | 'to_id', extra = '') =>
      `SELECT e.basis_ref,e.edge_rev,e.edge_epoch FROM object_edge e JOIN active ON TRUE
       WHERE e.learner_id=$1 AND e.build_id=active.build AND e.state=${stateRef}
         AND e.valid_to_tick IS NULL AND e.extractor_version=2 AND e.${col}=ANY($2::text[])${relClause}${extra}`;
    const unionSql = dir === 'out' ? half('from_id') : dir === 'in' ? half('to_id')
      : `${half('from_id')} UNION ALL ${half('to_id', ' AND NOT (e.from_id=ANY($2::text[]))')}`;
    const purposeSql = pRef ? `AND f.purpose && ${pRef} AND EXISTS (SELECT 1 FROM fact_revs r
      WHERE (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        AND r.kind='value' AND (${LIVE_PURPOSE}) && ${pRef})` : '';
    rows = await queryRows<{ id: FactId }>(tx, `
      WITH active AS (SELECT shadow_build AS build FROM learners WHERE id=$1),
        hits AS MATERIALIZED (${unionSql}),
        unique_hits AS (SELECT DISTINCT basis_ref,edge_rev,edge_epoch FROM hits)
      SELECT h.object_id AS id FROM unique_hits u
      JOIN active ON TRUE
      JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev,h.access_epoch)
                           =($1,active.build,u.basis_ref,u.edge_rev,u.edge_epoch)
      JOIN facts f ON (f.learner_id,f.id,f.current_rev,f.access_epoch,f.changed_tick,f.type)
                     =(h.learner_id,h.object_id,h.current_rev,h.access_epoch,h.changed_tick,h.fact_type)
      WHERE h.extractor_version=2 AND h.lifecycle='indexed' AND h.kind=ANY(${typesRef})
        AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED} ${purposeSql}
      ORDER BY ${orderCol('h')}${limitSql}`, params);
  } else if (state === 'explicit') {
    const params: SqlValue[] = [tx.learner, anchors];
    const relLedger = q.relations ? ` AND e.relation=ANY($${params.push([...q.relations])}::text[])` : '';
    const pRef = purposes ? `$${params.push(purposes)}::text[]` : undefined;
    const limitSql = q.limit === undefined ? '' : ` LIMIT $${params.push(Math.floor(q.limit))}`;
    const dirSql = dir === 'out' ? 'e.from_id=ANY($2::text[])' : dir === 'in' ? 'e.to_id=ANY($2::text[])'
      : '(e.from_id=ANY($2::text[]) OR e.to_id=ANY($2::text[]))';
    const purposeSql = pRef ? `AND r.kind='value' AND (${LIVE_PURPOSE}) && ${pRef}` : '';
    rows = await queryRows<{ id: FactId }>(tx, `
      WITH ${ledgerEdges}
      SELECT f.id FROM edges e
      JOIN facts f ON f.learner_id=$1 AND f.id=e.edge_id AND f.current_rev=e.edge_rev
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE ${dirSql}${relLedger} AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED} ${purposeSql}
      ORDER BY ${orderCol('f')}${limitSql}`, params);
  } else {
    if (dir !== 'in' && dir !== 'out' && dir !== 'both') {
      throw new Error(`Unsupported structural edge fallback direction: ${String(dir)}`);
    }
    if (!q.relations?.length || q.relations.some(rel => !SUPPORTED_STRUCTURAL_RELATIONS.has(rel))) {
      throw new Error(`Unsupported structural edge fallback relations: ${q.relations?.join(',') ?? '<all>'}`);
    }
    const rels = new Set(q.relations);
    const structuralTypes = types.filter(t => (STRUCTURAL_OWNER_TYPES as readonly string[]).includes(t));
    if (!structuralTypes.length) return [];
    const linkParts: string[] = [];
    if (rels.has('basis')) linkParts.push(structuralBasisLinks);
    if (rels.has('references')) linkParts.push(structuralReferenceLinks);
    const linksSql = linkParts.join(' UNION ALL ');
    const params: SqlValue[] = [tx.learner, anchors];
    const matchSql = dir === 'out'
      ? `AND f.id=ANY($2::text[]) AND EXISTS (SELECT 1 FROM (${linksSql}) l)`
      : dir === 'in'
        ? `AND EXISTS (SELECT 1 FROM (${linksSql}) l WHERE l.to_id=ANY($2::text[]))`
        : `AND EXISTS (SELECT 1 FROM (${linksSql}) l WHERE f.id=ANY($2::text[]) OR l.to_id=ANY($2::text[]))`;
    const typesRef = `$${params.push([...structuralTypes])}::text[]`;
    const pRef = purposes ? `$${params.push(purposes)}::text[]` : undefined;
    const limitSql = q.limit === undefined ? '' : ` LIMIT $${params.push(Math.floor(q.limit))}`;
    const purposeSql = pRef ? `AND (${LIVE_PURPOSE}) && ${pRef}` : '';
    rows = await queryRows<{ id: FactId }>(tx, `
      SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.type=ANY(${typesRef}) AND f.retracted_rev IS NULL
        AND r.kind='value' AND ${NOT_TOMBSTONED} ${purposeSql} ${matchSql}
      ORDER BY ${orderCol('f')}${limitSql}`, params);
  }
  return reopenOrdered(tx, rows.map(r => r.id), q.purpose !== undefined ? { purpose: q.purpose } : {});
}

export type FlowDirectory =
  | 'names'
  | 'bank'
  | 'confusable'
  | 'catalog'
  | ExtendedFlowScope
  | { questions: readonly string[] }
  | { textbookShelf: readonly string[] }
  | { conceptPrimer: readonly string[] };

const namesCte = `addresses AS MATERIALIZED (
  SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build
    AND h.kind IN ('content.asset','activity.workspaceEntry') AND h.subkind IN ('concept','method','archetype')
)`;

const bankCte = `addresses AS MATERIALIZED (
  SELECT h.object_id FROM object_head h JOIN active ON TRUE
  WHERE h.learner_id=$1 AND h.build_id=active.build
    AND h.kind='content.asset' AND h.subkind IN ('question','archetype')
  UNION SELECT unnest(ARRAY[e.edge_id,e.from_id,e.to_id]) FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.state='explicit'
      AND e.relation IN ('targets_concept','instance_of','canonical_archetype','variant_of')
  UNION SELECT e.to_id FROM object_edge e JOIN active ON TRUE JOIN object_head q
    ON (q.learner_id,q.build_id,q.object_id,q.current_rev)=(e.learner_id,e.build_id,e.from_id,e.edge_rev)
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.relation='basis'
      AND q.kind='content.asset' AND q.subkind='question'
)`;

const selectedCte = `addresses AS MATERIALIZED (
  SELECT unnest($3::text[]) AS object_id
  UNION SELECT unnest(ARRAY[e.edge_id,e.to_id]) FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.state='explicit'
      AND e.relation='targets_concept' AND e.from_id=ANY($3::text[])
)`;

const textbookShelfCte = `seeds AS (SELECT unnest($3::text[]) AS id),
  hop1_edges AS MATERIALIZED (
    SELECT e.edge_id,e.state,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND (e.state='explicit' OR (e.state='structural' AND e.relation IN ('basis','references')))
      AND e.from_id=ANY($3::text[])
    UNION ALL
    SELECT e.edge_id,e.state,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND (e.state='explicit' OR (e.state='structural' AND e.relation IN ('basis','references')))
      AND e.to_id=ANY($3::text[]) AND NOT (e.from_id=ANY($3::text[]))
  ),
  hop1_nodes AS MATERIALIZED (
    SELECT id FROM seeds
    UNION SELECT from_id FROM hop1_edges
    UNION SELECT to_id FROM hop1_edges
    UNION SELECT edge_id FROM hop1_edges WHERE state='explicit'
  ),
  hop1_concepts AS MATERIALIZED (
    SELECT h.object_id AS id FROM hop1_nodes n JOIN active ON TRUE JOIN object_head h
      ON h.learner_id=$1 AND h.build_id=active.build AND h.object_id=n.id
    WHERE h.kind IN ('content.asset','activity.workspaceEntry') AND h.subkind='concept'
  ),
  hop2_edges AS MATERIALIZED (
    SELECT e.edge_id,e.state,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
      JOIN hop1_concepts c ON c.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND (e.state='explicit' OR (e.state='structural' AND e.relation='basis'))
    UNION ALL
    SELECT e.edge_id,e.state,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
      JOIN hop1_concepts c ON c.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL AND e.extractor_version=2
      AND (e.state='explicit' OR (e.state='structural' AND e.relation='basis'))
      AND NOT EXISTS (SELECT 1 FROM hop1_concepts c2 WHERE c2.id=e.from_id)
  ),
  addresses AS MATERIALIZED (
    SELECT id AS object_id FROM hop1_nodes
    UNION SELECT from_id FROM hop2_edges
    UNION SELECT to_id FROM hop2_edges
    UNION SELECT edge_id FROM hop2_edges WHERE state='explicit'
  )`;

const conceptSubgraphCte = (seedCte: string, relFilter: string, includeQuestionChapters: boolean) => `${seedCte},
  neighbors AS MATERIALIZED (
    SELECT e.edge_id,e.from_id,e.to_id,e.relation FROM object_edge e JOIN active ON TRUE
      JOIN seed_concepts c ON c.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='explicit' AND e.extractor_version=2 ${relFilter}
    UNION ALL
    SELECT e.edge_id,e.from_id,e.to_id,e.relation FROM object_edge e JOIN active ON TRUE
      JOIN seed_concepts c ON c.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='explicit' AND e.extractor_version=2 ${relFilter}
      AND NOT EXISTS (SELECT 1 FROM seed_concepts c2 WHERE c2.id=e.from_id)
  ),
  linked_nodes AS MATERIALIZED (
    SELECT id FROM seed_concepts UNION SELECT from_id FROM neighbors UNION SELECT to_id FROM neighbors
  ),
  linked_questions AS MATERIALIZED (
    SELECT h.object_id AS id FROM linked_nodes n JOIN active ON TRUE JOIN object_head h
      ON h.learner_id=$1 AND h.build_id=active.build AND h.object_id=n.id
    WHERE h.kind IN ('content.asset','activity.workspaceEntry') AND h.subkind='question'
  ),
  ${includeQuestionChapters ? `q_chapters AS MATERIALIZED (
    SELECT e.edge_id,e.to_id FROM object_edge e JOIN active ON TRUE JOIN linked_questions q ON q.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='explicit' AND e.extractor_version=2 AND e.relation='maps_to_chapter'
  ),` : ''}
  attempts AS MATERIALIZED (
    SELECT e.from_id AS id FROM object_edge e JOIN active ON TRUE JOIN seed_concepts c ON c.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='targets_concept'
    UNION
    SELECT e.from_id FROM object_edge e JOIN active ON TRUE JOIN linked_questions q ON q.id=e.to_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='frozen_question'
    UNION
    SELECT sub.from_id FROM object_edge sub JOIN active ON TRUE
    WHERE sub.learner_id=$1 AND sub.build_id=active.build AND sub.valid_to_tick IS NULL
      AND sub.state='structural' AND sub.extractor_version=2 AND sub.relation='submission'
      AND sub.to_id IN (
        SELECT pe.from_id FROM object_edge pe JOIN seed_concepts c ON c.id=pe.to_id
        WHERE pe.learner_id=$1 AND pe.build_id=active.build AND pe.valid_to_tick IS NULL
          AND pe.state='structural' AND pe.extractor_version=2 AND pe.relation='targets_concept'
        UNION
        SELECT pe.from_id FROM object_edge pe JOIN linked_questions q ON q.id=pe.to_id
        WHERE pe.learner_id=$1 AND pe.build_id=active.build AND pe.valid_to_tick IS NULL
          AND pe.state='structural' AND pe.extractor_version=2 AND pe.relation='frozen_question'
      )
    UNION
    SELECT v.source_id FROM evidence_event v JOIN active ON TRUE JOIN seed_concepts c ON c.id=v.concept_id
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2
  ),
  papers AS MATERIALIZED (
    SELECT e.to_id AS id FROM object_edge e JOIN active ON TRUE JOIN attempts a ON a.id=e.from_id
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='structural' AND e.extractor_version=2 AND e.relation='submission'
  ),
  appeals AS MATERIALIZED (
    SELECT v.source_id AS id FROM evidence_event v JOIN active ON TRUE JOIN attempts a ON a.id=v.basis_ref
    WHERE v.learner_id=$1 AND v.build_id=active.build AND v.extractor_version=2 AND v.event_kind='grade'
  ),
  addresses AS MATERIALIZED (
    SELECT id AS object_id FROM linked_nodes
    UNION SELECT edge_id FROM neighbors
    ${includeQuestionChapters ? 'UNION SELECT edge_id FROM q_chapters UNION SELECT to_id FROM q_chapters' : ''}
    UNION SELECT id FROM attempts
    UNION SELECT id FROM papers
    UNION SELECT id FROM appeals
  )`;

const conceptPrimerCte = conceptSubgraphCte('seed_concepts AS (SELECT unnest($3::text[]) AS id)', '', false);
const confusableCte = conceptSubgraphCte(
  `conf_edges AS MATERIALIZED (
    SELECT e.edge_id,e.from_id,e.to_id FROM object_edge e JOIN active ON TRUE
    WHERE e.learner_id=$1 AND e.build_id=active.build AND e.valid_to_tick IS NULL
      AND e.state='explicit' AND e.extractor_version=2 AND e.relation='confusable'
  ),
  seed_concepts AS MATERIALIZED (SELECT from_id AS id FROM conf_edges UNION SELECT to_id FROM conf_edges)`,
  "AND e.relation IN ('confusable','targets_concept','maps_to_chapter')",
  true,
);

const namedTypes = ['content.asset', 'activity.workspaceEntry'] as const;
const directoryTypes = [
  ...namedTypes, 'content.knowledgeEdge', 'activity.intakeDocument', 'activity.workbookPaper',
] as const;
const flowFactTypes = [
  'content.asset', 'content.knowledgeEdge', 'content.textbookPage', 'activity.workspaceEntry',
  'activity.workbookPaper', 'activity.workbookAttempt', 'activity.workbookCorrection',
  'learner.workbookAppealGrade', 'activity.retentionPaper', 'activity.retentionPosttest',
  'activity.retentionPosttestSubmission', 'activity.recallIssuance', 'activity.recallSubmission',
  'activity.helpExposure', 'activity.studyTurn', 'activity.textMaterial', 'activity.intakeDocument',
  'activity.organizerNote', 'activity.studyRecord', 'activity.studyGoal', 'learner.studyMark',
  'learner.cognitiveRebuttal', 'plan.organizerTask', 'plan.rule', 'companion.memoryAssertion',
  'capture.source',
] as const;

const holdClause = (col: string, excludeHeld: boolean) =>
  excludeHeld ? `AND NOT (ARRAY[${col}] && ${liveHoldTargets})` : '';

const ledgerNames = (excludeHeld: boolean) => `SELECT f.id FROM facts f JOIN fact_revs r
    ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.learner_id=$1 AND f.type IN ('content.asset','activity.workspaceEntry')
    AND f.retracted_rev IS NULL AND r.kind='value' AND r.data->>'kind' IN ('concept','method','archetype')
    ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
  ORDER BY f.changed_tick DESC,f.id`;

const ledgerBank = (excludeHeld: boolean) => `WITH ${ledgerEdges},
  question_assets AS MATERIALIZED (
    SELECT f.id, f.current_rev,
      CASE WHEN jsonb_typeof(r.data->'basis')='array' THEN r.data->'basis' ELSE '[]'::jsonb END AS basis
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type='content.asset' AND f.retracted_rev IS NULL AND r.kind='value'
      AND r.data->>'kind'='question' AND ${NOT_TOMBSTONED}
  ),
  addresses AS (
    SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type='content.asset' AND f.retracted_rev IS NULL AND r.kind='value'
      AND r.data->>'kind' IN ('question','archetype') AND ${NOT_TOMBSTONED}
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
  WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.type=ANY($2::text[])
    ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
  ORDER BY f.changed_tick DESC,f.id`;

const ledgerSelected = (excludeHeld: boolean) => `WITH ${ledgerEdges},
  addresses AS (
    SELECT unnest($3::text[]) AS id
    UNION SELECT e.edge_id FROM edges e WHERE e.relation='targets_concept' AND e.from_id=ANY($3::text[])
    UNION SELECT e.to_id FROM edges e WHERE e.relation='targets_concept' AND e.from_id=ANY($3::text[])
  )
  SELECT f.id FROM addresses a
  JOIN facts f ON f.learner_id=$1 AND f.id=a.id
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.type=ANY($2::text[])
    ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
  ORDER BY f.changed_tick DESC,f.id`;

const ledgerBasisLinks = `basis_links AS MATERIALIZED (
  SELECT f.id AS from_id, ${anchorTarget('b.elem')} AS to_id
  FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(r.data->'basis')='array' THEN r.data->'basis' ELSE '[]'::jsonb END
  ) b(elem)
  WHERE f.learner_id=$1
    AND f.type IN ('content.asset','activity.workspaceEntry','content.textbookPage','capture.source')
    AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
    AND ${anchorTarget('b.elem')} ~ ${ULID_SQL}
  UNION ALL
  SELECT f.id AS from_id, ${anchorTarget("blk.elem->'body'->'target'")} AS to_id
  FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(r.data->'blocks')='array' THEN r.data->'blocks' ELSE '[]'::jsonb END
  ) blk(elem)
  WHERE f.learner_id=$1
    AND f.type IN ('content.asset','activity.workspaceEntry','content.textbookPage','capture.source')
    AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
    AND blk.elem->'body'->>'kind'='reference' AND ${anchorTarget("blk.elem->'body'->'target'")} ~ ${ULID_SQL}
)`;

const ledgerShelf = (excludeHeld: boolean) => `WITH ${ledgerEdges}, ${ledgerBasisLinks},
  hop1_e AS MATERIALIZED (
    SELECT edge_id,from_id,to_id FROM edges WHERE from_id=ANY($3::text[]) OR to_id=ANY($3::text[])
  ),
  hop1_b AS MATERIALIZED (
    SELECT from_id,to_id FROM basis_links WHERE from_id=ANY($3::text[]) OR to_id=ANY($3::text[])
  ),
  hop1_nodes AS MATERIALIZED (
    SELECT unnest($3::text[]) AS id
    UNION SELECT edge_id FROM hop1_e UNION SELECT from_id FROM hop1_e UNION SELECT to_id FROM hop1_e
    UNION SELECT from_id FROM hop1_b UNION SELECT to_id FROM hop1_b
  ),
  hop1_concepts AS MATERIALIZED (
    SELECT f.id FROM hop1_nodes n JOIN facts f ON f.learner_id=$1 AND f.id=n.id
    JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.type IN ('content.asset','activity.workspaceEntry') AND f.retracted_rev IS NULL
      AND r.kind='value' AND r.data->>'kind'='concept' AND ${NOT_TOMBSTONED}
  ),
  addresses AS (
    SELECT id FROM hop1_nodes
    UNION SELECT e.edge_id FROM edges e JOIN hop1_concepts c ON c.id=e.from_id OR c.id=e.to_id
    UNION SELECT e.from_id FROM edges e JOIN hop1_concepts c ON c.id=e.from_id OR c.id=e.to_id
    UNION SELECT e.to_id FROM edges e JOIN hop1_concepts c ON c.id=e.from_id OR c.id=e.to_id
    UNION SELECT b.from_id FROM basis_links b JOIN hop1_concepts c ON c.id=b.from_id OR c.id=b.to_id
    UNION SELECT b.to_id FROM basis_links b JOIN hop1_concepts c ON c.id=b.from_id OR c.id=b.to_id
  )
  SELECT f.id FROM addresses a
  JOIN facts f ON f.learner_id=$1 AND f.id=a.id
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.type=ANY($2::text[])
    ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
  ORDER BY f.changed_tick DESC,f.id`;

const ledgerConceptSubgraph = (
  seedCte: string, relFilter: string, includeQuestionChapters: boolean, excludeHeld: boolean,
) => `WITH ${ledgerEdges}, ${seedCte},
  neighbors AS MATERIALIZED (
    SELECT e.edge_id,e.from_id,e.to_id FROM edges e JOIN seed_concepts c ON c.id=e.from_id OR c.id=e.to_id
    WHERE TRUE ${relFilter}
  ),
  linked_nodes AS MATERIALIZED (
    SELECT id FROM seed_concepts UNION SELECT from_id FROM neighbors UNION SELECT to_id FROM neighbors
  ),
  linked_questions AS MATERIALIZED (
    SELECT f.id FROM linked_nodes n JOIN facts f ON f.learner_id=$1 AND f.id=n.id
    JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.type IN ('content.asset','activity.workspaceEntry') AND f.retracted_rev IS NULL
      AND r.kind='value' AND r.data->>'kind'='question' AND ${NOT_TOMBSTONED}
  ),
  ${includeQuestionChapters ? `q_chapters AS MATERIALIZED (
    SELECT e.edge_id,e.to_id FROM edges e JOIN linked_questions q ON q.id=e.from_id
    WHERE e.relation='maps_to_chapter'
  ),` : ''}
  seed_arr AS (SELECT coalesce(array_agg(id),ARRAY[]::text[]) AS cids FROM seed_concepts),
  q_arr AS (SELECT coalesce(array_agg(id),ARRAY[]::text[]) AS qids FROM linked_questions),
  attempts AS MATERIALIZED (
    SELECT f.id, r.data->>'paperId' AS paper_id FROM facts f
    JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    CROSS JOIN seed_arr CROSS JOIN q_arr
    WHERE f.learner_id=$1 AND f.type='activity.workbookAttempt' AND f.retracted_rev IS NULL
      AND r.kind='value' AND ${NOT_TOMBSTONED}
      AND (jsonb_path_query_array(coalesce(r.data->'paper',r.data),'$.questions[*].conceptIds[*]') ?| seed_arr.cids
        OR jsonb_path_query_array(coalesce(r.data->'paper',r.data),
             '$.assessmentRelease.items[*].criteria[*].kcLinks[*].kcId') ?| seed_arr.cids
        OR jsonb_path_query_array(coalesce(r.data->'paper',r.data),'$.questions[*].sourceQuestionRef.id') ?| q_arr.qids
        OR r.data->>'paperId' IN (
          SELECT p.id FROM facts p
          JOIN fact_revs pr ON (pr.learner_id,pr.fact_id,pr.rev)=(p.learner_id,p.id,p.current_rev)
          WHERE p.learner_id=$1 AND p.type='activity.workbookPaper' AND p.retracted_rev IS NULL
            AND pr.kind='value' AND NOT EXISTS (
              SELECT FROM tombstones t WHERE t.learner_id=p.learner_id AND t.kind='fact' AND t.id=p.id)
            AND (jsonb_path_query_array(pr.data,'$.questions[*].conceptIds[*]') ?| seed_arr.cids
              OR jsonb_path_query_array(pr.data,
                   '$.assessmentRelease.items[*].criteria[*].kcLinks[*].kcId') ?| seed_arr.cids
              OR jsonb_path_query_array(pr.data,'$.questions[*].sourceQuestionRef.id') ?| q_arr.qids)
        ))
  ),
  appeals AS MATERIALIZED (
    SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    JOIN attempts a ON a.id=r.data->>'attemptId'
    WHERE f.learner_id=$1 AND f.type='learner.workbookAppealGrade' AND f.retracted_rev IS NULL
      AND r.kind='value' AND ${NOT_TOMBSTONED}
  ),
  addresses AS (
    SELECT id FROM linked_nodes UNION SELECT edge_id FROM neighbors
    ${includeQuestionChapters ? 'UNION SELECT edge_id FROM q_chapters UNION SELECT to_id FROM q_chapters' : ''}
    UNION SELECT id FROM attempts UNION SELECT paper_id FROM attempts WHERE paper_id IS NOT NULL
    UNION SELECT id FROM appeals
  )
  SELECT f.id FROM addresses a
  JOIN facts f ON f.learner_id=$1 AND f.id=a.id
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
  WHERE f.retracted_rev IS NULL AND r.kind='value' AND f.type=ANY($2::text[])
    ${holdClause('f.id', excludeHeld)} AND ${NOT_TOMBSTONED}
  ORDER BY f.changed_tick DESC,f.id`;

function isExtendedScope(scope: FlowDirectory): scope is ExtendedFlowScope {
  if (scope === 'planning' || scope === 'memorize' || scope === 'livingMine') return true;
  return typeof scope === 'object' && ('records' in scope || 'nearMiss' in scope || 'backtrace' in scope);
}

// Preserve changed_desc order across pages. Only reopen the current version through the live purpose/tombstone gate.
export async function readFlowDirectory(
  tx: ReadTransaction, scope: FlowDirectory, purpose: string, options: { readonly excludeHeld?: boolean } = {},
) {
  if (!purpose) return [];
  const excludeHeld = options.excludeHeld ?? true;
  if (scope === 'catalog') {
    return readObjectCatalog(tx, { types: flowFactTypes, purpose, order: 'changed_desc', excludeHeld });
  }
  if (isExtendedScope(scope)) {
    if (typeof scope === 'object' && 'records' in scope && !scope.records.length) return [];
    const allowedTypes = extendedAllowedTypes(scope, flowFactTypes);
    const covered = await catalogCovers(tx, { types: allowedTypes, purposes: [purpose] });
    const rows = covered
      ? await queryExtendedCovered(tx, scope, purpose, allowedTypes, excludeHeld)
      : await queryExtendedLedger(tx, scope, allowedTypes, excludeHeld, ledgerEdges, ledgerBasisLinks);
    return reopenOrdered(tx, rows.map(r => r.id), { purpose });
  }
  const listArg = typeof scope === 'object'
    ? ('questions' in scope ? scope.questions : 'textbookShelf' in scope ? scope.textbookShelf : scope.conceptPrimer)
    : undefined;
  if (listArg?.length === 0) return [];
  const allowedTypes: readonly string[] = scope === 'names' ? namedTypes
    : scope === 'bank' || (typeof scope === 'object' && 'questions' in scope) ? directoryTypes
    : flowFactTypes;
  const selectorCte = scope === 'names' ? namesCte
    : scope === 'bank' ? bankCte
    : scope === 'confusable' ? confusableCte
    : 'questions' in scope ? selectedCte
    : 'textbookShelf' in scope ? textbookShelfCte : conceptPrimerCte;
  const covered = await catalogCovers(tx, { types: allowedTypes, purposes: [purpose] });
  let rows: readonly { id: FactId }[];
  if (covered) {
    const params: SqlValue[] = [tx.learner, purpose, ...(listArg ? [[...listArg]] : [])];
    const typesRef = `$${params.push([...allowedTypes])}::text[]`;
    rows = await queryRows<{ id: FactId }>(tx, `
      WITH active AS (SELECT shadow_build AS build FROM learners WHERE id=$1),
        ${selectorCte}
      SELECT h.object_id AS id FROM addresses a
      JOIN active ON TRUE
      JOIN object_head h ON h.learner_id=$1 AND h.build_id=active.build AND h.object_id=a.object_id
      JOIN facts f ON (f.learner_id,f.id,f.current_rev,f.access_epoch,f.changed_tick,f.type)
                     =(h.learner_id,h.object_id,h.current_rev,h.access_epoch,h.changed_tick,h.fact_type)
      WHERE h.extractor_version=2 AND h.lifecycle IN ('indexed','gap') AND f.retracted_rev IS NULL
        AND f.purpose && ARRAY[$2,'all']::text[] AND ${NOT_TOMBSTONED}
        ${holdClause('h.object_id', excludeHeld)} AND h.kind=f.type AND h.kind=ANY(${typesRef})
      ORDER BY h.changed_tick DESC,h.object_id`, params);
  } else if (scope === 'names') {
    rows = await queryRows<{ id: FactId }>(tx, ledgerNames(excludeHeld), [tx.learner]);
  } else if (scope === 'bank') {
    rows = await queryRows<{ id: FactId }>(tx, ledgerBank(excludeHeld), [tx.learner, [...allowedTypes]]);
  } else if (scope === 'confusable') {
    const sql = ledgerConceptSubgraph(
      `conf_edges AS MATERIALIZED (SELECT edge_id,from_id,to_id FROM edges WHERE relation='confusable'),
       seed_concepts AS MATERIALIZED (SELECT from_id AS id FROM conf_edges UNION SELECT to_id FROM conf_edges)`,
      "AND e.relation IN ('confusable','targets_concept','maps_to_chapter')", true, excludeHeld,
    );
    rows = await queryRows<{ id: FactId }>(tx, sql, [tx.learner, [...allowedTypes]]);
  } else if ('questions' in scope) {
    rows = await queryRows<{ id: FactId }>(
      tx, ledgerSelected(excludeHeld), [tx.learner, [...allowedTypes], [...scope.questions]],
    );
  } else if ('textbookShelf' in scope) {
    rows = await queryRows<{ id: FactId }>(
      tx, ledgerShelf(excludeHeld), [tx.learner, [...allowedTypes], [...scope.textbookShelf]],
    );
  } else {
    const sql = ledgerConceptSubgraph('seed_concepts AS (SELECT unnest($3::text[]) AS id)', '', false, excludeHeld);
    rows = await queryRows<{ id: FactId }>(tx, sql, [tx.learner, [...allowedTypes], [...scope.conceptPrimer]]);
  }
  return reopenOrdered(tx, rows.map(r => r.id), { purpose });
}
