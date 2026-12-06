import type { CommandId, FactId, Revision, Tick } from '../declarations/ids.ts';
import type { DbTransaction, ReadTransaction, SqlValue } from '../db/types.ts';

/**
 * Purpose- and learner-scoped reads over the kernel's own tables only
 * (`facts`, `fact_revs`, `derivations`+`slot_state`, `effects`). These do not
 * bypass `guardAccess` for content reads; callers still project via readers.
 */

const FACT_REV_JOIN = 'FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)';
const NOT_TOMBSTONED = "NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)";
const BY_EFFECT_OWNER = 'learner_id=$1 AND owner_kind=$2 AND owner_id=$3';
const factOrderSql = {
  id: 'f.id',
  created_desc: 'f.created_tick DESC, f.id',
  created_desc_id_desc: 'f.created_tick DESC, f.id DESC',
  changed_desc: 'f.changed_tick DESC, f.id',
} as const;

const queryOne = async <Row>(tx: ReadTransaction, sql: string, params: readonly SqlValue[]) => (await tx.query<Row>(sql, params)).rows[0];
const queryRows = async <Row>(tx: ReadTransaction, sql: string, params: readonly SqlValue[]) => (await tx.query<Row>(sql, params)).rows;

export type ActiveFactsQuery = {
  readonly types: readonly string[];
  readonly purpose: string;
  readonly afterId?: FactId;
  readonly limit?: number;
};
export type LiveFactRow = {
  readonly id: FactId;
  readonly type: string;
  readonly currentRev: number;
  readonly accessEpoch: Tick;
  readonly purpose: readonly string[];
  readonly createdTick: Tick;
  readonly changedTick: Tick;
  readonly data: unknown;
};
export type LiveFactRowsQuery = {
  readonly types?: readonly string[];
  readonly purpose?: string;
  readonly purposes?: readonly string[];
  readonly stickyOnly?: boolean;
  readonly order?: keyof typeof factOrderSql;
  readonly limit?: number;
};
export type FactIdsQuery = {
  readonly types: readonly string[];
  readonly purpose?: string;
  readonly includeRetracted?: boolean;
  readonly jsonField?: readonly [string, string];
  readonly matchHistoricalRevisions?: boolean;
  readonly order?: keyof typeof factOrderSql;
  readonly limit?: number;
};
export type FactStatusRow = {
  readonly id: FactId;
  readonly type: string;
  readonly currentRev: number;
  readonly retractedRev: number | null;
  readonly accessEpoch: Tick;
};
export type FactCommandBirthQuery = {
  readonly rev?: number;
  readonly factType?: string;
  readonly commandId?: CommandId;
  readonly commandTypes?: readonly string[];
  readonly author?: string;
};
export type FactCommandBirthRow = {
  readonly rev: number;
  readonly priorRev: number | null;
  readonly author: string;
  readonly data: unknown;
  readonly commandId: CommandId;
  readonly commandType: string;
  readonly commandInput: unknown;
};
export type FactRevisionProvenance = { readonly id: FactId; readonly author: string; readonly tick: Tick };
export type EffectiveDerivationQuery = {
  readonly slotType: string;
  readonly slotKey: string;
  readonly id?: string;
  readonly requireCurrent?: boolean;
};
export type EffectiveDerivationRow = { readonly id: string; readonly value: unknown; readonly manifest: unknown };
export type CompletedEffectsQuery = { readonly ownerKind: string; readonly ownerId: string; readonly label: string };
export type SlotFailure = { readonly status: 'blocked' | 'failed' | 'unknown'; readonly message?: string; readonly reason?: string };
export type CurrentSlotQuery = {
  readonly factType: string;
  readonly slotType: string;
  readonly keyField?: string;
  readonly keyValue?: string;
  readonly newestFirst?: boolean;
  readonly limit?: number;
};
export type CurrentSlotFactRow = {
  readonly id: FactId;
  readonly value: unknown;
  readonly derivationId: string | null;
  readonly manifest: unknown;
  readonly settled: boolean;
  readonly error: { readonly status: 'failed' | 'unknown'; readonly message: string } | null;
};

