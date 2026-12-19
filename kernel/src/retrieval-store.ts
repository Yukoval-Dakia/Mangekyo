import { readLearnerRow, readSlotDerivations } from './commands/fact-queries.ts';
import { queryOne, queryRows } from './db/insert.ts';
import type { DbQuery, DbTransaction, ReadTransaction, SqlValue } from './db/types.ts';

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const NON_EMPTY = "COALESCE(NULLIF(btrim(i.embed_text), ''), i.alias_text)";
const FACT_JOIN = `JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)`;
const EMB_JOIN = `FROM retrieval_embeddings e
  JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=(e.learner_id,e.fact_id,e.rev) ${FACT_JOIN}`;
const NOT_ERASED = "NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=i.learner_id AND t.kind='fact' AND t.id=i.fact_id)";
const R_ELIGIBLE = `i.learner_id=$1 AND i.valid_at<=$2 AND (i.invalid_at IS NULL OR i.invalid_at>$2)
  AND (i.valid_until IS NULL OR i.valid_until>$2) AND i.cognitive_state<>'resolved' AND i.resolved_at IS NULL
  AND (i.fact_type NOT IN ('companion.memoryAssertion','companion.mistakeCrystal','activity.workbookAttempt')
    OR i.exposure_kind IS DISTINCT FROM 'solution_seen')
  AND NOT (i.fact_id=ANY($3::text[]) OR i.basis_ids && $3::text[]) AND f.retracted_rev IS NULL
  AND f.purpose && ARRAY['teaching','all'] AND r.purpose && ARRAY['teaching','all'] AND ${NOT_ERASED}`;
const R_SELECT = `i.fact_id AS id, i.rev, f.access_epoch::text AS epoch, i.fact_type AS type, i.tier, i.concept_ids AS concepts,
  ${NON_EMPTY} AS terms, i.tag_terms AS tags, i.occurred_at AS "occurredAt", i.last_used_at AS "lastUsedAt",
  i.valid_until AS "validUntil", i.importance_floor AS floor, i.utilization_hits AS hits, i.utilization_misses AS misses,
  i.miss_streak AS streak, i.basis_ids AS basis, i.conclusion_tier AS "conclusionTier", i.source_ids AS "sourceIds",
  i.source_max_tick::text AS "sourceMaxTick", i.cognitive_state AS "cognitiveState", i.exposure_kind AS "exposureKind",
  i.procedure_kind AS "procedureKind", NULL::text AS "examId"`;

export type RetrievalConclusionTier = 'explicit' | 'deductive' | 'inductive' | 'contradiction';
export type RetrievalCognitiveState = 'active' | 'disputed' | 'resolved' | 'relapse_watch';
export type PgVectorSupport = Readonly<{
  schema: string | null; hasIterativeScan: boolean; dbNow: Date | null; hasEmbeddingsTable: boolean; hasVecHalf: boolean;
}>;
export type RetrievalIndexCandidate = {
  id: string; rev: number; epoch: string; type: string; tier: 'hot' | 'warm' | 'cold'; concepts: string[]; terms: string;
  tags: string[]; occurredAt: Date | string; lastUsedAt?: Date | string | null; validUntil: Date | string | null; floor: number;
  hits: number; misses: number; streak: number; basis: string[]; lexical: number; recentRank: number | null; examId: string | null;
  vec?: number[] | null; cosine?: number | null; conclusionTier?: RetrievalConclusionTier | null; sourceIds?: string[] | null;
  sourceMaxTick?: string | null; cognitiveState?: string | null; exposureKind?: string | null; procedureKind?: string | null;
  stale?: boolean;
};
export type RetrievalUseRecord = Readonly<{
  factId: string; rev: number; eventSource: string; scene: string; feedback: string; eventId?: string;
}>;
export type EmbeddingUpsertRow = Readonly<{ factId: string; rev: number; model: string; vec: readonly number[] }>;
export type RetrievalIndexTextQuery = Readonly<{ now: Date; held: readonly string[]; limit?: number }> & (
  | Readonly<{ mode: 'lexical'; tsQuery: string; rawQuery: string }>
  | Readonly<{ mode: 'trgm'; rawQuery: string }>
  | Readonly<{ mode: 'graph'; nodeIds: readonly string[] }>
  | Readonly<{ mode: 'temporal' }>
  | Readonly<{ mode: 'raw_fallback'; afterTick: string; factTypes?: readonly string[] }>
);
export const vectorLiteral = (vec: readonly number[]): string => `[${vec.map(v => (Number.isFinite(v) ? v : 0)).join(',')}]`;
const safeExt = (schema: string | null) => (schema && IDENT_RE.test(schema) ? schema : null);

