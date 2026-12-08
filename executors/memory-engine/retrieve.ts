import { isRecord, listLiveFactRows, manifestFactInputs, parseManifest, revalidateManifest } from '@mangekyo/kernel';
import {
  coldPoolPunctureThreshold, cosineSimilarity, dice, ngrams, rankRetrieval, type RankingCandidate, type Tier,
} from './ranking.ts';
import { deriveCognitivePprWeights, recallGraph, type GraphPorts } from './retrieval-graph.ts';
import {
  asReadTx, detectPgVector, enableHnswIterativeScan, vectorLiteral,
  type ConclusionTier, type Point, type RetrievalChannel, type RetrievalTransaction, type StalenessWatermark, type Witness,
} from './types.ts';

export type IndexCandidate = {
  id: string; rev: number; epoch: string; type: string; tier: Tier; concepts: string[]; terms: string; tags: string[];
  occurredAt: Date | string; lastUsedAt?: Date | string | null; validUntil: Date | string | null;
  floor: number; hits: number; misses: number; streak: number; basis: string[]; lexical: number;
  recentRank: number | null; examId: string | null; vec?: number[] | null; cosine?: number | null;
  conclusionTier?: ConclusionTier | null; sourceIds?: string[] | null; sourceMaxTick?: string | null;
  cognitiveState?: string | null; exposureKind?: string | null; procedureKind?: string | null; stale?: boolean;
};

export type RetrievedPoint = { point: Point; witnesses: readonly Witness[]; pedagogy: number; cluster?: string };

type Candidate = RankingCandidate & {
  point: Point;
  witnesses: readonly Witness[];
  expiresAt?: string;
};

const names = new Set(['content.asset', 'content.knowledgeName', 'activity.workspaceEntry']);
const consolidatedTypes = new Set(['companion.memoryAssertion', 'companion.mistakeCrystal']);
const candidateId = (row: IndexCandidate) => (names.has(row.type) ? row.concepts[0] : undefined) ?? row.id;

export type RetrievalPorts = GraphPorts & {
  readonly openCandidate: (row: IndexCandidate) => Promise<RetrievedPoint | undefined>;
  readonly embedding?: { model: string; vector: readonly number[] };
  readonly now?: Date;
  readonly held: ReadonlySet<string>;
};

export function queryTerms(query: string) {
  const words = query.normalize('NFKC').toLowerCase().match(/[a-z0-9_]+/gu) ?? [];
  return [...new Set([...words, ...[...ngrams(query)].filter(token => /\p{Script=Han}/u.test(token))])].slice(0, 128);
}

const ELIGIBLE_PREDICATE = `
  i.learner_id=$1
  AND i.valid_at<=$2
  AND (i.invalid_at IS NULL OR i.invalid_at>$2)
  AND (i.valid_until IS NULL OR i.valid_until>$2)
  AND i.cognitive_state<>'resolved'
  AND i.resolved_at IS NULL
  AND (i.fact_type NOT IN ('companion.memoryAssertion','companion.mistakeCrystal','activity.workbookAttempt')
       OR i.exposure_kind IS DISTINCT FROM 'solution_seen')
  AND NOT (i.fact_id=ANY($3::text[]) OR i.basis_ids && $3::text[])
  AND f.retracted_rev IS NULL
  AND f.purpose && ARRAY['teaching','all']
  AND r.purpose && ARRAY['teaching','all']
  AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=i.learner_id AND t.kind='fact' AND t.id=i.fact_id)
`;

const SELECT_FIELDS = `
  i.fact_id AS id, i.rev, f.access_epoch::text AS epoch, i.fact_type AS type, i.tier,
  i.concept_ids AS concepts, COALESCE(NULLIF(btrim(i.embed_text), ''), i.alias_text) AS terms,
  i.tag_terms AS tags, i.occurred_at AS "occurredAt", i.last_used_at AS "lastUsedAt",
  i.valid_until AS "validUntil", i.importance_floor AS floor,
  i.utilization_hits AS hits, i.utilization_misses AS misses, i.miss_streak AS streak,
  i.basis_ids AS basis, i.conclusion_tier AS "conclusionTier", i.source_ids AS "sourceIds",
  i.source_max_tick::text AS "sourceMaxTick", i.cognitive_state AS "cognitiveState",
  i.exposure_kind AS "exposureKind", i.procedure_kind AS "procedureKind",
  NULL::text AS "examId"
`;