/** Page through non-retracted facts the given purpose may read, ordered by id. */
export const listActiveFactsByTypes = (tx: ReadTransaction, q: ActiveFactsQuery) =>
  tx.query<{ id: FactId }>(
    `SELECT f.id ${FACT_REV_JOIN}
     WHERE f.learner_id=$1 AND f.type=ANY($2::text[]) AND f.retracted_rev IS NULL
       AND r.kind='value' AND f.purpose && ARRAY[$3,'all']::text[] AND r.purpose && ARRAY[$3,'all']::text[]
       AND ${NOT_TOMBSTONED} AND ($4::text IS NULL OR f.id>$4)
     ORDER BY f.id LIMIT $5`,
    [tx.learner, q.types, q.purpose, q.afterId ?? null, q.limit ?? 100],
  );

export async function listLiveFactRows(tx: ReadTransaction, q: LiveFactRowsQuery): Promise<readonly LiveFactRow[]> {
  const order = factOrderSql[q.order ?? 'changed_desc'];
  const where = ['f.learner_id=$1', 'f.retracted_rev IS NULL', NOT_TOMBSTONED];
  const params: SqlValue[] = [tx.learner];
  if (q.types?.length) where.push(`f.type=ANY($${params.push(q.types)}::text[])`);
  if (q.stickyOnly) where.push('f.sticky=TRUE');
  if (q.purpose) {
    const p = params.push(q.purpose);
    where.push(`r.kind='value'`, `f.purpose && ARRAY[$${p},'all']::text[]`, `r.purpose && ARRAY[$${p},'all']::text[]`);
  } else if (q.purposes?.length) {
    const p = params.push([...q.purposes, 'all']);
    where.push(`r.kind='value'`, `f.purpose && $${p}::text[]`, `r.purpose && $${p}::text[]`);
  }
  const limitSql = q.limit === undefined ? '' : ` LIMIT $${params.push(q.limit)}`;
  return queryRows<LiveFactRow>(
    tx,
    `SELECT f.id, f.type, f.current_rev::int AS "currentRev", f.access_epoch::text AS "accessEpoch",
            f.purpose, f.created_tick::text AS "createdTick", f.changed_tick::text AS "changedTick", r.data
       ${FACT_REV_JOIN}
      WHERE ${where.join(' AND ')}
      ORDER BY ${order}${limitSql}`,
    params,
  );
}

/** 列出事实当前修订的 JSON；仅内核表读取，供需要按数组或嵌套字段溯源的调用方使用。 */
export async function readCurrentFactValues(
  tx: ReadTransaction,
  ids: readonly FactId[],
): Promise<readonly { readonly id: FactId; readonly value: unknown }[]> {
  if (!ids.length) return [];
  const rows = await queryRows<{ id: FactId; value: unknown }>(
    tx,
    `SELECT f.id, r.data AS value ${FACT_REV_JOIN} WHERE f.learner_id=$1 AND f.id=ANY($2::text[])`,
    [tx.learner, ids],
  );
  return rows;
}

