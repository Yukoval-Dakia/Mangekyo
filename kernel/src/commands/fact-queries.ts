import { buildWhere, type MaybeLearnerQuery, queryOne, queryRows, requireLearner } from '../db/insert.ts';
import type { DbQuery, DbTransaction, ReadTransaction, SqlValue } from '../db/types.ts';
import type { CommandId, FactId, LearnerId, Revision, Tick } from '../declarations/ids.ts';
import { learningKind } from '../retrieval-learning.ts';
import { listEffectRows } from '../work/work-queries.ts';

const FACT_REV_JOIN = 'FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)';
const IS_TOMBSTONED = "EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)";
const NOT_TOMBSTONED = `NOT ${IS_TOMBSTONED}`;
const FACT_BASE_COLS = `f.id, f.type, f.current_rev::int AS "currentRev", f.access_epoch::text AS "accessEpoch",
  f.created_tick::text AS "createdTick", f.changed_tick::text AS "changedTick", r.data`;
const LIVE_PURPOSE = `CASE WHEN f.purpose=r.purpose OR 'all'=ANY(r.purpose) THEN f.purpose
  WHEN 'all'=ANY(f.purpose) THEN r.purpose ELSE ARRAY(SELECT p FROM unnest(f.purpose) p WHERE p=ANY(r.purpose)) END`;
const SCHEMA_RE = /^[a-z][a-z0-9_]{0,62}$/;
const SEARCH_DOC = `concat_ws(' ', r.data->>'title', r.data->>'body', r.data->>'text', r.data->>'markdown',
  r.data->>'note', r.data#>>'{anchor,quote}', r.data->>'topic', r.data->'scope',
  r.data#>>'{paper,title}', r.data#>>'{extraction,text}', r.data->'tags',
  r.data->>'head', r.data->>'word', r.data->>'key', r.data->>'sentence', r.data#>>'{handout,title}',
  jsonb_path_query_array(r.data, '$.questions[*].prompt'), jsonb_path_query_array(r.data, '$.paper.questions[*].prompt'))`;
const factOrderSql = {
  id: 'f.id', created_desc: 'f.created_tick DESC, f.id',
  created_desc_id_desc: 'f.created_tick DESC, f.id DESC', changed_desc: 'f.changed_tick DESC, f.id',
} as const;

export type ActiveFactsQuery = Readonly<{
  types: readonly string[]; purpose: string; afterId?: FactId; limit?: number; kinds?: readonly string[];
  workbookTargets?: { concepts: readonly FactId[]; questions: readonly FactId[] };
  correctionAttempts?: readonly FactId[];
}>;
export type LiveFactRow = Readonly<{
  id: FactId; type: string; currentRev: number; accessEpoch: Tick;
  purpose: readonly string[]; createdTick: Tick; changedTick: Tick; data: unknown;
}>;
export type JsonFilterClause =
  | { readonly field: string; readonly op: 'eq'; readonly value: string }
  | { readonly field: string | readonly [string, ...string[]]; readonly op: 'in';
      readonly values: readonly string[] }
  | { readonly field: string; readonly op: 'inOrMissing'; readonly values: readonly string[] };
export type LiveFactRowsQuery = Pick<FactIdsQuery, 'purpose' | 'jsonField' | 'order' | 'limit'> & Readonly<{
  types?: readonly string[]; ids?: readonly string[]; purposes?: readonly string[];
  stickyOnly?: boolean; jsonClauses?: readonly JsonFilterClause[];
}>;
export type FactsWithRevsQuery = LiveFactRowsQuery & Readonly<{
  learnerId?: string; includeRetracted?: boolean;
  includeTombstoned?: boolean; afterChangedTick?: Tick; includeAnyLearnerRev?: boolean;
}>;
export type FactRevHistoryQuery = Readonly<{
  learnerId?: string; factIds?: readonly string[]; types?: readonly string[]; commandIds?: readonly string[];
  rev?: number; revs?: readonly number[]; kind?: 'value' | 'retraction'; author?: string;
  minTick?: Tick; order?: 'rev_asc' | 'rev_desc' | 'tick_desc'; limit?: number;
}>;
export type CommandsLogQuery = Readonly<{
  learnerId?: string; types?: readonly string[]; ids?: readonly string[]; states?: readonly string[];
  sinceTick?: Tick; order?: 'tick_asc' | 'tick_desc'; limit?: number;
}>;
export type FactIdsQuery<Value extends string | readonly string[] = string> = Readonly<{
  types: readonly string[]; purpose?: string; includeRetracted?: boolean;
  jsonField?: readonly [string | readonly [string, ...string[]], Value];
  matchHistoricalRevisions?: boolean; order?: keyof typeof factOrderSql; limit?: number;
}>;
export type FactStatusRow = Readonly<{
  id: FactId; type: string; currentRev: number; retractedRev: number | null; accessEpoch: Tick;
}>;
export type FactCommandBirthQuery = Readonly<{
  rev?: number; factType?: string; commandId?: CommandId; commandTypes?: readonly string[]; author?: string;
}>;
export type FactCommandBirthRow = Readonly<{
  rev: number; priorRev: number | null; author: string; data: unknown;
  commandId: CommandId; commandType: string; commandInput: unknown;
}>;
export type FactRevisionProvenance = Readonly<{ id: FactId; rev: Revision; author: string; tick: Tick }>;
export type EffectiveDerivationQuery = Readonly<{ slotType: string; slotKey: string; id?: string; requireCurrent?: boolean }>;
export type EffectiveDerivationRow = Readonly<{ id: string; value: unknown; manifest: unknown }>;
export type SlotDerivationQuery = Readonly<{
  learnerId?: string; slotTypes?: readonly string[]; slotKey?: string; slotKeys?: readonly string[]; id?: string;
  derivers?: readonly string[]; deriverPrefix?: string; lifecycles?: readonly string[]; isShadow?: boolean;
  currentOnly?: boolean; lastOnly?: boolean; onlyLive?: boolean; afterEffectiveTick?: Tick;
  order?: 'effective_asc' | 'effective_desc' | 'slot_key'; limit?: number;
}>;
export type SlotStateQuery = Readonly<{
  slotTypes?: readonly string[]; slotKey?: string; slotKeys?: readonly string[]; slotKeyPrefix?: string;
  onlyEffective?: boolean; order?: 'changed_desc' | 'slot_key'; limit?: number;
}>;
export type LexicalFactsSearchQuery = Readonly<{
  types: readonly string[]; query?: string; purpose?: string; excludedIds?: readonly string[];
  excludeTypeIds?: Readonly<{ type: string; ids: readonly string[] }>;
  entryKindFilter?: Readonly<{ type: string; kinds: readonly string[] }>;
  kindFilter?: Readonly<{ types: readonly string[]; kind: string }>;
  tags?: readonly string[]; related?: Readonly<{ id: string; outgoingIds: readonly string[] }>;
  since?: Readonly<{ iso: string; before?: string; attemptType: string; paperType: string }>;
  cursor?: Readonly<{ tick: string; id: string }>; includeOriginAuthor?: boolean;
  order?: 'relevance' | 'created_desc'; limit: number; offset?: number;
}>;
export type CompletedEffectsQuery = Readonly<{ ownerKind: string; ownerId: string; label: string }>;
export type SlotFailure = Readonly<{ status: 'blocked' | 'failed' | 'unknown' | 'unavailable';
  code?: string; message?: string; reason?: string }>;
