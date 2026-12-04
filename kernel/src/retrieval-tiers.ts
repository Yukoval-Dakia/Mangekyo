import type { DbQuery, DbTransaction, ReadTransaction } from './db/types.ts';
import { upgradeRetrievalFunctions } from './retrieval-index.ts';

/** Hot / warm / cold pool reclassification over the rebuildable retrieval index (never a second truth store). */
export async function migrateRetrievalTiers(tx: DbQuery) {
  // v21 also carries the D2-b trigger bodies: a database already at v20 must not keep the old functions.
  await upgradeRetrievalFunctions(tx);
  await defineRetrievalTierFunctions(tx);
}

export async function defineRetrievalTierFunctions(tx: DbQuery) {
  await tx.query(`CREATE OR REPLACE FUNCTION reclassify_retrieval_tiers(who text, at timestamptz, stable_ids text[]) RETURNS jsonb LANGUAGE plpgsql AS $tiers$
    DECLARE result jsonb;
    BEGIN
      WITH exam_terms AS MATERIALIZED (
        SELECT DISTINCT lower(topic.value) AS term FROM facts f
        JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
        CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(r.data->'scope')='array' THEN r.data->'scope' ELSE '[]'::jsonb END) topic
        WHERE f.learner_id=who AND f.type='plan.rule' AND f.retracted_rev IS NULL AND r.data->>'kind'='exam'
          AND f.purpose&&ARRAY['teaching','all'] AND r.purpose&&ARRAY['teaching','all'] AND length(topic.value)>=2
          AND r.data->>'date' BETWEEN to_char(at::date,'YYYY-MM-DD') AND to_char((at::date)+14,'YYYY-MM-DD')
          AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
      ), pool AS MATERIALIZED (
        SELECT i.fact_id, i.fact_type, i.cognitive_state, i.concept_ids, i.alias_text, i.occurred_at, i.last_used_at,
          i.fact_type IN ('companion.memoryAssertion','learner.studyMark','activity.workbookAttempt') AS signal,
          EXISTS (SELECT 1 FROM exam_terms e WHERE position(e.term IN lower(i.alias_text))>0) AS in_exam
        FROM retrieval_index i WHERE i.learner_id=who AND (i.invalid_at IS NULL OR i.invalid_at > at)
      ), recent_concepts AS MATERIALIZED (
        SELECT COALESCE(array_agg(DISTINCT cid), '{}'::text[]) AS ids
        FROM pool p, unnest(p.concept_ids) AS cid
        WHERE p.signal AND p.occurred_at >= at - interval '30 days'
      ), wanted AS MATERIALIZED (
        SELECT pool.*,
          CASE
            WHEN cognitive_state = 'resolved' THEN 'cold'
            WHEN NOT signal AND concept_ids && stable_ids
              AND NOT (pool.concept_ids && (SELECT ids FROM recent_concepts)) THEN 'cold'
            WHEN signal AND occurred_at < at - interval '30 days' AND (last_used_at IS NULL OR last_used_at < at - interval '30 days') THEN 'cold'
            WHEN in_exam OR (signal AND occurred_at >= at - interval '14 days') THEN 'hot'
            ELSE 'warm' END AS wanted
        FROM pool
      ), ranked AS (
        SELECT wanted.*, row_number() OVER (PARTITION BY wanted ORDER BY
          (CASE WHEN in_exam THEN 0 WHEN occurred_at >= at - interval '14 days' THEN 1 ELSE 2 END), occurred_at DESC NULLS LAST, fact_id) AS position
        FROM wanted
      ), merged AS (
        SELECT fact_id, CASE WHEN wanted='hot' AND position<=40 THEN 'hot' WHEN wanted='hot' THEN 'warm'
          WHEN wanted='warm' AND position<=500 THEN 'warm' ELSE 'cold' END AS new_tier FROM ranked
      )
      UPDATE retrieval_index i SET tier=m.new_tier FROM merged m WHERE i.learner_id=who AND i.fact_id=m.fact_id AND i.tier<>m.new_tier;
      SELECT jsonb_build_object('hot', count(*) FILTER (WHERE tier='hot'), 'warm', count(*) FILTER (WHERE tier='warm'),
        'cold', count(*) FILTER (WHERE tier='cold')) INTO result FROM retrieval_index WHERE learner_id=who AND (invalid_at IS NULL OR invalid_at > at);
      RETURN result;
    END $tiers$`);
}

export type RetrievalTierSummary = { readonly hot: number; readonly warm: number; readonly cold: number };

export async function readRetrievalTierCounts(tx: ReadTransaction): Promise<RetrievalTierSummary> {
  const { rows } = await tx.query<{ tier: 'hot' | 'warm' | 'cold'; count: number }>(
    "SELECT tier, count(*)::int AS count FROM retrieval_index WHERE learner_id=$1 AND (invalid_at IS NULL OR invalid_at > now()) GROUP BY tier", [tx.learner]);
  return { hot: 0, warm: 0, cold: 0, ...Object.fromEntries(rows.map(row => [row.tier, Number(row.count)])) } as RetrievalTierSummary;
}

export async function reclassifyRetrievalTiers(tx: DbTransaction, at: Date, stableConceptIds: readonly string[]): Promise<RetrievalTierSummary> {
  const { rows: [row] } = await tx.query<{ summary: RetrievalTierSummary }>(
    'SELECT reclassify_retrieval_tiers($1,$2,$3) AS summary', [tx.learner, at, stableConceptIds]);
  return row!.summary;
}

/** Gardening journal retention: after the undo window only opaque ids remain, never source-derived titles. */
export async function migrateGardeningJournal(tx: DbQuery) {
  await tx.query(`CREATE FUNCTION expire_gardening_journal(who text, before timestamptz) RETURNS integer LANGUAGE plpgsql AS $expire$
    DECLARE total integer := 0;
    BEGIN
      UPDATE effects SET result = (result - 'undo' - 'commandIds' - 'executionStepKey')
        || jsonb_build_object('action', (result->'action') - 'title' - 'reason' - 'preview' - 'undo_token' - 'suggestedCommand')
      WHERE learner_id=who AND owner_kind='session' AND label IN ('kb-gardening-green','kb-gardening-undo')
        AND (result->>'recordedAt')::timestamptz < before AND (result ? 'undo' OR (result->'action') ? 'title');
      GET DIAGNOSTICS total = ROW_COUNT;
      RETURN total;
    END $expire$`);
}

export async function expireGardeningJournal(tx: DbTransaction, before: Date) {
  return (await tx.query<{ expired: number }>('SELECT expire_gardening_journal($1,$2) AS expired', [tx.learner, before])).rows[0]!.expired;
}