export async function detectPgVectorSupport(tx: DbQuery): Promise<PgVectorSupport> {
  type Row = { schema: string | null; has_iter: boolean; db_now: Date | string | null; has_tbl: boolean; has_half: boolean };
  const row = await queryOne<Row>(tx, `SELECT
    (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector' LIMIT 1) AS schema,
    EXISTS (SELECT 1 FROM pg_settings WHERE name='hnsw.iterative_scan') AS has_iter, clock_timestamp() AS db_now,
    to_regclass('retrieval_embeddings') IS NOT NULL AS has_tbl,
    EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('retrieval_embeddings')
      AND attname='vec_half' AND NOT attisdropped) AS has_half`).catch(() => undefined);
  const parsed = row?.db_now instanceof Date ? row.db_now : typeof row?.db_now === 'string' ? new Date(row.db_now) : null;
  return {
    schema: safeExt(row?.schema ?? null), hasIterativeScan: Boolean(row?.has_iter),
    dbNow: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null,
    hasEmbeddingsTable: Boolean(row?.has_tbl), hasVecHalf: Boolean(row?.has_half),
  };
}
export const hasVectorExtension = async (tx: DbQuery) => (await detectPgVectorSupport(tx)).schema !== null;
export const enableHnswIterativeScan = async (tx: DbQuery, ignoreError = false) => {
  const p = tx.query('SET LOCAL hnsw.iterative_scan = relaxed_order');
  await (ignoreError ? p.catch(() => {}) : p);
};
export const readRetrievalMaxTick = (tx: ReadTransaction, factType: string) => queryOne<Readonly<{
  schemaName: string; edgeTick: string; learnerClock: string; tombstoneCount: number; inWriteTx: boolean;
}>>(tx, `SELECT current_schema() AS "schemaName",
  COALESCE((SELECT MAX(changed_tick) FROM facts WHERE learner_id=$1 AND type=$2), 0)::text AS "edgeTick",
  COALESCE((SELECT clock FROM learners WHERE id=$1), 0)::text AS "learnerClock",
  COALESCE((SELECT COUNT(*)::int FROM tombstones WHERE learner_id=$1 AND kind='fact'), 0) AS "tombstoneCount",
  (txid_current_if_assigned() IS NOT NULL) AS "inWriteTx"`, [tx.learner, factType]).then(r => r ?? null, () => null);