/** Filter out workbookAttempt rows whose incorrect items have all been formally corrected. */
async function filterCorrectedAttempts(tx: RetrievalTransaction, rows: readonly IndexCandidate[]): Promise<IndexCandidate[]> {
  const attemptIds = [...new Set(rows.filter(r => r.type === 'activity.workbookAttempt').map(r => r.id))];
  if (!attemptIds.length) return [...rows];
  const attemptSet = new Set(attemptIds);
  const [correctionRows, attemptRows] = await Promise.all([
    listLiveFactRows(asReadTx(tx), { types: ['activity.workbookCorrection'], purpose: 'teaching' }),
    listLiveFactRows(asReadTx(tx), { types: ['activity.workbookAttempt'], purpose: 'teaching' }),
  ]);
  const corrected = new Set<string>();
  for (const row of correctionRows) {
    if (!isRecord(row.data) || !isRecord(row.data.attempt)) continue;
    const aId = row.data.attempt.id, rev = row.data.attempt.rev;
    const epoch = row.data.accessEpoch, itemId = row.data.itemId;
    if (typeof aId === 'string' && attemptSet.has(aId) && (typeof rev === 'number' || typeof rev === 'string')
        && typeof epoch === 'string' && typeof itemId === 'string') {
      corrected.add(`${aId}\0${String(rev)}\0${epoch}\0${itemId}`);
    }
  }
  const keep = new Set<string>();
  for (const row of attemptRows) {
    if (!attemptSet.has(row.id) || !isRecord(row.data) || !Array.isArray(row.data.feedback)) continue;
    const hasUnresolved = row.data.feedback.some(item => {
      if (!isRecord(item) || (item.result !== 'incorrect' && item.result !== 'partial')) return false;
      const qid = typeof item.questionId === 'string' ? item.questionId : null;
      return qid === null || !corrected.has(`${row.id}\0${row.currentRev}\0${row.accessEpoch}\0${qid}`);
    });
    if (hasUnresolved) keep.add(row.id);
  }
  return rows.filter(r => r.type !== 'activity.workbookAttempt' || keep.has(r.id));
}