/** Enumerate matching fact ids for a learner using kernel tables only. */
export async function listFactIds(tx: ReadTransaction, q: FactIdsQuery): Promise<FactId[]> {
  const order = factOrderSql[q.order ?? 'id'];
  const fieldMatch = `r.data->>$${q.purpose ? 4 : 3}=$${q.purpose ? 5 : 4}`;
  const where = [
    'f.learner_id=$1',
    'f.type=ANY($2::text[])',
    ...(q.includeRetracted ? [] : ['f.retracted_rev IS NULL']),
    ...(q.purpose
      ? [
          `f.purpose && ARRAY[$3,'all']::text[]`,
          `EXISTS (SELECT 1 FROM fact_revs r WHERE (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) ${q.includeRetracted ? '' : "AND r.kind='value' "}AND r.purpose && ARRAY[$3,'all']::text[])`,
          NOT_TOMBSTONED,
        ]
      : []),
    ...(q.jsonField
      ? [
          `EXISTS (SELECT 1 FROM fact_revs r WHERE (r.learner_id,r.fact_id)=(f.learner_id,f.id)
      ${q.matchHistoricalRevisions ? '' : 'AND r.rev=f.current_rev'} ${q.purpose ? `AND r.purpose && ARRAY[$3,'all']::text[] ` : ''}AND ${fieldMatch})`,
        ]
      : []),
  ];
  const params: SqlValue[] = [tx.learner, q.types];
  if (q.purpose) params.push(q.purpose);
  if (q.jsonField) params.push(q.jsonField[0], q.jsonField[1]);
  const limitSql = q.limit === undefined ? '' : ` LIMIT $${params.push(q.limit)}`;
  return (
    await queryRows<{ id: FactId }>(tx, `SELECT f.id FROM facts f WHERE ${where.join(' AND ')} ORDER BY ${order}${limitSql}`, params)
  ).map(row => row.id);
}

export const listFactsStatus = (tx: ReadTransaction, ids: readonly string[], type?: string): Promise<readonly FactStatusRow[]> =>
  ids.length
    ? queryRows<FactStatusRow>(
        tx,
        `SELECT id, type, current_rev AS "currentRev", retracted_rev AS "retractedRev", access_epoch::text AS "accessEpoch"
     FROM facts WHERE learner_id=$1 AND id=ANY($2::text[]) AND ($3::text IS NULL OR type=$3)`,
        [tx.learner, ids, type ?? null],
      )
    : Promise.resolve([]);

/** Inspect the committed command and revision metadata that produced a fact revision. */
export async function readFactCommandBirth(
  tx: ReadTransaction,
  id: FactId,
  q: FactCommandBirthQuery = {},
): Promise<FactCommandBirthRow | undefined> {
  const row = await queryOne<FactCommandBirthRow>(
    tx,
    `SELECT r.rev, r.corrects_rev AS "priorRev", r.author, r.data, c.id AS "commandId", c.type AS "commandType", c.input AS "commandInput"
     FROM fact_revs r
     JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
     JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
     WHERE r.learner_id=$1 AND r.fact_id=$2 AND c.state='done'
       AND ($3::int IS NULL OR r.rev=$3) AND ($4::text IS NULL OR f.type=$4)
       AND ($5::text IS NULL OR c.id=$5) AND ($6::text[] IS NULL OR c.type=ANY($6::text[]))
       AND ($7::text IS NULL OR r.author=$7)
     ORDER BY r.rev LIMIT 1`,
    [tx.learner, id, q.rev ?? null, q.factType ?? null, q.commandId ?? null, q.commandTypes ?? null, q.author ?? null],
  );
  return row && typeof row.commandInput === 'string' ? { ...row, commandInput: JSON.parse(row.commandInput) } : row;
}

export async function readLearnerClock(tx: ReadTransaction): Promise<Tick> {
  const row = await queryOne<{ clock: string | bigint | number }>(tx, 'SELECT clock FROM learners WHERE id=$1', [tx.learner]);
  if (!row) throw new Error('Learner clock missing');
  return String(row.clock) as Tick;
}

/** Read authorship and recording time at a revision (defaults to rev 1 birth). */
export async function readFactOrigin(tx: ReadTransaction, id: FactId, rev: Revision = 1 as Revision) {
  const row = await queryOne<{ tick: string | bigint | number; author: string }>(
    tx,
    'SELECT tick,author FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=$3',
    [tx.learner, id, rev],
  );
  return row && { author: row.author, tick: String(row.tick) as Tick };
}

export async function readRevisionManifestTick(tx: ReadTransaction, id: FactId, rev: Revision = 1 as Revision) {
  const row = await queryOne<{ tick: string | null }>(
    tx,
    "SELECT data->'manifest'->>'gatherTick' AS tick FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=$3",
    [tx.learner, id, rev],
  );
  return row?.tick ?? undefined;
}