export type CurrentSlotQuery = Readonly<{
  factType: string; slotType: string; keyField?: string; keyValue?: string; newestFirst?: boolean; limit?: number;
}>;
export type CurrentSlotFactRow = Readonly<{
  id: FactId; value: unknown; derivationId: string | null; manifest: unknown;
  settled: boolean; error: Readonly<{ status: 'failed' | 'unknown'; message: string; code?: string }> | null;
}>;

// A missing, stale or earlier extractor always falls back to the retained revision.
const catalogKind = `coalesce((SELECT h.subkind FROM object_head h JOIN learners l
  ON (l.id,l.shadow_build)=(h.learner_id,h.build_id)
  WHERE (h.learner_id,h.object_id,h.current_rev,h.access_epoch)=(f.learner_id,f.id,f.current_rev,f.access_epoch)
    AND h.fact_type=f.type AND h.extractor_version=2 AND h.lifecycle='indexed'
    AND f.type IN ('content.asset','activity.workspaceEntry') AND h.subkind<>f.type),r.data->>'kind')`;

function buildFactWhere(learner: string, q: FactsWithRevsQuery) {
  const b = buildWhere('f.learner_id', learner, {
    any: [['f.type', q.types], ['f.id', q.ids]],
    cmp: [['f.changed_tick', '>', q.afterChangedTick, 'bigint']],
    raw: [!q.includeRetracted && 'f.retracted_rev IS NULL', !q.includeTombstoned && NOT_TOMBSTONED, q.stickyOnly && 'f.sticky=TRUE'],
  });
  if (!b) return null;
  if (q.jsonField) {
    const [key, value] = q.jsonField;
    const field = key === 'kind' ? catalogKind
      : typeof key === 'string' ? `r.data->>$${b.params.push(key)}` : `r.data#>>$${b.params.push(key)}::text[]`;
    b.where.push(`${field}=$${b.params.push(value)}`);
  }
  for (const clause of q.jsonClauses ?? []) {
    if (clause.op === 'in' && !clause.values.length) return null;
    const key = b.params.push(clause.field);
    const field = typeof clause.field === 'string' ? `r.data->>$${key}` : `r.data#>>$${key}::text[]`;
    if (clause.op === 'eq') {
      b.where.push(`${field}=$${b.params.push(clause.value)}`);
    } else if (clause.op === 'in') {
      b.where.push(`${field}=ANY($${b.params.push([...clause.values])}::text[])`);
    } else if (!clause.values.length) {
      b.where.push(`${field} IS NULL`);
    } else {
      b.where.push(`(${field} IS NULL OR ${field}=ANY($${b.params.push([...clause.values])}::text[]))`);
    }
  }
  const purposes = q.purpose === undefined ? q.purposes : [q.purpose];
  if (purposes && (!purposes.length || purposes.some(p => !p))) return null;
  if (purposes) b.where.push("r.kind='value'", `(${LIVE_PURPOSE}) && $${b.params.push([...purposes, 'all'])}::text[]`);
  return { tail: b.tail(factOrderSql[q.order ?? 'changed_desc'], q.limit), params: b.params };
}
// Kagami supplies addresses only. During backfill, check the frozen paper for missing or stale catalog rows.
const workbookCandidates = `AND (f.id IN (
  SELECT e.from_id FROM object_edge e JOIN learners l ON (l.id,l.shadow_build)=(e.learner_id,e.build_id)
  WHERE e.learner_id=$1 AND e.valid_to_tick IS NULL AND e.state='structural' AND (
    (e.relation='targets_concept' AND e.to_id=ANY($7::text[])) OR
    (e.relation='frozen_question' AND e.to_id=ANY($8::text[])))
  ) OR CASE WHEN NOT EXISTS (
    SELECT 1 FROM object_head h JOIN learners l ON (l.id,l.shadow_build)=(h.learner_id,h.build_id)
    WHERE (h.learner_id,h.object_id,h.current_rev,h.access_epoch)=(f.learner_id,f.id,f.current_rev,f.access_epoch)
      AND h.extractor_version=2 AND h.lifecycle='indexed'
  ) THEN EXISTS (
    SELECT 1 FROM (SELECT COALESCE(r.data->'paper',r.data) AS paper) frozen
    WHERE jsonb_path_query_array(paper,'$.questions[*].conceptIds[*]') ?| $7
       OR jsonb_path_query_array(paper,'$.assessmentRelease.items[*].criteria[*].kcLinks[*].kcId') ?| $7
       OR jsonb_path_query_array(paper,'$.questions[*].sourceQuestionRef.id') ?| $8
  ) ELSE FALSE END)`;