/** Lane S: Single-pass Native PG18 Filtered HNSW (halfvec(512)) + Cold-Pool Relative Marginal Puncture. */
async function querySemanticLane(
  tx: RetrievalTransaction,
  now: Date,
  held: readonly string[],
  embedding: RetrievalPorts['embedding'] | undefined,
  pgvec: { schema: string | null; hasIterativeScan: boolean },
): Promise<{ rows: IndexCandidate[]; hnswUsed: boolean }> {
  if (!embedding?.vector.length) return { rows: [], hnswUsed: false };
  const vec = embedding.vector;
  if (pgvec.schema && vec.length === 512) {
    if (pgvec.hasIterativeScan) await enableHnswIterativeScan(tx);
    const ext = pgvec.schema;
    const vecLit = vectorLiteral(vec);
    // Single Filtered HNSW Index Scan (returns top-56 active+cold non-resolved rows; cold puncture enforced below)
    const { rows } = await tx.query<IndexCandidate>(
      `SELECT ${SELECT_FIELDS},
              0::real AS lexical, NULL::int AS "recentRank",
              GREATEST(0::real, (1 - (e.vec_half OPERATOR(${ext}.<=>) $4::${ext}.halfvec(512)))::real) AS cosine
       FROM retrieval_embeddings e
       JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=(e.learner_id,e.fact_id,e.rev)
       JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
       WHERE e.learner_id=$1 AND e.model=$5 AND e.vec_half IS NOT NULL AND ${ELIGIBLE_PREDICATE}
       ORDER BY e.vec_half OPERATOR(${ext}.<=>) $4::${ext}.halfvec(512) ASC
       LIMIT 56`,
      [tx.learner, now, held, vecLit, embedding.model],
    );
    const activeRows = rows.filter(r => r.tier !== 'cold');
    const coldRows = rows.filter(r => r.tier === 'cold');
    const punctureThreshold = coldPoolPunctureThreshold(activeRows.map(r => r.cosine ?? 0));
    const puncturedCold = coldRows.filter(r => (r.cosine ?? 0) >= punctureThreshold);
    const merged = [...activeRows, ...puncturedCold].sort((a, b) => (b.cosine ?? 0) - (a.cosine ?? 0)).slice(0, 48);
    return { rows: merged, hnswUsed: true };
  }

  // Bounded fallback for non-512 dims or PGlite without pgvector extension.
  const { rows } = await tx.query<IndexCandidate>(
    `SELECT ${SELECT_FIELDS}, 0::real AS lexical, NULL::int AS "recentRank", e.vec
     FROM retrieval_embeddings e
     JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=(e.learner_id,e.fact_id,e.rev)
     JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
     WHERE e.learner_id=$1 AND e.model=$4 AND ${ELIGIBLE_PREDICATE}
     ORDER BY i.occurred_at DESC, i.fact_id
     LIMIT 96`,
    [tx.learner, now, held, embedding.model],
  );
  const scored = rows.map(row => ({ ...row, cosine: row.vec ? Math.max(0, cosineSimilarity(vec, row.vec)) : 0 }));
  const active = scored.filter(r => r.tier !== 'cold').sort((a, b) => (b.cosine ?? 0) - (a.cosine ?? 0));
  const threshold = coldPoolPunctureThreshold(active.map(r => r.cosine ?? 0));
  const cold = scored.filter(r => r.tier === 'cold' && (r.cosine ?? 0) >= threshold);
  return { rows: [...active, ...cold].sort((a, b) => (b.cosine ?? 0) - (a.cosine ?? 0)).slice(0, 48), hnswUsed: false };
}

/** Lane B: Native GIN tsvector retrieval (uses retrieval_search_gin index; bounded trgm fallback only on 0 hits). */
async function queryLexicalLane(
  tx: RetrievalTransaction,
  query: string,
  now: Date,
  held: readonly string[],
): Promise<IndexCandidate[]> {
  const tokens = queryTerms(query).join(' | ');
  if (!tokens) return [];
  const { rows } = await tx.query<IndexCandidate>(
    `WITH q AS (SELECT to_tsquery('simple', $4) AS terms),
     hits AS (
       SELECT i.fact_id, i.rev, ts_rank_cd(i.search_tsv, q.terms)::real AS lexical
       FROM retrieval_index i CROSS JOIN q
       WHERE i.learner_id=$1 AND i.tier<>'cold' AND i.cognitive_state<>'resolved' AND i.resolved_at IS NULL
         AND i.search_tsv @@ q.terms
       LIMIT 64
     )
     SELECT ${SELECT_FIELDS},
            (h.lexical + retrieval_trgm(i.alias_text, $5))::real AS lexical,
            NULL::int AS "recentRank"
     FROM hits h
     JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=($1,h.fact_id,h.rev)
     JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
     WHERE ${ELIGIBLE_PREDICATE}
     ORDER BY lexical DESC, i.valid_at DESC, i.fact_id
     LIMIT 32`,
    [tx.learner, now, held, tokens, query.trim()],
  );
  if (rows.length > 0) return [...rows];
  // Bounded pg_trgm fallback using retrieval_current_tier_idx per tier (avoids sorting all hot+warm rows!)
  const { rows: trgmRows } = await tx.query<IndexCandidate>(
    `WITH recent AS (
       (SELECT i.fact_id, i.rev
        FROM retrieval_index i
        WHERE i.learner_id=$1 AND i.tier='hot' AND i.invalid_at IS NULL AND i.valid_at<=$2
        ORDER BY i.valid_at DESC LIMIT 64)
       UNION ALL
       (SELECT i.fact_id, i.rev
        FROM retrieval_index i
        WHERE i.learner_id=$1 AND i.tier='warm' AND i.invalid_at IS NULL AND i.valid_at<=$2
        ORDER BY i.valid_at DESC LIMIT 64)
     )
     SELECT ${SELECT_FIELDS},
            retrieval_trgm(i.alias_text, $4)::real AS lexical,
            NULL::int AS "recentRank"
     FROM recent c
     JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=($1,c.fact_id,c.rev)
     JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
     WHERE ${ELIGIBLE_PREDICATE} AND retrieval_trgm_match(i.alias_text, $4)
     ORDER BY lexical DESC, i.fact_id
     LIMIT 16`,
    [tx.learner, now, held, query.trim()],
  );
  return [...trgmRows];
}