export async function listRevisionProvenance(
  tx: {
    learner: ReadTransaction['learner'];
    query<Row>(sql: string, params: readonly (string | readonly string[])[]): Promise<{ rows: readonly Row[] }>;
  },
  refs: readonly { id: FactId; rev: Revision }[],
) {
  if (!refs.length) return [] as FactRevisionProvenance[];
  const { rows } = await tx.query<{ fact_id: FactId; author: string; tick: string | bigint | number }>(
    `SELECT original.fact_id,original.author,source.tick FROM fact_revs source
     JOIN fact_revs original ON (original.learner_id,original.fact_id,original.rev)=(source.learner_id,source.fact_id,1)
     JOIN unnest($2::text[],$3::int[]) chosen(id,rev) ON (source.fact_id,source.rev)=(chosen.id,chosen.rev)
     WHERE source.learner_id=$1`,
    [tx.learner, refs.map(ref => ref.id), refs.map(ref => String(ref.rev))],
  );
  return rows.map(row => ({ id: row.fact_id, author: row.author, tick: String(row.tick) as Tick }));
}

export const readSlotStatus = <Scope = unknown>(tx: ReadTransaction, slotType: string, slotKey: string) =>
  queryOne<{ lastId: string | null; lastError: { status?: string } | null; scopeKeys: Scope }>(
    tx,
    `SELECT last_id AS "lastId", last_error AS "lastError", scope_keys AS "scopeKeys" FROM slot_state WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`,
    [tx.learner, slotType, slotKey],
  );

export const readDerivationSlot = (tx: ReadTransaction, id: string) =>
  queryOne<{ slotType: string; slotKey: string }>(
    tx,
    'SELECT slot_type AS "slotType", slot_key AS "slotKey" FROM derivations WHERE learner_id=$1 AND id=$2',
    [tx.learner, id],
  );

/** Read a settled derivation row that is still effective (or superseded). */
export const readEffectiveDerivation = (tx: ReadTransaction, q: EffectiveDerivationQuery) =>
  queryOne<EffectiveDerivationRow>(
    tx,
    `SELECT d.id, d.value, d.manifest FROM derivations d
     WHERE d.learner_id=$1 AND d.slot_type=$2 AND d.slot_key=$3 AND ($4::text IS NULL OR d.id=$4)
       AND NOT d.is_shadow AND d.invalidated_tick IS NULL AND d.effective_tick IS NOT NULL
       AND d.lifecycle IN ('effective','superseded')
       AND (NOT $5::boolean OR (d.lifecycle='effective' AND EXISTS (
         SELECT 1 FROM slot_state s WHERE s.learner_id=d.learner_id AND s.slot_type=d.slot_type
           AND s.slot_key=d.slot_key AND s.current_id=d.id AND s.last_error IS NULL)))`,
    [tx.learner, q.slotType, q.slotKey, q.id ?? null, q.requireCurrent ?? false],
  );

/** Completed effect rows for one (owner,label) pair, for audit reads. */
export const listCompletedEffects = (tx: ReadTransaction, q: CompletedEffectsQuery) =>
  tx.query<{ result: unknown }>(`SELECT result FROM effects WHERE ${BY_EFFECT_OWNER} AND label=$4 AND state='done'`, [
    tx.learner,
    q.ownerKind,
    q.ownerId,
    q.label,
  ]);

export const listEffectReceipts = (
  tx: ReadTransaction,
  scope: Pick<CompletedEffectsQuery, 'ownerKind' | 'ownerId'> & { readonly labels: readonly string[] },
) =>
  queryRows<{ step_key: string; label: string; state: string; result: unknown }>(
    tx,
    `SELECT step_key, label, state, result FROM effects WHERE ${BY_EFFECT_OWNER} AND label=ANY($4::text[]) ORDER BY ended_tick DESC, step_key DESC`,
    [tx.learner, scope.ownerKind, scope.ownerId, scope.labels],
  );