export const listActiveFactsByTypes = (tx: ReadTransaction, q: ActiveFactsQuery) => tx.query<{ id: FactId }>(
  `SELECT f.id ${FACT_REV_JOIN} WHERE f.learner_id=$1 AND f.type=ANY($2::text[]) AND f.retracted_rev IS NULL
     AND r.kind='value' AND f.purpose && ARRAY[$3,'all']::text[] AND r.purpose && ARRAY[$3,'all']::text[]
     AND ${NOT_TOMBSTONED} AND ($4::text IS NULL OR f.id>$4)
     AND ($6::text[] IS NULL OR ${catalogKind}=ANY($6))
     ${q.workbookTargets ? workbookCandidates :
       q.correctionAttempts ? "AND r.data#>>'{attempt,id}'=ANY($7::text[])" : ''}
     ORDER BY f.id LIMIT $5`,
  [tx.learner, q.types, q.purpose, q.afterId ?? null, q.limit ?? 100, q.kinds ?? null,
    ...q.workbookTargets ? [q.workbookTargets.concepts, q.workbookTargets.questions]
      : q.correctionAttempts ? [q.correctionAttempts] : []],
);
export async function* activeFactBatches(tx: ReadTransaction, query: Omit<ActiveFactsQuery, 'afterId' | 'limit'>) {
  const limit = 256;
  let afterId: FactId | undefined;
  for (;;) {
    const { rows } = await listActiveFactsByTypes(tx, { ...query, limit, ...(afterId && { afterId }) });
    if (rows.length) yield rows.map(row => row.id);
    if (rows.length < limit) return;
    afterId = rows[rows.length - 1]!.id;
  }
}
type LiveIdentity = Pick<LiveFactRow, 'id' | 'purpose'>;
export function listLiveFactRows(tx: ReadTransaction, q: LiveFactRowsQuery, identitiesOnly: true): Promise<readonly LiveIdentity[]>;
export function listLiveFactRows(tx: ReadTransaction, q: LiveFactRowsQuery): Promise<readonly LiveFactRow[]>;
export function listLiveFactRows(tx: ReadTransaction, q: LiveFactRowsQuery, identitiesOnly = false) {
  const built = buildFactWhere(tx.learner, { ...q, includeRetracted: false, includeTombstoned: false });
  if (!built) return Promise.resolve([]);
  const cols = identitiesOnly ? 'f.id' : FACT_BASE_COLS;
  return queryRows<LiveIdentity>(tx, `SELECT ${cols}, ${LIVE_PURPOSE} AS purpose ${FACT_REV_JOIN} ${built.tail}`, built.params);
}
/** Count only. Neither identifiers nor JSON values cross the database boundary. */
export async function countStorageOnlyFacts(tx: ReadTransaction, q: {
  type: string; timeField: string; since: string; through: string;
  parentField: string; excludedIds: readonly string[]; containsAny: readonly Record<string, unknown>[];
  resultSlot: { type: string; factField: string; verdictField: string; verdicts: readonly string[] };
  formalSlotType?: string;
}) {
  const row = await queryOne<{ count: number }>(tx,
    `SELECT count(*)::int AS count ${FACT_REV_JOIN}
     WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.kind='value' AND ${NOT_TOMBSTONED}
       AND 'storage'=ANY(${LIVE_PURPOSE}) AND NOT (${LIVE_PURPOSE} && ARRAY['teaching','all']::text[])
       AND NOT (f.id=ANY($3::text[]) OR (r.data->>($4::text))=ANY($3::text[]))
       AND (r.data->>($5::text)) BETWEEN $6 AND $7
       AND (r.data @> ANY($8::jsonb[]) OR EXISTS (
         SELECT 1 FROM slot_state s JOIN derivations d
           ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,coalesce(s.current_id,s.last_id))
         WHERE s.learner_id=f.learner_id AND s.slot_type=$9 AND d.scope_keys->>($10::text)=f.id
           AND NOT d.is_shadow AND d.selection_ended_tick IS NULL AND d.effective_tick>=d.gather_tick
           AND d.value->>($11::text)=ANY($12::text[])
           AND ((s.current_id=d.id AND d.lifecycle='effective' AND d.invalidated_tick IS NULL)
             OR (s.current_id IS NULL AND d.lifecycle='stale' AND d.error->>'reason'='fact-access-changed'
               -- A grant change archives a grade. Count it only across uninterrupted purpose changes on both facts.
               AND d.manifest->>'purpose'='storage' AND jsonb_array_length(d.manifest->'inputs')=2
               AND 2=(
                 SELECT count(DISTINCT b.id) FROM jsonb_array_elements(d.manifest->'inputs') i
                 JOIN facts b ON b.learner_id=f.learner_id AND b.id=i->>'id'
                 WHERE i->>'kind'='fact' AND i->>'mode'='following' AND b.id IN (f.id,r.data->>($4::text))
                   AND b.retracted_rev IS NULL AND 'storage'=ANY(b.purpose)
                   AND b.current_rev-(i->>'rev')::int=b.access_epoch-(i->>'accessEpoch')::bigint
                   AND NOT EXISTS (
                     SELECT 1 FROM fact_revs v WHERE v.learner_id=b.learner_id AND v.fact_id=b.id
                       AND v.rev>=(i->>'rev')::int AND (v.kind<>'value' OR NOT 'storage'=ANY(v.purpose))
                   )
               )))
       ) OR ($13::text IS NOT NULL AND EXISTS (
         SELECT 1 FROM slot_state s JOIN derivations d
           ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,coalesce(s.current_id,s.last_id))
         WHERE s.learner_id=f.learner_id AND s.slot_type=$13
           AND d.scope_keys->'submissionRef'->>'id'=f.id
           AND d.scope_keys->'releaseRef'->>'id'=r.data->>($4::text)
           AND d.scope_keys->'releaseRef'->>'rev'=r.data->'paper'->'assessmentRelease'->'releaseRef'->>'rev'
           AND (d.scope_keys->'submissionRef'->>'rev')::int<=f.current_rev
           AND NOT EXISTS (
             SELECT 1 FROM slot_state s2
             WHERE s2.learner_id=f.learner_id AND s2.slot_type=$13
               AND s2.scope_keys->'submissionRef'->>'id'=f.id
               AND s2.scope_keys->'releaseRef'=d.scope_keys->'releaseRef'
               AND (s2.scope_keys->'submissionRef'->>'rev')::int>(d.scope_keys->'submissionRef'->>'rev')::int
               AND (s2.scope_keys->'submissionRef'->>'rev')::int<=f.current_rev
               AND coalesce(s2.current_id,s2.last_id) IS NOT NULL
           )
           AND NOT d.is_shadow AND d.selection_ended_tick IS NULL AND d.effective_tick>=d.gather_tick
           AND d.value->>'kind'='value'
           AND (EXISTS (
             SELECT 1 FROM jsonb_array_elements(coalesce(d.value->'value'->'criteria','[]'::jsonb)) c
             WHERE c->>'outcome'='scored' AND (c->>'maximum')::double precision>0
               AND (c->>'earned')::double precision<(c->>'maximum')::double precision
           ) OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(coalesce(d.value->'value'->'result'->'outcomes','[]'::jsonb)) o
             WHERE o->>'verdict'=ANY($12::text[])
           ))
           AND ((s.current_id=d.id AND d.lifecycle='effective' AND d.invalidated_tick IS NULL)
             OR (s.current_id IS NULL AND d.lifecycle='stale' AND d.error->>'reason'='fact-access-changed'
               AND 2=(
                 SELECT count(DISTINCT b.id) FROM jsonb_array_elements(d.manifest->'inputs') i
                 JOIN facts b ON b.learner_id=f.learner_id AND b.id=i->>'id'
                 WHERE i->>'kind'='fact'
                   AND ((b.id=f.id AND i->>'mode'='following') OR (b.id=r.data->>($4::text) AND i->>'mode'='pinned'))
                   AND b.retracted_rev IS NULL AND (d.manifest->>'purpose')=ANY(b.purpose)
                   AND NOT EXISTS (
                     SELECT 1 FROM fact_revs base JOIN fact_revs v ON (v.learner_id,v.fact_id)=(base.learner_id,base.fact_id)
                     WHERE base.learner_id=b.learner_id AND base.fact_id=b.id AND base.rev=(i->>'rev')::int AND v.rev>=base.rev
                       AND (v.kind<>'value' OR v.data<>base.data OR NOT (d.manifest->>'purpose')=ANY(v.purpose))
                   )
               )))
       )))`,
    [tx.learner, q.type, q.excludedIds, q.parentField, q.timeField, q.since, q.through,
      q.containsAny.map(value => JSON.stringify(value)), q.resultSlot.type, q.resultSlot.factField,
      q.resultSlot.verdictField, q.resultSlot.verdicts, q.formalSlotType ?? null],
  );
  return row?.count ?? 0;
}
export function readFactsWithRevs(tx: MaybeLearnerQuery, q: FactsWithRevsQuery = {}) {
  type Row = LiveFactRow & Readonly<{
    retractedRev: number | null; sticky: boolean; author: string; tombstoned: boolean; anyLearnerRev: boolean;
  }>;
  const built = buildFactWhere(requireLearner(tx, q.learnerId), q);
  if (!built) return Promise.resolve([] as readonly Row[]);
  const anyLearner = q.includeAnyLearnerRev
    ? "EXISTS (SELECT 1 FROM fact_revs lr WHERE lr.learner_id=f.learner_id AND lr.fact_id=f.id AND lr.author='learner')" : 'false';
  return queryRows<Row>(tx, `SELECT ${FACT_BASE_COLS}, f.purpose, f.retracted_rev AS "retractedRev", f.sticky, r.author,
    ${anyLearner} AS "anyLearnerRev", ${IS_TOMBSTONED} AS tombstoned ${FACT_REV_JOIN} ${built.tail}`, built.params);
}
export function readFactRevHistory(tx: MaybeLearnerQuery, q: FactRevHistoryQuery = {}) {
  type Row = Readonly<{
    factId: FactId; factType: string; accessEpoch: Tick; rev: number; kind: string; author: string;
    purpose: readonly string[]; sticky: boolean; commandId: CommandId; tick: Tick; correctsRev: number | null; data: unknown;
  }>;
  const b = buildWhere('r.learner_id', requireLearner(tx, q.learnerId), {
    any: [['r.fact_id', q.factIds], ['f.type', q.types], ['r.command_id', q.commandIds], ['r.rev', q.revs, 'int']],
    eq: [['r.rev', q.rev], ['r.kind', q.kind], ['r.author', q.author]],
    cmp: [['r.tick', '>=', q.minTick, 'bigint']],
  });
  if (!b) return Promise.resolve([] as readonly Row[]);
  const order = q.order === 'rev_desc' ? 'r.fact_id ASC, r.rev DESC'
    : q.order === 'tick_desc' ? 'r.tick DESC, r.fact_id ASC, r.rev DESC' : 'r.fact_id ASC, r.rev ASC';
  return queryRows<Row>(tx, `SELECT r.fact_id AS "factId", f.type AS "factType", f.access_epoch::text AS "accessEpoch", r.rev, r.kind,
    r.author, r.purpose, r.sticky, r.command_id AS "commandId", r.tick::text, r.corrects_rev AS "correctsRev", r.data
    FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id) ${b.tail(order, q.limit)}`, b.params);
}
export function readCommandsLog(tx: MaybeLearnerQuery, q: CommandsLogQuery = {}) {
  type Row = Readonly<{ id: CommandId; type: string; state: string; tick: Tick | null; input: unknown; receipt: unknown }>;
  const b = buildWhere('learner_id', requireLearner(tx, q.learnerId), {
    any: [['type', q.types], ['id', q.ids], ['state', q.states]],
    cmp: [['tick', '>=', q.sinceTick, 'bigint']],
  });
  if (!b) return Promise.resolve([] as readonly Row[]);
  const order = q.order === 'tick_asc' ? 'tick ASC NULLS LAST, id ASC' : 'tick DESC NULLS LAST, id DESC';
  return queryRows<Row>(tx, `SELECT id, type, state, tick::text, input, receipt FROM commands ${b.tail(order, q.limit)}`, b.params);
}
export const readCurrentFactValues = (tx: ReadTransaction, ids: readonly FactId[]) =>
  ids.length ? queryRows<{ id: FactId; value: unknown }>(
    tx, `SELECT f.id, r.data AS value ${FACT_REV_JOIN} WHERE f.learner_id=$1 AND f.id=ANY($2::text[])`, [tx.learner, ids],
  ) : Promise.resolve([]);