/** Lane G helper: Index-backed UNION (PK + GIN retrieval_concepts_gin) for PPR-expanded graph nodes. */
async function queryGraphNodesLane(
  tx: RetrievalTransaction,
  nodeIds: readonly string[],
  now: Date,
  held: readonly string[],
): Promise<IndexCandidate[]> {
  if (!nodeIds.length) return [];
  const { rows } = await tx.query<IndexCandidate>(
    `WITH matched AS (
       SELECT i.fact_id, i.rev FROM retrieval_index i
       WHERE i.learner_id=$1 AND i.fact_id=ANY($4::text[]) AND i.tier<>'cold' AND i.cognitive_state<>'resolved' AND i.resolved_at IS NULL
       UNION
       SELECT i.fact_id, i.rev FROM retrieval_index i
       WHERE i.learner_id=$1 AND i.concept_ids && $4::text[] AND i.tier<>'cold' AND i.cognitive_state<>'resolved' AND i.resolved_at IS NULL
       LIMIT 32
     )
     SELECT ${SELECT_FIELDS}, 0::real AS lexical, NULL::int AS "recentRank"
     FROM matched m
     JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=($1,m.fact_id,m.rev)
     JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
     WHERE ${ELIGIBLE_PREDICATE}
     ORDER BY i.valid_at DESC, i.fact_id
     LIMIT 32`,
    [tx.learner, now, held, [...nodeIds]],
  );
  return [...rows];
}

/** Lane T: Index-backed stratified temporal uniform window sampling (0-3d / 3-14d / >14d via retrieval_current_tier_idx). */
async function queryTemporalLane(
  tx: RetrievalTransaction,
  now: Date,
  held: readonly string[],
): Promise<IndexCandidate[]> {
  const { rows } = await tx.query<IndexCandidate>(
    `WITH w1 AS (
       SELECT i.fact_id, i.rev, 1 AS bucket
       FROM retrieval_index i
       WHERE i.learner_id=$1 AND i.tier='hot' AND i.invalid_at IS NULL AND i.valid_at<=$2 AND i.valid_at >= $2 - interval '3 days'
         AND i.cognitive_state<>'resolved' AND i.resolved_at IS NULL
       ORDER BY i.valid_at DESC LIMIT 8
     ),
     w2 AS (
       SELECT i.fact_id, i.rev, 2 AS bucket
       FROM retrieval_index i
       WHERE i.learner_id=$1 AND i.tier='hot' AND i.invalid_at IS NULL AND i.valid_at < $2 - interval '3 days' AND i.valid_at >= $2 - interval '14 days'
         AND i.cognitive_state<>'resolved' AND i.resolved_at IS NULL
       ORDER BY i.valid_at DESC LIMIT 8
     ),
     w3 AS (
       SELECT i.fact_id, i.rev, 3 AS bucket
       FROM retrieval_index i
       WHERE i.learner_id=$1 AND i.tier='warm' AND i.invalid_at IS NULL AND i.valid_at<=$2
         AND i.cognitive_state<>'resolved' AND i.resolved_at IS NULL
       ORDER BY i.valid_at DESC LIMIT 8
     ),
     sampled AS (
       SELECT fact_id, rev, bucket, row_number() OVER (PARTITION BY bucket) AS rn
       FROM (SELECT * FROM w1 UNION ALL SELECT * FROM w2 UNION ALL SELECT * FROM w3) u
     )
     SELECT ${SELECT_FIELDS},
            0::real AS lexical,
            ((s.rn - 1) * 3 + s.bucket)::int AS "recentRank"
     FROM sampled s
     JOIN retrieval_index i ON (i.learner_id,i.fact_id,i.rev)=($1,s.fact_id,s.rev)
     JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
     WHERE ${ELIGIBLE_PREDICATE}
     ORDER BY "recentRank" ASC`,
    [tx.learner, now, held],
  );
  return [...rows];
}