export const readEffectReceipt = (tx: ReadTransaction, scope: CompletedEffectsQuery & { readonly stepKey: string }) =>
  queryOne<{ state: string; result: unknown; input_digest: string }>(
    tx,
    `SELECT state, result, input_digest FROM effects WHERE ${BY_EFFECT_OWNER} AND step_key=$4 AND label=$5`,
    [tx.learner, scope.ownerKind, scope.ownerId, scope.stepKey, scope.label],
  );

export async function markSlotFailed(tx: DbTransaction, slotType: string, slotKey: string, failure: SlotFailure, tick?: Tick) {
  await tx.query(
    `UPDATE slot_state SET last_error=$4${tick === undefined ? '' : ',changed_tick=$5'} WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`,
    tick === undefined
      ? [tx.learner, slotType, slotKey, JSON.stringify(failure)]
      : [tx.learner, slotType, slotKey, JSON.stringify(failure), tick],
  );
}

export const readLatestCompletedEffect = (tx: ReadTransaction, label: string) =>
  queryOne<{ endedTick: string; result: unknown }>(
    tx,
    `SELECT ended_tick::text AS "endedTick",result FROM effects WHERE learner_id=$1 AND label=$2 AND state='done' ORDER BY ended_tick DESC LIMIT 1`,
    [tx.learner, label],
  );

export async function listEffectLabels(tx: ReadTransaction, ownerKind: string, ownerId: string): Promise<Set<string>> {
  const rows = await queryRows<{ label: string }>(tx, `SELECT DISTINCT label FROM effects WHERE ${BY_EFFECT_OWNER}`, [
    tx.learner,
    ownerKind,
    ownerId,
  ]);
  return new Set(rows.map(row => row.label));
}

export const listCurrentSlotFacts = (tx: ReadTransaction, query: CurrentSlotQuery): Promise<readonly CurrentSlotFactRow[]> =>
  queryRows<CurrentSlotFactRow>(
    tx,
    `SELECT f.id, d.value, d.id AS "derivationId", d.manifest, (s.last_id IS NOT NULL OR s.last_error IS NOT NULL) AS settled, s.last_error AS error
     ${FACT_REV_JOIN}
     LEFT JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(f.learner_id,$3,f.id)
     LEFT JOIN derivations d ON (d.learner_id,d.id)=(s.learner_id,s.current_id)
     WHERE f.learner_id=$1 AND f.type=$2 AND ($4::text IS NULL OR r.data->>$4=$5)
     ORDER BY f.created_tick${query.newestFirst ? ' DESC' : ''} LIMIT $6`,
    [tx.learner, query.factType, query.slotType, query.keyField ?? null, query.keyValue ?? null, query.limit ?? 100],
  );

export const listPendingProposals = (tx: ReadTransaction, limit = 128) =>
  tx.query<{ id: string; type: string; input: unknown; created_tick: Tick }>(
    `SELECT p.command_id AS id, c.type, p.input, p.created_tick::text
     FROM proposals p JOIN commands c ON (c.learner_id,c.id)=(p.learner_id,p.command_id)
     WHERE p.learner_id=$1 AND p.state='pending' ORDER BY p.created_tick DESC, p.command_id LIMIT $2`,
    [tx.learner, limit],
  );

export const listWorkByFamily = (
  tx: ReadTransaction,
  q: {
    readonly families: readonly string[];
    readonly states: readonly string[];
    readonly limit: number;
    readonly order?: 'registered' | 'coalesced';
  },
) =>
  tx.query<{
    id: string;
    slot_key: string;
    spec: unknown;
    state: string;
    chain_id: string | null;
    hop_count: number | null;
    registered_tick: Tick;
  }>(
    `SELECT id, slot_key, spec, state, chain_id, hop_count, COALESCE(registered_tick, requested_tick)::text AS registered_tick
     FROM work WHERE learner_id=$1 AND family=ANY($2::text[]) AND state=ANY($3::text[])
     ORDER BY ${q.order === 'registered' ? 'registered_tick DESC, slot_key' : 'COALESCE(registered_tick, requested_tick) DESC, id'} LIMIT $4`,
    [tx.learner, q.families, q.states, q.limit],
  );