export async function listFactIds(tx: ReadTransaction, q: FactIdsQuery<string | readonly string[]>): Promise<FactId[]> {
  const b = buildWhere('f.learner_id', tx.learner, { raw: [!q.includeRetracted && 'f.retracted_rev IS NULL'] })!;
  b.where.push(`f.type=ANY($${b.params.push(q.types)}::text[])`);
  const pIdx = q.purpose ? b.params.push(q.purpose) : 0;
  const from = pIdx ? FACT_REV_JOIN : 'FROM facts f';
  if (pIdx) {
    const mask = `ARRAY[$${pIdx},'all']::text[]`;
    b.where.push(`f.purpose && ${mask}`, `r.purpose && ${mask}`, NOT_TOMBSTONED);
    if (!q.includeRetracted) b.where.push("r.kind='value'");
  }
  if (q.jsonField) {
    const [k, v] = [b.params.push(q.jsonField[0]), b.params.push(q.jsonField[1])];
    const field = typeof q.jsonField[0] === 'string' ? `r.data->>$${k}` : `r.data#>>$${k}::text[]`;
    const rev = q.matchHistoricalRevisions ? '' : 'AND r.rev=f.current_rev ';
    const purp = pIdx ? `AND r.purpose && ARRAY[$${pIdx},'all']::text[] ` : '';
    const target = typeof q.jsonField[1] === 'string' ? `$${v}` : `ANY($${v}::text[])`;
    b.where.push(`EXISTS (SELECT 1 FROM fact_revs r WHERE (r.learner_id,r.fact_id)=(f.learner_id,f.id) ` +
      `${rev}${purp}AND ${field}=${target})`);
  }
  return (await queryRows<{ id: FactId }>(tx, `SELECT f.id ${from} ${b.tail(factOrderSql[q.order ?? 'id'], q.limit)}`, b.params))
    .map(r => r.id);
}
export const listFactsStatus = (tx: ReadTransaction, ids: readonly string[], type?: string): Promise<readonly FactStatusRow[]> =>
  ids.length ? queryRows<FactStatusRow>(tx, `SELECT id, type, current_rev AS "currentRev", retracted_rev AS "retractedRev",
    access_epoch::text AS "accessEpoch" FROM facts WHERE learner_id=$1 AND id=ANY($2::text[]) AND ($3::text IS NULL OR type=$3)`,
  [tx.learner, ids, type ?? null]) : Promise.resolve([]);