type RawCognitionSlot = { readonly value: unknown; readonly manifest: unknown };

/** Staleness-Aware Read Guard: O(1) learner clock fast-path + exact raw-fact fallback + effective cognition@6.1 slots. */
async function checkStalenessAndRawFallback(
  tx: RetrievalTransaction,
  now: Date,
  held: readonly string[],
  scopeConcepts: readonly string[],
): Promise<{
  watermark: StalenessWatermark; staleFallbackUsed: boolean;
  rawRows: IndexCandidate[]; cognitionSlots: readonly RawCognitionSlot[];
}> {
  const { rows: [ticks] } = await tx.query<{
    clock: string | null; consolidated_tick: string | null; cognition_slots: unknown;
  }>(
    `SELECT
       (SELECT clock::text FROM learners WHERE id=$1) AS clock,
       (SELECT COALESCE(MAX(i.source_max_tick), 0)::text FROM retrieval_index i
        WHERE i.learner_id=$1 AND i.cognitive_state IN ('active','disputed','relapse_watch')
          AND i.fact_type IN ('companion.memoryAssertion','companion.mistakeCrystal') AND i.invalid_at IS NULL) AS consolidated_tick,
       (SELECT COALESCE(
          jsonb_agg(jsonb_build_object('value', t.value, 'manifest', t.manifest) ORDER BY t.effective_tick DESC, t.id),
          '[]'::jsonb
        )
        FROM (
          SELECT d.id, d.effective_tick, d.value, d.manifest
          FROM slot_state s JOIN derivations d
            ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.current_id)
          WHERE s.learner_id=$1 AND s.slot_type IN ('predict.forecast','learner.cognition')
            AND d.lifecycle='effective' AND d.selection_ended_tick IS NULL AND d.invalidated_tick IS NULL
            AND NOT d.is_shadow AND d.effective_tick >= d.gather_tick AND d.value->>'kind'='value'
          ORDER BY d.effective_tick DESC, d.id LIMIT 32
        ) t) AS cognition_slots`,
    [tx.learner],
  );
  const cognitionSlots: RawCognitionSlot[] = Array.isArray(ticks?.cognition_slots)
    ? (ticks.cognition_slots as RawCognitionSlot[]) : [];
  const learnerClock = ticks?.clock ?? '0';
  const consolidatedTick = ticks?.consolidated_tick ?? '0';
  const scopeKey = scopeConcepts.length ? `concepts:${scopeConcepts.slice(0, 3).join(',')}` : 'learner_scope';
  // Fast-path: when learner clock has not advanced past consolidatedTick, zero raw facts can be unconsolidated.
  if (BigInt(consolidatedTick) === 0n || BigInt(learnerClock) <= BigInt(consolidatedTick)) {
    return {
      watermark: { scopeKey, consolidatedTick, latestRawTick: consolidatedTick, stale: false },
      staleFallbackUsed: false, rawRows: [], cognitionSlots,
    };
  }

  const { rows: rawRows } = await tx.query<IndexCandidate>(
    `SELECT ${SELECT_FIELDS}, 0::real AS lexical, 0::int AS "recentRank"
     FROM retrieval_index i
     JOIN facts f ON (f.learner_id,f.id,f.current_rev)=(i.learner_id,i.fact_id,i.rev)
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(i.learner_id,i.fact_id,i.rev)
     WHERE i.tier<>'cold' AND ${ELIGIBLE_PREDICATE}
       AND i.fact_type IN ('activity.workbookAttempt','content.asset')
       AND f.changed_tick > $4::bigint
     ORDER BY f.changed_tick DESC, i.fact_id
     LIMIT 8`,
    [tx.learner, now, held, consolidatedTick],
  );
  const heldSet = new Set(held);
  const recentRaw = await listLiveFactRows(asReadTx(tx), {
    types: ['activity.workbookAttempt', 'activity.studyTurn', 'content.asset'],
    purpose: 'teaching',
    order: 'changed_desc',
    limit: heldSet.size + 1,
  });
  const newestRaw = recentRaw.find(r => !heldSet.has(r.id) && BigInt(r.changedTick) > BigInt(consolidatedTick));
  const latestRawTick = newestRaw ? newestRaw.changedTick : consolidatedTick;
  const stale = BigInt(latestRawTick) > BigInt(consolidatedTick);
  return {
    watermark: { scopeKey, consolidatedTick, latestRawTick, stale },
    staleFallbackUsed: stale, rawRows: [...rawRows], cognitionSlots,
  };
}

