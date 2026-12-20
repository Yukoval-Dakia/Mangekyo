import { listLiveFactRows, type LiveFactRow } from '../commands/fact-queries.ts';
import { queryRows } from '../db/insert.ts';
import type { ReadTransaction, SqlValue } from '../db/types.ts';
import type { FactId, Tick } from '../declarations/ids.ts';
import { liveHoldTargets } from './holds.ts';

const NOT_TOMBSTONED =
  "NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)";
const LIVE_PURPOSE = `CASE WHEN f.purpose=r.purpose OR 'all'=ANY(r.purpose) THEN f.purpose
  WHEN 'all'=ANY(f.purpose) THEN r.purpose
  ELSE ARRAY(SELECT p FROM unnest(f.purpose) p WHERE p=ANY(r.purpose)) END`;
const SUBKIND_TYPES = new Set(['content.asset', 'activity.workspaceEntry', 'content.knowledgeEdge']);

export type CatalogOrder = 'id' | 'id_desc' | 'changed_desc' | 'created_desc' | 'created_desc_id_desc';
export type CatalogHeadRow = Readonly<{
  id: FactId; type: string; subkind: string; currentRev: number;
  accessEpoch: Tick; sticky: boolean; createdTick: Tick; changedTick: Tick;
}>;
export type ObjectCatalogQuery = Readonly<{
  types?: readonly string[];
  subkinds?: readonly string[];
  sticky?: boolean;
  purpose?: string;
  purposes?: readonly string[];
  jsonField?: readonly [string | readonly [string, ...string[]], string];
  afterChangedTick?: Tick;
  beforeChangedTick?: Tick;
  beforeId?: FactId;
  order?: CatalogOrder;
  limit?: number;
  excludeHeld?: boolean;
}>;
export type CatalogCursor = Readonly<{ id: FactId; tick: Tick }>;

function resolvePurposes(q: { purpose?: string; purposes?: readonly string[] }): readonly string[] | null | undefined {
  const list = q.purpose === undefined ? q.purposes : [q.purpose];
  if (list === undefined) return undefined;
  return !list.length || list.some(p => !p) ? null : [...list, 'all'];
}

export async function catalogCovers(
  tx: ReadTransaction,
  opts: { types?: readonly string[]; purposes?: readonly string[]; sticky?: boolean } = {},
) {
  const params: SqlValue[] = [tx.learner];
  const clauses = ['f.learner_id=$1', 'f.retracted_rev IS NULL', NOT_TOMBSTONED];
  if (opts.types !== undefined) {
    if (!opts.types.length) return true;
    clauses.push(`f.type=ANY($${params.push([...opts.types])}::text[])`);
  }
  if (opts.purposes !== undefined) {
    if (!opts.purposes.length || opts.purposes.some(p => !p)) return true;
    clauses.push(`f.purpose && $${params.push([...opts.purposes, 'all'])}::text[]`);
  }
  if (opts.sticky !== undefined) clauses.push(`f.sticky=$${params.push(opts.sticky)}`);
  const rows = await queryRows<{ missing: boolean }>(tx, `
    SELECT EXISTS (
      SELECT FROM facts f JOIN learners l ON l.id=f.learner_id
      LEFT JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev,h.access_epoch)
        =(f.learner_id,l.shadow_build,f.id,f.current_rev,f.access_epoch)
      WHERE ${clauses.join(' AND ')}
        AND (h.lifecycle IS DISTINCT FROM 'indexed' OR h.extractor_version<>2
             OR h.changed_tick IS DISTINCT FROM f.changed_tick
             OR h.sticky IS DISTINCT FROM f.sticky)
    ) AS missing`, params);
  return rows[0]?.missing === false;
}