export async function readFactCommandBirth(
  tx: ReadTransaction, id: FactId, q: FactCommandBirthQuery = {},
): Promise<FactCommandBirthRow | undefined> {
  const row = await queryOne<FactCommandBirthRow>(tx, `SELECT r.rev, r.corrects_rev AS "priorRev", r.author, r.data,
    c.id AS "commandId", c.type AS "commandType", c.input AS "commandInput" FROM fact_revs r
    JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id) JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
    WHERE r.learner_id=$1 AND r.fact_id=$2 AND c.state='done' AND ($3::int IS NULL OR r.rev=$3) AND ($4::text IS NULL OR f.type=$4)
      AND ($5::text IS NULL OR c.id=$5) AND ($6::text[] IS NULL OR c.type=ANY($6::text[])) AND ($7::text IS NULL OR r.author=$7)
    ORDER BY r.rev LIMIT 1`,
  [tx.learner, id, q.rev ?? null, q.factType ?? null, q.commandId ?? null, q.commandTypes ?? null, q.author ?? null]);
  return row && typeof row.commandInput === 'string' ? { ...row, commandInput: JSON.parse(row.commandInput) } : row;
}
export const ensureLearnerRow = async (db: DbQuery, id: string) => {
  await db.query('INSERT INTO learners(id) VALUES($1) ON CONFLICT DO NOTHING', [id]);
};
export const readLearnerRow = (tx: MaybeLearnerQuery, id?: string) =>
  queryOne<Readonly<{ id: string; clock: Tick }>>(tx, 'SELECT id, clock::text FROM learners WHERE id=$1', [requireLearner(tx, id)]);
export async function readLearnerClock(tx: ReadTransaction): Promise<Tick> {
  const row = await readLearnerRow(tx);
  if (!row) throw new Error('Learner clock missing');
  return row.clock;
}
export const readFactOrigin = (tx: ReadTransaction, id: FactId, rev: Revision = 1 as Revision) =>
  queryOne<{ tick: Tick; author: string }>(tx,
    'SELECT tick::text AS tick, author FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=$3', [tx.learner, id, rev]);
export const readRevisionManifestTick = async (tx: ReadTransaction, id: FactId, rev: Revision = 1 as Revision) =>
  (await queryOne<{ tick: string | null }>(
    tx, "SELECT data->'manifest'->>'gatherTick' AS tick FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=$3",
    [tx.learner, id, rev],
  ))?.tick ?? undefined;