async function resolveCognitiveWeights(
  tx: RetrievalTransaction,
  slots: readonly RawCognitionSlot[],
  held: ReadonlySet<string>,
  overrides?: ReadonlyMap<string, number>,
): Promise<ReadonlyMap<string, number> | undefined> {
  const authorized: unknown[] = [];
  const readTx = asReadTx(tx);
  for (const row of slots) {
    try {
      const m = parseManifest(row.manifest);
      const verdict = await revalidateManifest(readTx, m, 'teaching');
      if (verdict.kind !== 'valid') continue;
      const inputs = await manifestFactInputs(readTx, m.inputs);
      if (inputs.some(bi => held.has(bi.id))) continue;
      authorized.push(row.value);
    } catch { /* fail-closed on malformed manifests */ }
  }
  const weights = deriveCognitivePprWeights(authorized, overrides);
  for (const id of held) weights.delete(id);
  return weights.size ? weights : undefined;
}

function graphCandidate(clue: { id: string; point: Point; witnesses: readonly Witness[]; concepts: readonly string[]; pprScore?: number }, now: number): Candidate {
  return {
    id: clue.id, summary: clue.point.text, concepts: clue.concepts, tier: 'hot', occurredAt: now, importanceFloor: 0.35,
    hits: 0, misses: 0, missStreak: 0, pedagogicalValue: 0.72, point: clue.point, witnesses: clue.witnesses,
    ...(clue.pprScore !== undefined ? { pprScore: clue.pprScore } : {}),
  };
}

function positiveFallbackScore(row: IndexCandidate, queryGrams: ReadonlySet<string>, anchorIds: ReadonlySet<string>) {
  if (typeof row.cosine === 'number' && row.cosine > 0) return row.cosine;
  const related = row.concepts.some(id => anchorIds.has(id)) || row.basis.some(id => anchorIds.has(id));
  const labelOverlap = row.tags.length ? Math.max(...row.tags.map(tag => dice(queryGrams, ngrams(tag)))) : 0;
  return Math.min(1, 0.55 * Number(related) + 0.45 * dice(queryGrams, ngrams(row.terms)) + 0.15 * labelOverlap);
}