export async function reopenOrdered(
  tx: ReadTransaction,
  ids: readonly FactId[],
  filter: { purpose?: string; purposes?: readonly string[] } = {},
): Promise<readonly LiveFactRow[]> {
  if (!ids.length) return [];
  const unique: FactId[] = [];
  const seen = new Set<FactId>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const byId = new Map<FactId, LiveFactRow>();
  const scope = filter.purpose !== undefined
    ? { purpose: filter.purpose }
    : filter.purposes !== undefined ? { purposes: filter.purposes } : {};
  for (let i = 0; i < unique.length; i += 2048) {
    const batch = unique.slice(i, i + 2048);
    for (const row of await listLiveFactRows(tx, { ids: batch, ...scope })) byId.set(row.id, row);
  }
  return unique.flatMap(id => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

function orderSql(order: CatalogOrder, prefix: 'h' | 'f') {
  const idCol = prefix === 'h' ? 'h.object_id' : 'f.id';
  if (order === 'id') return idCol;
  if (order === 'id_desc') return `${idCol} DESC`;
  if (order === 'created_desc') return `${prefix}.created_tick DESC,${idCol}`;
  if (order === 'created_desc_id_desc') return `${prefix}.created_tick DESC,${idCol} DESC`;
  return `${prefix}.changed_tick DESC,${idCol}`;
}

function cursorClause(order: CatalogOrder, prefix: 'h' | 'f', cursor: CatalogCursor, params: SqlValue[]) {
  const idCol = prefix === 'h' ? 'h.object_id' : 'f.id';
  const idRef = `$${params.push(cursor.id)}`;
  if (order === 'id') return `${idCol}>${idRef}`;
  if (order === 'id_desc') return `${idCol}<${idRef}`;
  const tickCol = order === 'changed_desc' ? `${prefix}.changed_tick` : `${prefix}.created_tick`;
  const tickRef = `$${params.push(cursor.tick)}::bigint`;
  const idCmp = order === 'created_desc_id_desc' ? '<' : '>';
  return `(${tickCol}<${tickRef} OR (${tickCol}=${tickRef} AND ${idCol}${idCmp}${idRef}))`;
}

function jsonFieldClause(
  field: NonNullable<ObjectCatalogQuery['jsonField']>, params: SqlValue[],
) {
  const [key, value] = field;
  const expr = typeof key === 'string'
    ? `r.data->>$${params.push(key)}`
    : `r.data#>>$${params.push([...key])}::text[]`;
  return `${expr}=$${params.push(value)}`;
}

const LIVE_FACT_COLS = `f.id, f.type, f.current_rev::int AS "currentRev", f.access_epoch::text AS "accessEpoch",
  ${LIVE_PURPOSE} AS purpose, f.created_tick::text AS "createdTick", f.changed_tick::text AS "changedTick", r.data`;

function queryCatalog(
  tx: ReadTransaction, q: ObjectCatalogQuery, mode: 'head', cursor?: CatalogCursor,
): Promise<readonly CatalogHeadRow[]>;
function queryCatalog(
  tx: ReadTransaction, q: ObjectCatalogQuery, mode: 'row', cursor?: CatalogCursor,
): Promise<readonly LiveFactRow[]>;
async function queryCatalog<T extends CatalogHeadRow | LiveFactRow>(
  tx: ReadTransaction, q: ObjectCatalogQuery, mode: 'head' | 'row', cursor?: CatalogCursor,
): Promise<readonly T[]> {
  if (q.types && !q.types.length) return [];
  if (q.subkinds && !q.subkinds.length) return [];
  if (q.jsonField && Array.isArray(q.jsonField[0]) && !q.jsonField[0].length) return [];
  if (q.limit !== undefined && (!Number.isFinite(q.limit) || q.limit <= 0)) return [];
  const purposes = resolvePurposes(q);
  if (purposes === null) return [];
  const order = q.order ?? 'changed_desc';
  const useSubkindCol = !q.subkinds || (Boolean(q.types?.length) && q.types!.every(t => SUBKIND_TYPES.has(t)));
  const rawPurposes = q.purpose !== undefined ? [q.purpose] : q.purposes;
  const needCatalog = mode === 'head' || q.subkinds !== undefined || q.sticky !== undefined;
  const covered = needCatalog && useSubkindCol && await catalogCovers(tx, {
    ...(q.types && { types: q.types }),
    ...(rawPurposes && { purposes: rawPurposes }),
    ...(q.sticky !== undefined && { sticky: q.sticky }),
  });
  const params: SqlValue[] = [tx.learner];
  const limitSql = q.limit === undefined ? '' : ` LIMIT $${params.push(Math.floor(q.limit))}`;
  if (covered) {
    const clauses = [
      'h.learner_id=$1', 'h.extractor_version=2', "h.lifecycle='indexed'", 'f.retracted_rev IS NULL', NOT_TOMBSTONED,
    ];
    if (q.types) clauses.push(`h.kind=ANY($${params.push([...q.types])}::text[])`);
    if (q.subkinds) clauses.push(`h.subkind=ANY($${params.push([...q.subkinds])}::text[])`);
    if (q.sticky !== undefined) clauses.push(`h.sticky=$${params.push(q.sticky)}`);
    if (q.afterChangedTick !== undefined) clauses.push(`h.changed_tick>$${params.push(q.afterChangedTick)}::bigint`);
    if (q.beforeChangedTick !== undefined) clauses.push(`h.changed_tick<$${params.push(q.beforeChangedTick)}::bigint`);
    if (q.beforeId !== undefined) clauses.push(`h.object_id<$${params.push(q.beforeId)}`);
    const joinRev = mode === 'row' || Boolean(q.jsonField);
    if (q.jsonField) clauses.push("r.kind='value'", jsonFieldClause(q.jsonField, params));
    if (purposes) {
      const pRef = `$${params.push([...purposes])}::text[]`;
      clauses.push(`f.purpose && ${pRef}`);
      if (joinRev) {
        clauses.push("r.kind='value'", `(${LIVE_PURPOSE}) && ${pRef}`);
      } else {
        clauses.push(`EXISTS (SELECT 1 FROM fact_revs r
          WHERE (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
            AND r.kind='value' AND (${LIVE_PURPOSE}) && ${pRef})`);
      }
    }
    if (q.excludeHeld) clauses.push(`NOT (ARRAY[h.object_id] && ${liveHoldTargets})`);
    if (cursor) clauses.push(cursorClause(order, 'h', cursor, params));
    const revJoinSql = joinRev
      ? 'JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)' : '';
    const selectCols = mode === 'row' ? LIVE_FACT_COLS : `
      h.object_id AS id, h.kind AS type, h.subkind, h.current_rev::int AS "currentRev",
      h.access_epoch::text AS "accessEpoch", h.sticky, h.created_tick::text AS "createdTick",
      h.changed_tick::text AS "changedTick"`;
    return queryRows<T>(tx, `
      SELECT ${selectCols}
      FROM learners l
      JOIN object_head h ON h.learner_id=l.id AND h.build_id=l.shadow_build
      JOIN facts f ON (f.learner_id,f.id,f.current_rev,f.access_epoch,f.changed_tick,f.type,f.sticky)
                     =(h.learner_id,h.object_id,h.current_rev,h.access_epoch,h.changed_tick,h.fact_type,h.sticky)
      ${revJoinSql}
      WHERE l.id=$1 AND ${clauses.join(' AND ')}
      ORDER BY ${orderSql(order, 'h')}${limitSql}`, params);
  }
  const clauses = ['f.learner_id=$1', 'f.retracted_rev IS NULL', NOT_TOMBSTONED];
  if (q.types) clauses.push(`f.type=ANY($${params.push([...q.types])}::text[])`);
  if (q.subkinds) clauses.push(`r.kind='value'`, `r.data->>'kind'=ANY($${params.push([...q.subkinds])}::text[])`);
  if (q.sticky !== undefined) clauses.push(`f.sticky=$${params.push(q.sticky)}`);
  if (q.afterChangedTick !== undefined) clauses.push(`f.changed_tick>$${params.push(q.afterChangedTick)}::bigint`);
  if (q.beforeChangedTick !== undefined) clauses.push(`f.changed_tick<$${params.push(q.beforeChangedTick)}::bigint`);
  if (q.beforeId !== undefined) clauses.push(`f.id<$${params.push(q.beforeId)}`);
  if (q.jsonField) clauses.push("r.kind='value'", jsonFieldClause(q.jsonField, params));
  if (purposes) clauses.push("r.kind='value'", `(${LIVE_PURPOSE}) && $${params.push([...purposes])}::text[]`);
  if (q.excludeHeld) clauses.push(`NOT (ARRAY[f.id] && ${liveHoldTargets})`);
  if (cursor) clauses.push(cursorClause(order, 'f', cursor, params));
  const selectCols = mode === 'row' ? LIVE_FACT_COLS : `
    f.id, f.type,
    CASE WHEN f.type IN ('content.asset','activity.workspaceEntry','content.knowledgeEdge')
      AND jsonb_typeof(r.data->'kind')='string' THEN r.data->>'kind' ELSE f.type END AS subkind,
    f.current_rev::int AS "currentRev", f.access_epoch::text AS "accessEpoch", f.sticky,
    f.created_tick::text AS "createdTick", f.changed_tick::text AS "changedTick"`;
  return queryRows<T>(tx, `
    SELECT ${selectCols}
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE ${clauses.join(' AND ')}
    ORDER BY ${orderSql(order, 'f')}${limitSql}`, params);
}

export const listObjectCatalogHeads = (tx: ReadTransaction, query: ObjectCatalogQuery) =>
  queryCatalog(tx, query, 'head');

export async function countCatalogSubkinds(
  tx: ReadTransaction, type: string, subkinds: readonly string[], purpose: string,
): Promise<Readonly<Record<string, number>>> {
  const counts: Record<string, number> = Object.fromEntries(subkinds.map(k => [k, 0]));
  if (!subkinds.length || !purpose) return counts;
  const purposes = [purpose, 'all'];
  const useSubkindCol = SUBKIND_TYPES.has(type);
  const covered = useSubkindCol && await catalogCovers(tx, { types: [type], purposes: [purpose] });
  const rows = covered
    ? await queryRows<{ subkind: string; count: number }>(tx, `
        SELECT h.subkind, count(*)::int AS count
        FROM learners l
        JOIN object_head h ON h.learner_id=l.id AND h.build_id=l.shadow_build
        JOIN facts f ON (f.learner_id,f.id,f.current_rev,f.access_epoch,f.changed_tick,f.type)
                       =(h.learner_id,h.object_id,h.current_rev,h.access_epoch,h.changed_tick,h.fact_type)
        WHERE l.id=$1 AND h.kind=$2 AND h.subkind=ANY($3::text[])
          AND h.extractor_version=2 AND h.lifecycle='indexed'
          AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED} AND f.purpose && $4::text[]
          AND EXISTS (SELECT 1 FROM fact_revs r
            WHERE (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
              AND r.kind='value' AND (${LIVE_PURPOSE}) && $4::text[])
        GROUP BY h.subkind`, [tx.learner, type, [...subkinds], purposes])
    : await queryRows<{ subkind: string; count: number }>(tx, `
        SELECT r.data->>'kind' AS subkind, count(*)::int AS count
        FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED}
          AND r.kind='value' AND (${LIVE_PURPOSE}) && $4::text[] AND r.data->>'kind'=ANY($3::text[])
        GROUP BY r.data->>'kind'`, [tx.learner, type, [...subkinds], purposes]);
  for (const row of rows) if (Object.hasOwn(counts, row.subkind)) counts[row.subkind] = row.count;
  return counts;
}

export const readObjectCatalog = (tx: ReadTransaction, query: ObjectCatalogQuery): Promise<readonly LiveFactRow[]> =>
  queryCatalog(tx, query, 'row');

export async function* iterateObjectCatalog(
  tx: ReadTransaction,
  query: Omit<ObjectCatalogQuery, 'limit'> & Readonly<{ pageSize?: number; cursor?: CatalogCursor }>,
): AsyncGenerator<LiveFactRow> {
  const size = Math.max(1, Math.min(256, Math.floor(query.pageSize ?? 32)));
  const order = query.order ?? 'changed_desc';
  let cursor: CatalogCursor | undefined = query.cursor;
  for (;;) {
    const rows = await queryCatalog(tx, { ...query, order, limit: size }, 'row', cursor);
    if (!rows.length) return;
    for (const row of rows) yield row;
    if (rows.length < size) return;
    const last = rows.at(-1)!;
    cursor = { id: last.id, tick: order === 'changed_desc' ? last.changedTick : last.createdTick };
  }
}

export async function readActiveMemoryHoldTargets(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  if (await catalogCovers(tx, { types: ['companion.memoryHold'] })) {
    const rows = await queryRows<{ target: string }>(tx, `
      SELECT r.data->>'target' AS target
      FROM learners l
      JOIN object_head h ON h.learner_id=l.id AND h.build_id=l.shadow_build
      JOIN facts f ON (f.learner_id,f.id,f.current_rev,f.access_epoch,f.changed_tick,f.type)
                     =(h.learner_id,h.object_id,h.current_rev,h.access_epoch,h.changed_tick,h.fact_type)
      JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE l.id=$1 AND h.kind='companion.memoryHold' AND h.extractor_version=2 AND h.lifecycle='indexed'
        AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED}
        AND r.kind='value' AND r.data->>'held'='true' AND jsonb_typeof(r.data->'target')='string'`, [tx.learner]);
    return new Set(rows.map(r => r.target));
  }
  const rows = await queryRows<{ target: string }>(
    tx, `SELECT target FROM unnest(${liveHoldTargets}) AS t(target) WHERE target IS NOT NULL`, [tx.learner],
  );
  return new Set(rows.map(r => r.target));
}

export async function readInteractiveCheckEvidence(
  tx: ReadTransaction, turnIds: readonly string[], purpose: string,
): Promise<readonly LiveFactRow[]> {
  if (!turnIds.length || !purpose) return [];
  const purposes = [purpose, 'all'];
  const covered = await catalogCovers(tx, { types: ['activity.interactiveCheck'], purposes: [purpose] });
  const rows = covered
    ? await queryRows<{ id: FactId }>(tx, `
        SELECT id FROM (
          SELECT DISTINCT v.source_id AS id, h.created_tick
          FROM learners l
          JOIN evidence_event v ON v.learner_id=l.id AND v.build_id=l.shadow_build
          JOIN object_head h ON (h.learner_id,h.build_id,h.object_id,h.current_rev,h.access_epoch)
                               =(v.learner_id,v.build_id,v.source_id,v.source_rev,v.source_epoch)
          JOIN facts f ON (f.learner_id,f.id,f.current_rev,f.access_epoch,f.changed_tick,f.type)
                         =(h.learner_id,h.object_id,h.current_rev,h.access_epoch,h.changed_tick,h.fact_type)
          WHERE l.id=$1 AND v.event_kind='interactive' AND v.extractor_version=2
            AND v.activity_id=ANY($2::text[])
            AND h.kind='activity.interactiveCheck' AND h.extractor_version=2 AND h.lifecycle='indexed'
            AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED} AND f.purpose && $3::text[]
        ) matched ORDER BY created_tick DESC,id`, [tx.learner, [...turnIds], purposes])
    : await queryRows<{ id: FactId }>(tx, `
        SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        WHERE f.learner_id=$1 AND f.type='activity.interactiveCheck' AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED}
          AND r.kind='value' AND (${LIVE_PURPOSE}) && $3::text[]
          AND (r.data->>'turnId'=ANY($2::text[]) OR (r.data->>'turnId' IS NULL AND f.id=ANY($2::text[])))
        ORDER BY f.created_tick DESC,f.id`, [tx.learner, [...turnIds], purposes]);
  return reopenOrdered(tx, rows.map(r => r.id), { purpose });
}

export async function readSupersedingFacts(
  tx: ReadTransaction, query: Readonly<{ types: readonly string[]; targets: readonly string[] }>,
): Promise<readonly LiveFactRow[]> {
  if (!query.types.length || !query.targets.length) return [];
  const targets = [...new Set(query.targets)];
  return queryRows<LiveFactRow>(tx, `
    SELECT ${LIVE_FACT_COLS}
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type=ANY($2::text[]) AND f.retracted_rev IS NULL AND ${NOT_TOMBSTONED}
      AND r.kind='value'
      AND (r.data->'supersedes'->>'id'=ANY($3::text[])
           OR r.data->'belief'->'supersedes'->>'id'=ANY($3::text[]))
    ORDER BY f.id`, [tx.learner, [...query.types], targets]);
}