export async function listRevisionProvenance(
  tx: {
    learner: ReadTransaction['learner'];
    query<Row>(s: string, p: readonly (string | readonly string[])[]): Promise<{ rows: readonly Row[] }>;
  },
  refs: readonly { id: FactId; rev: Revision }[],
) {
  if (!refs.length) return [] as FactRevisionProvenance[];
  return (await tx.query<FactRevisionProvenance>(
    `SELECT source.fact_id AS id, source.rev, original.author, source.tick::text AS tick FROM fact_revs source
     JOIN fact_revs original ON (original.learner_id,original.fact_id,original.rev)=(source.learner_id,source.fact_id,1)
     JOIN unnest($2::text[],$3::int[]) chosen(id,rev) ON (source.fact_id,source.rev)=(chosen.id,chosen.rev) WHERE source.learner_id=$1`,
    [tx.learner, refs.map(ref => ref.id), refs.map(ref => String(ref.rev))],
  )).rows;
}
export const readSlotStatus = async <Scope = unknown>(tx: ReadTransaction, slotType: string, slotKey: string) => {
  const [row] = await listSlotStates(tx, { slotTypes: [slotType], slotKey, limit: 1 });
  return row && { lastId: row.lastId, lastError: row.lastError as { status?: string } | null, scopeKeys: row.scopeKeys as Scope };
};
export const readDerivationSlot = (tx: ReadTransaction, id: string) => queryOne<{ slotType: string; slotKey: string }>(
  tx, 'SELECT slot_type AS "slotType", slot_key AS "slotKey" FROM derivations WHERE learner_id=$1 AND id=$2', [tx.learner, id],
);
export const readEffectiveDerivation = (tx: ReadTransaction, q: EffectiveDerivationQuery) => queryOne<EffectiveDerivationRow>(
  tx, `SELECT d.id, d.value, d.manifest FROM derivations d
   WHERE d.learner_id=$1 AND d.slot_type=$2 AND d.slot_key=$3 AND ($4::text IS NULL OR d.id=$4)
     AND NOT d.is_shadow AND d.invalidated_tick IS NULL AND d.effective_tick IS NOT NULL AND d.lifecycle IN ('effective','superseded')
     AND (NOT $5::boolean OR (d.lifecycle='effective' AND EXISTS (
       SELECT 1 FROM slot_state s WHERE (s.learner_id,s.slot_type,s.slot_key,s.current_id)=(d.learner_id,d.slot_type,d.slot_key,d.id)
         AND s.last_error IS NULL)))`,
  [tx.learner, q.slotType, q.slotKey, q.id ?? null, q.requireCurrent ?? false],
);
export function readSlotDerivations(tx: MaybeLearnerQuery, q: SlotDerivationQuery = {}) {
  type Row = Readonly<{
    id: string; slotType: string; slotKey: string; deriver: string; lifecycle: string; freshness: string; isShadow: boolean;
    gatherTick: Tick; effectiveTick: Tick | null; selectionEndedTick: Tick | null; invalidatedTick: Tick | null;
    scopeKeys: unknown; slotScopeKeys: unknown; slotCurrentId: string | null; slotLastId: string | null;
    value: unknown; manifest: unknown; error: unknown;
  }>;
  const b = buildWhere('d.learner_id', requireLearner(tx, q.learnerId), {
    any: [['d.slot_type', q.slotTypes], ['d.slot_key', q.slotKeys], ['d.deriver', q.derivers], ['d.lifecycle', q.lifecycles]],
    eq: [['d.slot_key', q.slotKey], ['d.id', q.id]],
    cmp: [['d.effective_tick', '>', q.afterEffectiveTick, 'bigint']],
    raw: [
      q.isShadow !== undefined && (q.isShadow ? 'd.is_shadow' : 'NOT d.is_shadow'),
      q.onlyLive && 'NOT d.is_shadow AND d.invalidated_tick IS NULL',
    ],
  });
  if (!b) return Promise.resolve([] as readonly Row[]);
  if (q.deriverPrefix) b.where.push(`starts_with(d.deriver,$${b.params.push(q.deriverPrefix)})`);
  const slotMatch = '(d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,';
  const joinSql = q.currentOnly ? `FROM slot_state s JOIN derivations d ON ${slotMatch}s.current_id)`
    : q.lastOnly ? `FROM slot_state s JOIN derivations d ON ${slotMatch}s.last_id)`
    : 'FROM derivations d LEFT JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(d.learner_id,d.slot_type,d.slot_key)';
  const order = q.order === 'effective_asc' ? 'd.effective_tick ASC, d.id ASC'
    : q.order === 'slot_key' ? 'd.slot_key ASC' : 'd.effective_tick DESC NULLS LAST, d.id ASC';
  return queryRows<Row>(tx, `SELECT d.id, d.slot_type AS "slotType", d.slot_key AS "slotKey", d.deriver, d.lifecycle, d.freshness,
    d.is_shadow AS "isShadow", d.gather_tick::text AS "gatherTick", d.effective_tick::text AS "effectiveTick",
    d.selection_ended_tick::text AS "selectionEndedTick", d.invalidated_tick::text AS "invalidatedTick", d.scope_keys AS "scopeKeys",
    s.scope_keys AS "slotScopeKeys", s.current_id AS "slotCurrentId", s.last_id AS "slotLastId", d.value, d.manifest, d.error
    ${joinSql} ${b.tail(order, q.limit)}`, b.params);
}
export function listSlotStates(tx: ReadTransaction, q: SlotStateQuery = {}) {
  type Row = Readonly<{
    slotType: string; slotKey: string; currentId: string | null; lastId: string | null;
    pending: string; lastError: unknown; scopeKeys: unknown; changedTick: Tick;
  }>;
  const b = buildWhere('learner_id', tx.learner, {
    any: [['slot_type', q.slotTypes], ['slot_key', q.slotKeys]], eq: [['slot_key', q.slotKey]],
    raw: [q.onlyEffective && 'current_id IS NOT NULL'],
  });
  if (!b) return Promise.resolve([] as readonly Row[]);
  if (q.slotKeyPrefix !== undefined) b.where.push(`starts_with(slot_key,$${b.params.push(q.slotKeyPrefix)})`);
  const order = q.order === 'slot_key' ? 'slot_key ASC' : 'changed_tick DESC, slot_key ASC';
  return queryRows<Row>(tx, `SELECT slot_type AS "slotType", slot_key AS "slotKey", current_id AS "currentId", last_id AS "lastId",
    pending, last_error AS "lastError", scope_keys AS "scopeKeys", changed_tick::text AS "changedTick"
    FROM slot_state ${b.tail(order, q.limit)}`, b.params);
}
export async function listTombstonedIds(tx: ReadTransaction, kind: 'fact' | 'command', ids: readonly string[]) {
  if (!ids.length) return new Set<string>();
  return new Set((await queryRows<{ id: string }>(
    tx, 'SELECT id FROM tombstones WHERE learner_id=$1 AND kind=$2 AND id=ANY($3::text[])', [tx.learner, kind, ids],
  )).map(r => r.id));
}
export function listErasureRequestsRows(
  tx: MaybeLearnerQuery, opts: Readonly<{ learnerId?: string; afterGeneration?: Tick; limit?: number }> = {},
) {
  type Row = Readonly<{ requestId: string; rootId: string; expectedRev: number; generation: Tick; objectRemoved: boolean }>;
  const b = buildWhere('learner_id', requireLearner(tx, opts.learnerId), { cmp: [['generation', '>', opts.afterGeneration, 'bigint']] })!;
  return queryRows<Row>(tx, `SELECT request_id AS "requestId", root_id AS "rootId", expected_rev AS "expectedRev",
    generation::text AS generation, object_removed AS "objectRemoved"
    FROM erasure_requests ${b.tail('erasure_requests.generation DESC', opts.limit ?? 100)}`, b.params);
}
export const readLatestSchemaMigration = async (db: DbQuery) =>
  (await queryOne<{ version: number | null }>(db, 'SELECT max(version)::int AS version FROM kernel_schema_migrations'))?.version ?? null;
export const readPostgresExtensionSchema = async (tx: DbQuery, extName: string) =>
  (await queryOne<{ schema: string }>(tx, `SELECT n.nspname AS schema FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace WHERE e.extname=$1`, [extName]))?.schema ?? null;