export async function recallStudyCandidates(
  tx: RetrievalTransaction,
  input: {
    query: string; anchors: readonly string[]; maxSoft?: number; tokenBudget?: number; enforceSoftQuotas?: boolean;
  },
  ports: RetrievalPorts,
) {
  const heldArr = [...ports.held];
  const pgvec = await detectPgVector(tx);
  const now = ports.now ?? (pgvec.dbNow ? new Date(pgvec.dbNow.getTime() + 1) : new Date(Date.now() + 10));

  // Run Lane S (Filtered HNSW), Lane B (BM25/trgm), Lane T (Temporal Window), and Staleness Check in parallel.
  const [semanticRes, lexicalRaw, temporalRaw, staleness] = await Promise.all([
    querySemanticLane(tx, now, heldArr, ports.embedding, pgvec),
    queryLexicalLane(tx, input.query, now, heldArr),
    queryTemporalLane(tx, now, heldArr),
    checkStalenessAndRawFallback(tx, now, heldArr, input.anchors),
  ]);

  const [semanticRows, lexicalRows, temporalRows, freshRawRows] = await Promise.all([
    filterCorrectedAttempts(tx, semanticRes.rows),
    filterCorrectedAttempts(tx, lexicalRaw),
    filterCorrectedAttempts(tx, temporalRaw),
    filterCorrectedAttempts(tx, staleness.rawRows),
  ]);

  const markStale = (row: IndexCandidate): IndexCandidate => {
    if (!staleness.watermark.stale || !consolidatedTypes.has(row.type)) return row;
    const rowTick = BigInt(row.sourceMaxTick ?? '0');
    return rowTick < BigInt(staleness.watermark.latestRawTick) ? { ...row, stale: true } : row;
  };

  const opened = new Map<string, Candidate | null>();
  const hydrate = async (rawRow: IndexCandidate, pprScore?: number) => {
    const row = markStale(rawRow);
    const cached = opened.get(row.id);
    if (cached !== undefined) {
      if (cached && pprScore !== undefined && (cached.pprScore ?? 0) < pprScore) {
        return { ...cached, pprScore };
      }
      return cached ?? undefined;
    }
    const view = await ports.openCandidate(row);
    const memoryType = row.type === 'companion.memoryAssertion' && view?.point.topic === 'misconception' ? 'misconception' : row.type;
    const candidate: Candidate | undefined = view && !view.witnesses.some(ref => ports.held.has(ref.id)) ? {
      id: candidateId(row), summary: view.point.text, concepts: row.concepts, memoryType, tier: row.tier,
      point: {
        ...view.point, ...(row.conclusionTier ? { conclusionTier: row.conclusionTier } : {}), ...(row.stale ? { stale: true } : {}),
      },
      witnesses: view.witnesses, occurredAt: new Date(row.occurredAt).getTime(),
      ...(row.lastUsedAt ? { lastUsedAt: new Date(row.lastUsedAt).getTime() } : {}),
      importanceFloor: row.floor, pedagogicalValue: Math.min(1, view.pedagogy + (row.examId ? 0.15 : 0)),
      hits: row.hits, misses: row.misses, missStreak: row.streak,
      ...(row.conclusionTier ? { conclusionTier: row.conclusionTier } : {}), ...(row.stale ? { stale: true } : {}),
      ...(pprScore !== undefined ? { pprScore } : {}), ...(view.cluster ? { cluster: view.cluster } : {}),
      ...(row.validUntil ? { expiresAt: new Date(row.validUntil).toISOString() } : {}),
    } : undefined;
    opened.set(row.id, candidate ?? null);
    return candidate;
  };

  const openList = async (ranked: readonly IndexCandidate[], limit: number, pprScores?: ReadonlyMap<string, number>) => {
    const result: Candidate[] = [];
    const seen = new Set<string>();
    for (const row of ranked) {
      const id = candidateId(row);
      if (seen.has(id)) continue;
      const pprScore = pprScores
        ? Math.max(pprScores.get(row.id) ?? 0, ...row.concepts.map(c => pprScores.get(c) ?? 0))
        : undefined;
      const candidate = await hydrate(row, pprScore);
      if (candidate) {
        seen.add(id);
        result.push(candidate);
      }
      if (result.length >= limit) break;
    }
    return result;
  };

  // Lane B (R2): Lexical
  const r2 = await openList(lexicalRows, 10);

  // Lane G (R1): Strictly Row-Stochastic 15-Step Cognitive PPR
  const seeds = new Set(
    input.anchors.length
      ? input.anchors
      : [...new Set([...r2.flatMap(c => c.concepts), ...semanticRows.slice(0, 4).flatMap(r => r.concepts)])].slice(0, 4),
  );
  const cognitiveWeights = await resolveCognitiveWeights(tx, staleness.cognitionSlots, ports.held, ports.cognitiveWeights);
  const graph = await recallGraph(tx, [...seeds].slice(0, input.anchors.length ? 12 : 4), {
    ...ports, ...(cognitiveWeights ? { cognitiveWeights } : {}),
  });
  const graphIds = new Set([...seeds, ...graph.nodeIds]);
  const explained = new Set(graph.clues.flatMap(clue => clue.concepts));
  const hasUnexplainedSignal = (row: IndexCandidate) =>
    Boolean(input.query) || !row.concepts.some(id => explained.has(id)) || !names.has(row.type);

  const graphRows = await filterCorrectedAttempts(tx, await queryGraphNodesLane(tx, [...graphIds], now, heldArr));
  const sortedGraphRows = graphRows
    .filter(hasUnexplainedSignal)
    .sort((a, b) => {
      const sa = Math.max(graph.ppr.scores.get(a.id) ?? 0, ...a.concepts.map(c => graph.ppr.scores.get(c) ?? 0));
      const sb = Math.max(graph.ppr.scores.get(b.id) ?? 0, ...b.concepts.map(c => graph.ppr.scores.get(c) ?? 0));
      return sb - sa || a.id.localeCompare(b.id);
    });
  const r1 = [
    ...graph.clues.map(clue => graphCandidate(clue, now.getTime())),
    ...await openList(sortedGraphRows, 12, graph.ppr.scores),
  ];

  // Lane S (R3): Semantic Filtered HNSW (or ngram fallback when no embedding was provided)
  let r3Candidates: IndexCandidate[];
  if (semanticRows.length > 0) {
    r3Candidates = semanticRows.filter(hasUnexplainedSignal);
  } else {
    const grams = ngrams(input.query);
    const pool = [...new Map([...lexicalRows, ...graphRows, ...temporalRows].map(r => [r.id, r])).values()];
    r3Candidates = pool
      .filter(hasUnexplainedSignal)
      .map(row => ({ row, score: positiveFallbackScore(row, grams, graphIds) }))
      .filter(entry => entry.score >= 0.07)
      .sort((a, b) => b.score - a.score || b.row.lexical - a.row.lexical || a.row.id.localeCompare(b.row.id))
      .map(entry => entry.row);
  }
  const r3 = await openList(r3Candidates.slice(0, 48), 10);

  // Lane T (R4): Stratified Temporal Window + Staleness-Aware Fresh Raw Facts
  const r4 = await openList([...freshRawRows, ...temporalRows], 10);

  const lanes: Record<RetrievalChannel, Candidate[]> = { R1: r1, R2: r2, R3: r3, R4: r4 };
  const ranked = rankRetrieval(lanes, !!input.anchors.length, now.getTime(), input.maxSoft, {
    singleConceptFocus: new Set(input.anchors).size === 1,
    ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
    ...(input.enforceSoftQuotas !== undefined ? { enforceSoftQuotas: input.enforceSoftQuotas } : {}),
  });

  return {
    graph: graph.graph,
    ppr: { steps: graph.ppr.steps, damping: graph.ppr.damping, massSum: graph.ppr.massSum, maxRowSumError: graph.ppr.maxRowSumError },
    hnswUsed: semanticRes.hnswUsed,
    staleFallbackUsed: staleness.staleFallbackUsed,
    watermark: [staleness.watermark] as readonly StalenessWatermark[],
    items: ranked.map(({ candidate, channels }) => ({
      point: candidate.point, witnesses: candidate.witnesses, concepts: candidate.concepts, channels,
      ...(candidate.conclusionTier ? { conclusionTier: candidate.conclusionTier } : {}),
      ...(candidate.stale ? { stale: true } : {}),
      ...(candidate.expiresAt ? { expiresAt: candidate.expiresAt } : {}),
    })),
  };
}