export async function recordRetrievalUseInDb(tx: ReadTransaction, entries: readonly RetrievalUseRecord[]) {
  const playbookEvents = new Set<string>();
  for (const e of entries) {
    await tx.query('SELECT record_retrieval_use($1,$2,$3,$4,$5,$6,$7)', [
      tx.learner, e.factId, e.rev, e.eventId ?? e.eventSource, e.scene, e.feedback, e.eventSource,
    ]);
    if (e.feedback === 'used' && e.eventSource) playbookEvents.add(e.eventSource);
  }
  for (const eventSource of playbookEvents) {
    // Freeze the exposure-time co-exposure count monotonically on playbook rows so later
    // revisions/deletions of co-exposed playbooks never reduce a confounded turn back to 1.
    await tx.query(
      `WITH counts AS (
         SELECT GREATEST(
           COUNT(DISTINCT f.id)::int,
           COALESCE(MAX(substring(tag FROM '^coexp:([0-9]+)$')::int), 0)
         ) AS co
         FROM memory_utilization u
         JOIN facts f ON (f.learner_id,f.id)=(u.learner_id,u.fact_id) AND f.type='learner.playbook'
         LEFT JOIN LATERAL unnest(u.basis_ids) AS tag ON tag ~ '^coexp:[0-9]+$'
         WHERE u.learner_id=$1 AND u.event_source=$2 AND u.feedback='used'
       )
       UPDATE memory_utilization u
       SET basis_ids = array_append(
         COALESCE((SELECT array_agg(x) FROM unnest(u.basis_ids) AS x WHERE x !~ '^coexp:[0-9]+$'), '{}'::text[]),
         'coexp:' || (SELECT co FROM counts)
       )
       FROM facts f
       WHERE (f.learner_id,f.id)=(u.learner_id,u.fact_id) AND f.type='learner.playbook'
         AND u.learner_id=$1 AND u.event_source=$2 AND u.feedback='used'
         AND (SELECT co FROM counts) > 0`,
      [tx.learner, eventSource],
    );
  }
}
export const readReasoningChainBatch = (tx: ReadTransaction, factIds: readonly string[], allowedPurposes: readonly string[]) => {
  type Row = Readonly<{
    id: string; rev: number; epoch: string; type: string; purpose: string[]; data: unknown;
    conclusionTier: RetrievalConclusionTier | null; cognitiveState: RetrievalCognitiveState | null; sourceIds: string[] | null;
  }>;
  return factIds.length ? queryRows<Row>(tx, `SELECT f.id, f.current_rev AS rev, f.access_epoch::text AS epoch, f.type, f.purpose, r.data,
    i.conclusion_tier AS "conclusionTier", i.cognitive_state AS "cognitiveState", i.source_ids AS "sourceIds"
    FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    LEFT JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.id=ANY($2::text[]) AND f.retracted_rev IS NULL AND f.purpose && $3::text[] AND r.purpose && $3::text[]
      AND r.kind='value' AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)`,
  [tx.learner, factIds, allowedPurposes]) : Promise.resolve([] as readonly Row[]);
};
async function runVecQuery<Row>(
  tx: ReadTransaction, vector: readonly number[], ignoreIterError: boolean,
  pgvecOpt: Readonly<{ schema: string | null; hasIterativeScan: boolean }> | undefined,
  spec: {
    selectCols: string; scoreAlias: string; guardSql: string; modelPos: number; vecPos: number;
    hnswParams: readonly SqlValue[]; fallbackOrder: string; fallbackParams: readonly SqlValue[];
  },
) {
  const pgvec = pgvecOpt ?? await detectPgVectorSupport(tx), ext = safeExt(pgvec.schema);
  if (ext && vector.length === 512) {
    if (pgvec.hasIterativeScan) await enableHnswIterativeScan(tx, ignoreIterError);
    const op = `e.vec_half OPERATOR(${ext}.<=>) $${spec.vecPos}::${ext}.halfvec(512)`;
    const cosine = `NULLIF((1 - (${op}))::real, 'NaN'::real)`;
    const rows = await queryRows<Row>(tx, `SELECT ${spec.selectCols},
      LEAST(1::real, GREATEST(0::real, ${cosine})) AS ${spec.scoreAlias}
      ${EMB_JOIN} WHERE e.learner_id=$1 AND e.model=$${spec.modelPos} AND e.vec_half IS NOT NULL AND ${spec.guardSql}
      ORDER BY ${op} ASC LIMIT $${spec.hnswParams.length}`, spec.hnswParams);
    return { rows, hnswUsed: true };
  }
  const rows = await queryRows<Row>(tx, `SELECT ${spec.selectCols}, e.vec ${EMB_JOIN} WHERE e.learner_id=$1 AND e.model=$${spec.modelPos}
    AND ${spec.guardSql} ORDER BY ${spec.fallbackOrder} LIMIT $${spec.fallbackParams.length}`, spec.fallbackParams);
  return { rows, hnswUsed: false };
}
export const queryRetrievalEmbeddings = (
  tx: ReadTransaction,
  opts: Readonly<{
    now: Date; held: readonly string[]; model: string; vector: readonly number[];
    pgvec?: Readonly<{ schema: string | null; hasIterativeScan: boolean }>; hnswLimit?: number; fallbackLimit?: number;
  }>,
) => opts.vector.length ? runVecQuery<RetrievalIndexCandidate>(tx, opts.vector, false, opts.pgvec, {
  selectCols: `${R_SELECT}, 0::real AS lexical, NULL::int AS "recentRank"`, scoreAlias: 'cosine',
  guardSql: R_ELIGIBLE, modelPos: 4, vecPos: 5, fallbackOrder: 'i.occurred_at DESC, i.fact_id',
  hnswParams: [tx.learner, opts.now, opts.held, opts.model, vectorLiteral(opts.vector), opts.hnswLimit ?? 56],
  fallbackParams: [tx.learner, opts.now, opts.held, opts.model, opts.fallbackLimit ?? 96],
}) : Promise.resolve({ rows: [] as readonly RetrievalIndexCandidate[], hnswUsed: false });
export function queryLinkEmbeddingCandidates(
  tx: ReadTransaction,
  opts: Readonly<{
    factTypes: readonly string[]; model: string; vector: readonly number[];
    incomingSources?: readonly string[];
    pgvec?: Readonly<{ schema: string | null; hasIterativeScan: boolean }>; limit?: number; fallbackLimit?: number;
  }>,
) {
  type Row = Readonly<{
    id: string; rev: number; type: string; text: string; similarity?: number; vec?: readonly number[];
    conclusionTier: RetrievalConclusionTier | null; sourceIds: string[] | null;
  }>;
  if (!opts.vector.length || !opts.factTypes.length) return Promise.resolve({ rows: [] as readonly Row[], hnswUsed: false });
  const params = [tx.learner, opts.factTypes, opts.model, opts.incomingSources ?? []];
  // Resolve live holds once in the same snapshot, before either path limits or returns candidate data.
  const held = `ARRAY(SELECT hr.data->>'target' FROM facts h JOIN fact_revs hr
    ON (hr.learner_id,hr.fact_id,hr.rev)=(h.learner_id,h.id,h.current_rev)
    WHERE h.learner_id=$1 AND h.type='companion.memoryHold' AND h.retracted_rev IS NULL
      AND hr.data->>'held'='true' AND NOT EXISTS (
        SELECT 1 FROM tombstones t WHERE t.learner_id=h.learner_id AND t.kind='fact' AND t.id=h.id))`;
  return runVecQuery<Row>(tx, opts.vector, true, opts.pgvec, {
    selectCols: `i.fact_id AS id, i.rev, i.fact_type AS type, ${NON_EMPTY} AS text,
      i.conclusion_tier AS "conclusionTier", i.source_ids AS "sourceIds"`,
    scoreAlias: 'similarity', modelPos: 3, vecPos: 5, fallbackOrder: 'i.occurred_at DESC',
    guardSql: `i.fact_type=ANY($2::text[]) AND i.cognitive_state<>'resolved' AND i.invalid_at IS NULL AND f.retracted_rev IS NULL
      AND f.purpose && ARRAY['teaching','all']::text[] AND r.purpose && ARRAY['teaching','all']::text[]
      AND r.kind='value' AND ${NOT_ERASED}
      AND NOT ((ARRAY[i.fact_id] || i.source_ids || $4::text[]) && ${held})`,
    hnswParams: [...params, vectorLiteral(opts.vector), opts.limit ?? 5],
    fallbackParams: [...params, opts.fallbackLimit ?? 64],
  });
}
export function queryRetrievalIndexText(
  tx: ReadTransaction, opts: RetrievalIndexTextQuery,
): Promise<readonly RetrievalIndexCandidate[]> {
  const fromIdx = `FROM s JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=($1,s.fact_id,s.rev) ${FACT_JOIN}`;
  const active = "i.cognitive_state<>'resolved' AND i.resolved_at IS NULL";
  const selectIdx = (cte: string, lex: string, rank: string, tail: string, extra: readonly SqlValue[]) =>
    queryRows<RetrievalIndexCandidate>(tx, `${cte} SELECT ${R_SELECT}, ${lex} AS lexical, ${rank} AS "recentRank"
      ${fromIdx} WHERE ${R_ELIGIBLE} ${tail}`, [tx.learner, opts.now, opts.held, ...extra]);
  if (opts.mode === 'lexical') {
    return opts.tsQuery ? selectIdx(
      `WITH q AS (SELECT to_tsquery('simple', $4) AS terms),
       s AS (SELECT i.fact_id, i.rev, ts_rank_cd(i.search_tsv, q.terms)::real AS lexical FROM retrieval_index i CROSS JOIN q
         WHERE i.learner_id=$1 AND i.tier<>'cold' AND ${active} AND i.search_tsv @@ q.terms LIMIT 64)`,
      '(s.lexical + retrieval_trgm(i.alias_text, $5))::real', 'NULL::int', 'ORDER BY lexical DESC, i.valid_at DESC, i.fact_id LIMIT $6',
      [opts.tsQuery, opts.rawQuery.trim(), opts.limit ?? 32],
    ) : Promise.resolve([]);
  }
  if (opts.mode === 'trgm') {
    const sl = (t: string) => `(SELECT i.fact_id, i.rev FROM retrieval_index i WHERE i.learner_id=$1 AND i.tier='${t}'
      AND i.invalid_at IS NULL AND i.valid_at<=$2 ORDER BY i.valid_at DESC LIMIT 64)`;
    return selectIdx(
      `WITH s AS (${sl('hot')} UNION ALL ${sl('warm')})`, 'retrieval_trgm(i.alias_text, $4)::real', 'NULL::int',
      'AND retrieval_trgm_match(i.alias_text, $4) ORDER BY lexical DESC, i.fact_id LIMIT $5', [opts.rawQuery.trim(), opts.limit ?? 16],
    );
  }
  if (opts.mode === 'graph') {
    return opts.nodeIds.length ? selectIdx(
      `WITH s AS (
         SELECT i.fact_id, i.rev FROM retrieval_index i WHERE i.learner_id=$1 AND i.fact_id=ANY($4::text[]) AND i.tier<>'cold' AND ${active}
         UNION SELECT i.fact_id, i.rev FROM retrieval_index i WHERE i.learner_id=$1 AND i.concept_ids && $4::text[]
           AND i.tier<>'cold' AND ${active}
         UNION SELECT i.fact_id, i.rev FROM retrieval_index i WHERE i.learner_id=$1
           AND i.fact_type='companion.claim' AND i.basis_ids && $4::text[] AND i.tier<>'cold' AND ${active} LIMIT 32)`,
      '0::real', 'NULL::int', 'ORDER BY i.valid_at DESC, i.fact_id LIMIT $5', [[...opts.nodeIds], opts.limit ?? 32],
    ) : Promise.resolve([]);
  }
  if (opts.mode === 'temporal') {
    const w = (t: string, b: number, cond: string) => `SELECT i.fact_id, i.rev, ${b} AS bucket FROM retrieval_index i
      WHERE i.learner_id=$1 AND i.tier='${t}' AND i.invalid_at IS NULL AND ${cond} AND ${active} ORDER BY i.valid_at DESC LIMIT 8`;
    return selectIdx(
      `WITH w1 AS (${w('hot', 1, "i.valid_at<=$2 AND i.valid_at >= $2 - interval '3 days'")}),
       w2 AS (${w('hot', 2, "i.valid_at < $2 - interval '3 days' AND i.valid_at >= $2 - interval '14 days'")}),
       w3 AS (${w('warm', 3, 'i.valid_at<=$2')}),
       s AS (SELECT fact_id, rev, bucket, row_number() OVER (PARTITION BY bucket) AS rn
         FROM (SELECT * FROM w1 UNION ALL SELECT * FROM w2 UNION ALL SELECT * FROM w3) u)`,
      '0::real', '((s.rn - 1) * 3 + s.bucket)::int', 'ORDER BY "recentRank" ASC', [],
    );
  }
  return queryRows<RetrievalIndexCandidate>(tx, `SELECT ${R_SELECT}, 0::real AS lexical, 0::int AS "recentRank"
    FROM retrieval_index i ${FACT_JOIN} WHERE i.tier<>'cold' AND ${R_ELIGIBLE} AND i.fact_type=ANY($5::text[])
      AND f.changed_tick > $4::bigint ORDER BY f.changed_tick DESC, i.fact_id LIMIT $6`,
  [tx.learner, opts.now, opts.held, opts.afterTick, opts.factTypes ?? ['activity.workbookAttempt', 'content.asset'], opts.limit ?? 8]);
}
export async function readRetrievalStalenessState(
  tx: ReadTransaction,
  opts: Readonly<{ slotTypes?: readonly string[]; consolidatedFactTypes?: readonly string[]; slotLimit?: number }> = {},
) {
  const [learner, tickRow, slots] = await Promise.all([
    readLearnerRow(tx),
    queryOne<{ tick: string }>(tx, `SELECT COALESCE(MAX(source_max_tick), 0)::text AS tick FROM retrieval_index WHERE learner_id=$1
      AND cognitive_state IN ('active','disputed','relapse_watch') AND fact_type=ANY($2::text[]) AND invalid_at IS NULL`,
    [tx.learner, opts.consolidatedFactTypes ?? ['companion.memoryAssertion', 'companion.mistakeCrystal']]),
    readSlotDerivations(tx, {
      slotTypes: opts.slotTypes ?? ['predict.forecast', 'learner.cognition'],
      currentOnly: true, isShadow: false, order: 'effective_desc', limit: opts.slotLimit ?? 32,
    }),
  ]);
  const cognitionSlots = slots
    .filter(s => s.lifecycle === 'effective' && s.selectionEndedTick === null && s.invalidatedTick === null
      && s.effectiveTick !== null && BigInt(s.effectiveTick) >= BigInt(s.gatherTick)
      && typeof s.value === 'object' && s.value !== null && (s.value as { kind?: unknown }).kind === 'value')
    .map(s => ({ value: s.value, manifest: s.manifest }));
  return { learnerClock: learner?.clock ?? '0', consolidatedTick: tickRow?.tick ?? '0', cognitionSlots };
}
export async function readEmbeddingCoverageRows(
  db: DbQuery, learnerId: string, opts: Readonly<{ model?: string | null; dim?: number | null }> = {},
) {
  const [counts, models] = await Promise.all([
    queryOne<{ total: number; active: number }>(db, `SELECT count(*)::int AS total, count(e.fact_id)::int AS active
      FROM retrieval_index i LEFT JOIN retrieval_embeddings e ON (e.learner_id,e.fact_id,e.rev)=(i.learner_id,i.fact_id,i.rev)
        AND e.model=$2 AND ($3::int IS NULL OR e.dim=$3) WHERE i.learner_id=$1 AND length(btrim(${NON_EMPTY}))>0`,
    [learnerId, opts.model ?? null, opts.dim ?? null]),
    queryRows<{ model: string; dim: number; count: number }>(db, `SELECT model, dim, count(*)::int AS count
      FROM retrieval_embeddings WHERE learner_id=$1 GROUP BY model, dim ORDER BY count DESC, model`, [learnerId]),
  ]);
  return { totalIndexed: counts?.total ?? 0, activeEmbedded: opts.model ? (counts?.active ?? 0) : 0, modelsInStore: models };
}
export const readPendingEmbeddingRows = (
  db: DbQuery, learnerId: string, opts: Readonly<{ model: string; dim?: number | null; limit: number }>,
) => queryRows<Readonly<{ factId: string; rev: number; textToEmbed: string }>>(db, `SELECT i.fact_id AS "factId", i.rev,
  ${NON_EMPTY} AS "textToEmbed" FROM retrieval_index i WHERE i.learner_id=$1 AND length(btrim(${NON_EMPTY}))>0 AND NOT EXISTS (
    SELECT 1 FROM retrieval_embeddings e WHERE (e.learner_id,e.fact_id,e.rev)=(i.learner_id,i.fact_id,i.rev)
      AND e.model=$2 AND ($3::int IS NULL OR e.dim=$3))
  ORDER BY i.occurred_at DESC, i.recorded_tick DESC, i.fact_id LIMIT $4`, [learnerId, opts.model, opts.dim ?? null, opts.limit]);