export const hasPostgresExtension = async (tx: DbQuery, extName: string) => (await readPostgresExtensionSchema(tx, extName)) !== null;
export async function ensureDatabaseSchema(db: { query(sql: string): Promise<unknown> }, schemaName: string) {
  if (!SCHEMA_RE.test(schemaName)) throw new Error(`Invalid database schema name: ${schemaName}`);
  await db.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
}
export const hasAuditMentionBeforeTick = async (
  tx: ReadTransaction, opts: Readonly<{ needle: string; maxTick: Tick; factTypePrefix?: string; commandTypePrefix?: string }>,
) => Boolean(await queryOne(tx, `SELECT 1 FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
    WHERE r.learner_id=$1 AND starts_with(f.type,$4) AND r.tick<=$3::bigint AND r.data::text LIKE '%' || $2 || '%'
  UNION ALL SELECT 1 FROM commands WHERE learner_id=$1 AND starts_with(type,$5) AND (tick IS NULL OR tick<=$3::bigint)
    AND (input::text LIKE '%' || $2 || '%' OR receipt::text LIKE '%' || $2 || '%')
  UNION ALL SELECT 1 FROM effects WHERE learner_id=$1 AND ended_tick<=$3::bigint AND result::text LIKE '%' || $2 || '%' LIMIT 1`,
[tx.learner, opts.needle, opts.maxTick, opts.factTypePrefix ?? 'activity.', opts.commandTypePrefix ?? 'activity.']));
export async function searchFactsLexical(tx: ReadTransaction, q: LexicalFactsSearchQuery) {
  type Row = Readonly<{
    learner: LearnerId; id: FactId; type: string; rev: number; accessEpoch: Tick;
    purpose: readonly string[]; createdTick: Tick; author: string | null; fts: boolean; trgm: boolean;
  }>;
  const text = q.query?.trim() ?? '', trgmSchema = text ? await readPostgresExtensionSchema(tx, 'pg_trgm') : null;
  const trigram = trgmSchema ? `"${trgmSchema.replaceAll('"', '""')}".word_similarity` : undefined;
  const params: SqlValue[] = [tx.learner, q.types, text];
  const splitHan = (expr: string) => `regexp_replace(${expr}, '([㐀-䶿一-鿿豈-﫿])', ' \\1 ', 'g')`;
  const terms = text.split(/\s+/u, 32).filter(Boolean);
  const multi = terms.length > 1;
  const phrases = multi ? `phrases AS MATERIALIZED (
    SELECT DISTINCT phraseto_tsquery('simple', ${splitHan('term')}) AS phrase
    FROM unnest($${params.push(terms)}::text[]) term
  ),` : '';
  // bool_and preserves adjacency inside each phrase. bool_or widens only the multi-term lane.
  const termJoin = multi ? `CROSS JOIN LATERAL (
    SELECT bool_and(hit) AS strict, bool_or(hit) AS relaxed, count(*) FILTER (WHERE hit) AS matched
    FROM (SELECT document @@ phrase AS hit FROM phrases) hits
  ) ranks` : '';
  const fts = multi ? 'strict' : `(to_tsvector('simple', doc) @@ plainto_tsquery('simple', $3::text)
    OR document @@ phraseto_tsquery('simple', ${splitHan('$3::text')}))`;
  const score = trigram ? `${trigram}($3::text, doc)` : '0::real';
  const where = ['f.learner_id=$1', 'f.type=ANY($2::text[])', 'f.retracted_rev IS NULL'];
  if (q.excludedIds?.length) where.push(`NOT (f.id=ANY($${params.push(q.excludedIds)}::text[]))`);
  if (q.excludeTypeIds?.ids.length) {
    where.push(`NOT (f.type=$${params.push(q.excludeTypeIds.type)} AND f.id=ANY($${params.push(q.excludeTypeIds.ids)}::text[]))`);
  }
  if (q.purpose) {
    const p = params.push(q.purpose);
    where.push("r.kind='value'", `f.purpose && ARRAY[$${p},'all']::text[]`, `r.purpose && ARRAY[$${p},'all']::text[]`);
  }
  if (q.purpose === 'teaching') {
    where.push(`(NOT ${learningKind('f.type', 'r.data')} OR EXISTS (
      SELECT 1 FROM retrieval_index i WHERE (i.learner_id,i.fact_id,i.rev)=(f.learner_id,f.id,f.current_rev)))`);
  }
  if (q.entryKindFilter?.kinds.length) {
    const [t, ks] = [params.push(q.entryKindFilter.type), params.push(q.entryKindFilter.kinds)];
    where.push(`(f.type<>$${t} OR r.data->>'kind'=ANY($${ks}::text[]))`);
  }
  if (q.kindFilter) {
    where.push(`f.type=ANY($${params.push(q.kindFilter.types)}::text[]) AND r.data->>'kind'=$${params.push(q.kindFilter.kind)}`);
  }
  if (q.tags?.length) where.push(`r.data->'tags' ?& $${params.push(q.tags)}::text[]`);
  if (q.related) {
    where.push(`(r.data->'links' ? $${params.push(q.related.id)} OR f.id=ANY($${params.push(q.related.outgoingIds)}::text[]))`);
  }
  if (q.since) {
    const [iso, at, pt] = [params.push(q.since.iso), params.push(q.since.attemptType), params.push(q.since.paperType)];
    const time = `(CASE WHEN f.type=$${at} AND pg_input_is_valid(r.data->>'submittedAt','timestamptz') ` +
      `THEN (r.data->>'submittedAt')::timestamptz WHEN f.type=$${pt} ` +
      `AND pg_input_is_valid(r.data->>'savedAt','timestamptz') THEN (r.data->>'savedAt')::timestamptz END)`;
    where.push(`${time}>=$${iso}::timestamptz`);
    if (q.since.before) where.push(`${time}<$${params.push(q.since.before)}::timestamptz`);
  }
  if (q.cursor) where.push(`(f.created_tick, f.id) < ($${params.push(q.cursor.tick)}::bigint, $${params.push(q.cursor.id)}::text)`);
  const bornJoin = q.includeOriginAuthor ? 'JOIN fact_revs born ON (born.learner_id,born.fact_id,born.rev)=(f.learner_id,f.id,1)' : '';
  const orderSql = q.order === 'created_desc' ? 'created_tick DESC, id DESC'
    : 'matched DESC, strict_hit DESC, score DESC, created_tick DESC, id DESC';
  const widen = terms.length === 2 ? 'NOT EXISTS (SELECT 1 FROM matches WHERE strict_hit)' : 'true';
  const offsetVal = q.offset !== undefined && Number.isSafeInteger(q.offset) && q.offset > 0
    ? Math.min(q.offset, 100_000) : 0;
  const offsetSql = offsetVal > 0 ? ` OFFSET $${params.push(offsetVal)}` : '';
  const rows = await queryRows<Row>(tx, `WITH ${phrases} docs AS (
    SELECT f.learner_id AS learner, f.id, f.type, r.rev, f.access_epoch::text AS "accessEpoch", f.purpose, f.created_tick,
      f.created_tick::text AS "createdTick", ${q.includeOriginAuthor ? 'born.author' : 'NULL::text AS author'}, ${SEARCH_DOC} AS doc
    ${FACT_REV_JOIN} ${bornJoin} WHERE ${where.join(' AND ')} AND ${NOT_TOMBSTONED}
  ), vectors AS ${multi ? 'MATERIALIZED' : ''} (
    SELECT *, CASE WHEN $3<>'' THEN to_tsvector('simple', ${splitHan('doc')}) END AS document FROM docs
  ), matches AS (
    SELECT learner, id, type, rev, "accessEpoch", purpose, created_tick, "createdTick", author,
      CASE WHEN $3='' THEN false ELSE ${fts} END AS strict_hit, CASE WHEN $3='' THEN 0 ELSE ${score} END AS score,
      ${multi ? 'matched, relaxed' : '0 AS matched, false AS relaxed'}
    FROM vectors ${termJoin}
  ) SELECT learner, id, type, rev, "accessEpoch", purpose, "createdTick", author,
      strict_hit OR (relaxed AND ${widen}) AS fts, score>=0.45 AS trgm
    FROM matches WHERE $3='' OR strict_hit OR (relaxed AND ${widen}) OR score>=0.45
    ORDER BY ${orderSql} LIMIT $${params.push(q.limit)}${offsetSql}`, params);
  return { rows, trigramUnavailable: Boolean(text && !trigram) };
}
export const listCompletedEffects = async (tx: ReadTransaction, q: CompletedEffectsQuery) => {
  const rows = (await listEffectRows(tx, {
    ownerKind: q.ownerKind as 'derivation' | 'session', ownerId: q.ownerId, label: q.label, state: 'done',
  })).map(r => ({ result: r.result }));
  return { rows, rowCount: rows.length };
};
export const listEffectReceipts = async (
  tx: ReadTransaction, scope: Pick<CompletedEffectsQuery, 'ownerKind' | 'ownerId'> & Readonly<{ labels: readonly string[] }>,
) => (await listEffectRows(tx, {
  ownerKind: scope.ownerKind as 'derivation' | 'session', ownerId: scope.ownerId, labels: scope.labels, order: 'ended_desc',
})).map(r => ({ step_key: r.stepKey, label: r.label, state: r.state, result: r.result }));
export const readEffectReceipt = (tx: ReadTransaction, scope: CompletedEffectsQuery & Readonly<{ stepKey: string }>) =>
  queryOne<{ state: string; result: unknown; input_digest: string }>(
    tx,
    'SELECT state, result, input_digest FROM effects WHERE learner_id=$1 AND owner_kind=$2 AND owner_id=$3 AND step_key=$4 AND label=$5',
    [tx.learner, scope.ownerKind, scope.ownerId, scope.stepKey, scope.label],
  );
export async function markSlotFailed(tx: DbTransaction, slotType: string, slotKey: string, failure: SlotFailure, tick?: Tick) {
  await tx.query(`UPDATE slot_state SET last_error=$4${tick === undefined ? '' : ',changed_tick=$5'}
    WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`,
  [tx.learner, slotType, slotKey, JSON.stringify(failure), ...(tick === undefined ? [] : [tick])]);
}
export const listEffectLabels = async (tx: ReadTransaction, ownerKind: string, ownerId: string): Promise<Set<string>> =>
  new Set((await listEffectRows(tx, { ownerKind: ownerKind as 'derivation' | 'session', ownerId })).map(r => r.label));
// A retry can retain the previous generation’s last_id and last_error while it runs.
export const listCurrentSlotFacts = (tx: ReadTransaction, q: CurrentSlotQuery): Promise<readonly CurrentSlotFactRow[]> =>
  queryRows<CurrentSlotFactRow>(tx, `SELECT f.id, d.value, d.id AS "derivationId", d.manifest,
    (s.last_id IS NOT NULL OR s.last_error IS NOT NULL) AS settled,
    CASE WHEN s.last_error->>'status' IN ('failed','unknown') THEN
      jsonb_strip_nulls(jsonb_build_object('status',s.last_error->>'status','code',s.last_error->>'code',
        'message',COALESCE(s.last_error->>'message',''))) END AS error
    ${FACT_REV_JOIN} LEFT JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(f.learner_id,$3,f.id) AND s.pending='none'
    LEFT JOIN derivations d ON (d.learner_id,d.id)=(s.learner_id,s.current_id)
    WHERE f.learner_id=$1 AND f.type=$2 AND ($4::text IS NULL OR r.data->>$4=$5)
    ORDER BY f.created_tick${q.newestFirst ? ' DESC' : ''} LIMIT $6`,
  [tx.learner, q.factType, q.slotType, q.keyField ?? null, q.keyValue ?? null, q.limit ?? 100]);
type PendingProposalCursor = { id: string; created_tick: Tick };
export const listPendingProposals = (
  tx: ReadTransaction, limit = 128, types?: readonly string[], after?: PendingProposalCursor,
) => tx.query<{
  id: string; type: string; input: unknown; created_tick: Tick; purpose: string;
}>(`SELECT p.command_id AS id, c.type, p.input, p.created_tick::text,
    COALESCE(c.input->>'purpose', 'storage') AS purpose FROM proposals p
  JOIN commands c ON (c.learner_id,c.id)=(p.learner_id,p.command_id)
  WHERE p.learner_id=$1 AND p.state='pending' AND ($3::text[] IS NULL OR c.type=ANY($3))
    AND ($4::bigint IS NULL OR p.created_tick < $4 OR (p.created_tick=$4 AND p.command_id > $5))
  ORDER BY p.created_tick DESC, p.command_id LIMIT $2`,
[tx.learner, limit, types ?? null, after?.created_tick ?? null, after?.id ?? null]);

export async function* iteratePendingProposals(tx: ReadTransaction, types?: readonly string[]) {
  const size = 128;
  let after: PendingProposalCursor | undefined;
  for (;;) {
    const { rows } = await listPendingProposals(tx, size, types, after);
    yield* rows;
    if (rows.length < size) return;
    after = rows.at(-1);
  }
}

export const listWorkByFamily = (
  tx: ReadTransaction,
  q: Readonly<{ families: readonly string[]; states: readonly string[]; limit: number; order?: 'registered' | 'coalesced' }>,
) => tx.query<{
  id: string; slot_key: string; spec: unknown; state: string;
  chain_id: string | null; hop_count: number | null; registered_tick: Tick;
}>(`SELECT id, slot_key, spec, state, chain_id, hop_count, COALESCE(registered_tick, requested_tick)::text AS registered_tick
  FROM work WHERE learner_id=$1 AND family=ANY($2::text[]) AND state=ANY($3::text[])
  ORDER BY ${q.order === 'registered' ? 'registered_tick DESC, slot_key' : 'COALESCE(registered_tick, requested_tick) DESC, id'} LIMIT $4`,
[tx.learner, q.families, q.states, q.limit]);