export async function upsertRetrievalEmbeddings(db: DbQuery, learnerId: string, rows: readonly EmbeddingUpsertRow[]) {
  let count = 0;
  for (const row of rows) {
    if (!row.vec.length) continue;
    const res = await db.query(
      `INSERT INTO retrieval_embeddings (learner_id, fact_id, rev, model, dim, vec)
       SELECT i.learner_id, i.fact_id, i.rev, $4::text, $5::int, $6::real[] FROM retrieval_index i
       WHERE i.learner_id=$1 AND i.fact_id=$2 AND i.rev=$3
       ON CONFLICT (learner_id, fact_id, rev, model) DO UPDATE SET dim=EXCLUDED.dim, vec=EXCLUDED.vec`,
      [learnerId, row.factId, row.rev, row.model, row.vec.length, [...row.vec]],
    );
    if (res.rowCount > 0) count += 1;
  }
  return count;
}
export const pruneStaleRetrievalEmbeddings = async (db: DbQuery, learnerId: string, keepModel?: string) => (await db.query(
  `DELETE FROM retrieval_embeddings e WHERE e.learner_id=$1 AND (
     NOT EXISTS (SELECT 1 FROM retrieval_index i WHERE (i.learner_id,i.fact_id,i.rev)=(e.learner_id,e.fact_id,e.rev))
     OR ($2::text IS NOT NULL AND e.model<>$2))`,
  [learnerId, keepModel ?? null],
)).rowCount;
export const readCoRetrievalNeighbors = (
  tx: ReadTransaction,
  opts: Readonly<{
    factId: string; version: string; asOf: string; coFactType?: string; feedback?: string; minAgeDays?: number; limit?: number;
  }>,
) => queryRows<Readonly<{
  factId: string; rev: number; eventSource: string; recordedAt: Date | string; coExposureCount: number;
}>>(tx, `SELECT u.fact_id AS "factId", u.rev, u.event_source AS "eventSource", u.recorded_at AS "recordedAt",
  GREATEST(
    COUNT(DISTINCT sf.id)::int,
    CASE WHEN $5='learner.playbook' AND $6='used' THEN COALESCE(
      (SELECT MAX(substring(tag FROM '^coexp:([0-9]+)$')::int) FROM unnest(u.basis_ids) AS tag WHERE tag ~ '^coexp:[0-9]+$'),
      0
    ) ELSE 0 END
  ) AS "coExposureCount" FROM memory_utilization u
  JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(u.learner_id,u.fact_id,u.rev)
  LEFT JOIN memory_utilization s ON s.learner_id=u.learner_id AND s.event_source=u.event_source AND s.feedback=$6
  LEFT JOIN facts sf ON sf.learner_id=s.learner_id AND sf.id=s.fact_id AND sf.type=$5
  WHERE u.learner_id=$1 AND u.fact_id=$2 AND u.feedback=$6 AND r.data->>'version'=$3::text
    AND u.event_source IS NOT NULL AND u.event_source <> u.fact_id
    AND u.recorded_at <= $4::timestamptz - ($7::int * interval '1 day')
  GROUP BY u.learner_id,u.fact_id,u.rev,u.event_source,u.recorded_at,u.event_id,u.basis_ids
  ORDER BY u.recorded_at DESC, u.event_id DESC LIMIT $8`,
[tx.learner, opts.factId, opts.version, opts.asOf, opts.coFactType ?? 'learner.playbook',
  opts.feedback ?? 'used', opts.minAgeDays ?? 1, opts.limit ?? 64]);

/** Index only the public summary. The current turn is a dependency for holds and revocation. */
export async function indexLearningCheck(tx: DbTransaction, id: string) {
  await tx.query(`INSERT INTO retrieval_index (
      learner_id, fact_id, rev, fact_type, tier, valid_at, occurred_at, recorded_tick, search_tsv, alias_text,
      concept_ids, basis_ids, tag_terms, exposure_kind, source_max_tick
    ) SELECT f.learner_id, f.id, r.rev, f.type, 'warm', now(), (r.data->>'occurredAt')::timestamptz, r.tick,
      retrieval_terms(r.data->>'promptSummary'), r.data->>'promptSummary',
      ARRAY(SELECT jsonb_array_elements_text(r.data->'conceptIds')), ARRAY[r.data->>'turnId'], ARRAY[r.data->>'intent'],
      CASE WHEN r.data->>'evidenceTier'='independent_witnessed' THEN 'independent' ELSE 'hinted' END, r.tick
    FROM facts f JOIN fact_revs r ON (f.learner_id,f.id,f.current_rev)=(r.learner_id,r.fact_id,r.rev)
    WHERE f.learner_id=$1 AND f.id=$2 AND f.type='activity.interactiveCheck' AND f.retracted_rev IS NULL
      AND f.purpose && ARRAY['teaching','all'] AND r.purpose && ARRAY['teaching','all']
      AND r.data->>'outcome'<>'skipped'`, [tx.learner, id]);
}
