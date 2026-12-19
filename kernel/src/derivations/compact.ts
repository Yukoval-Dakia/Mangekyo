import { queryOne } from '../db/insert.ts';
import { withLearnerLock } from '../db/learner.ts';
import { learnerId, type Db, type ReadTransaction } from '../db/types.ts';
import { hasTurnStreamTable } from '../work/work-queries.ts';

type Options = Readonly<{ learnerId: string; keepRecentPerSlot?: number; batchLimit?: number }>;
type Batch = {
  clock: string; build: string; floor: string; ids: string[]; keptActive: number;
};

// Payloads can pin versions under domain-specific keys (including a paper's extraction).
// Match whole scalar IDs only. Never return payloads to the maintenance caller.
const payloadIds = `SELECT item #>> '{}' FROM payloads
  CROSS JOIN LATERAL jsonb_path_query(payload, 'strict $.** ? (@.type() == "string")') item
  WHERE length(item #>> '{}')=26`;

// These references can change without advancing the publication clock, notably a streaming draft.
async function runningReferences(tx: ReadTransaction) {
  const stream = await hasTurnStreamTable(tx)
    ? 'UNION ALL SELECT manifest FROM studio_turn_stream WHERE learner_id=$1' : '';
  return `WITH open_work AS (
      SELECT gather,gather_manifest,spec,slot_key,result_id,payload_sources,erasure_basis FROM work
      WHERE learner_id=$1 AND state IN ('pending','ready','waiting','blocked')
    ), unsettled AS (
      SELECT owner_kind,owner_id,input_basis,input,result FROM effects
      WHERE learner_id=$1 AND state IN ('started','unknown')
    ), pending AS (
      SELECT source_derivation_id,input FROM proposals WHERE learner_id=$1 AND state='pending'
    ), payloads(payload) AS (
      SELECT jsonb_build_array(gather,gather_manifest,spec,slot_key,result_id,payload_sources,erasure_basis)
        FROM open_work
      UNION ALL SELECT jsonb_build_array(input_basis,input,result) FROM unsettled
      UNION ALL SELECT input FROM pending
      UNION ALL SELECT jsonb_build_array(input,checkpoint) FROM durable_jobs WHERE learner_id=$1 AND status='running'
      ${stream}
    )
    SELECT gather->>'id' FROM open_work
    UNION ALL SELECT owner_id FROM unsettled WHERE owner_kind='derivation'
    UNION ALL SELECT source_derivation_id FROM pending
    UNION ALL ${payloadIds}`;
}

// Plan outside the learner lock. Even an old dependent pins its inputs until it has itself
// been removed. This preserves every surviving manifest's transitive erasure path, including
// range members and pins whose reverse index is missing during projection recovery.
async function planBatch(tx: ReadTransaction, keep: number, limit: number) {
  return queryOne<Batch>(tx, `
    WITH running(id) AS (${await runningReferences(tx)}),
    payloads(payload) AS (
      SELECT data FROM fact_revs WHERE learner_id=$1
      UNION ALL SELECT scope_keys FROM slot_state WHERE learner_id=$1
    ), range_witness AS (
      -- Both revalidators test whether a matching scope has *ever* published after a watermark.
      SELECT DISTINCT ON (slot_type,scope_keys) id FROM derivations
      WHERE learner_id=$1 AND NOT is_shadow AND effective_tick IS NOT NULL
      ORDER BY slot_type,scope_keys,effective_tick DESC,effective_order DESC NULLS LAST,id DESC
    ), pins(id) AS (
      SELECT id FROM running
      UNION ALL SELECT id FROM range_witness
      UNION ALL SELECT id FROM derivations WHERE learner_id=$1 AND lifecycle IN ('effective','candidate')
      UNION ALL SELECT current_id FROM slot_state WHERE learner_id=$1
      UNION ALL SELECT last_id FROM slot_state WHERE learner_id=$1
      UNION ALL SELECT derivation_id FROM projection_head WHERE learner_id=$1
      UNION ALL SELECT current_id FROM scope_member WHERE learner_id=$1 AND valid_to_tick IS NULL
      UNION ALL SELECT source_derivation_id FROM fact_revs WHERE learner_id=$1
      UNION ALL SELECT input_version FROM dependency WHERE learner_id=$1 AND input_kind='slot'
      UNION ALL SELECT jsonb_path_query(manifest,'$.inputs[*].**.derivationId') #>> '{}'
        FROM derivations WHERE learner_id=$1
      UNION ALL ${payloadIds}
    ), protected AS MATERIALIZED (
      SELECT DISTINCT d.id FROM pins p JOIN derivations d ON d.learner_id=$1 AND d.id=p.id
    ), history AS (
      SELECT id,coalesce(effective_tick,gather_tick) AS stamp,
        row_number() OVER (PARTITION BY slot_type,slot_key
          ORDER BY coalesce(effective_tick,gather_tick) DESC,effective_order DESC NULLS LAST,id DESC) AS position
      FROM derivations WHERE learner_id=$1 AND NOT is_shadow AND lifecycle IN ('superseded','failed')
    )
    SELECT clock::text,shadow_build::text AS build,projection_floor::text AS floor,
      (SELECT count(*)::int FROM protected) AS "keptActive",
      ARRAY(SELECT h.id FROM history h WHERE position>$2 AND NOT EXISTS (
        SELECT FROM protected p WHERE p.id=h.id
      ) ORDER BY stamp,id LIMIT $3) AS ids
    FROM learners WHERE id=$1`, [tx.learner, keep, limit]);
}

/**
 * Explicit host maintenance, one atomic batch. Keep the newest historical rows in addition
 * to current results. keptActive counts distinct effective, candidate or referenced rows,
 * excluding rows retained solely by the window. Repeat until prunedDerivations is zero.
 */
export async function compactSupersededDerivations(db: Db, options: Options) {
  const { keepRecentPerSlot: keep = 3, batchLimit: limit = 128 } = options;
  if (!Number.isSafeInteger(keep) || keep < 1) throw new RangeError('Invalid derivation retention');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512) throw new RangeError('Invalid compaction batch');
  const scope = { learner: learnerId(options.learnerId) };
  const batch = await db.snapshot(scope, tx => planBatch(tx, keep, limit));
  if (!batch) throw new Error('Learner does not exist');
  const { ids, keptActive } = batch;
  if (!ids.length) return { prunedDerivations: 0, prunedDependencies: 0, keptActive };

  return withLearnerLock(db, scope, async tx => {
    // Match rebuild_shadow's publication lock. Never wait here: the builder takes the row lock last.
    const fence = await queryOne<{ acquired: boolean }>(tx, `
      SELECT pg_try_advisory_xact_lock(7264042,hashtext(jsonb_build_array(current_schema(),id,'shadow')::text))
        AS acquired FROM learners
      WHERE id=$1 AND clock=$2 AND shadow_build=$3 AND projection_floor=$4`,
    [tx.learner, batch.clock, batch.build, batch.floor]);
    if (!fence?.acquired) throw new Error('Learner or projection changed, retry compaction');

    const result = await queryOne<{ prunedDerivations: number; prunedDependencies: number }>(tx, `
      WITH running(id) AS (${await runningReferences(tx)}),
      pruned AS (
        DELETE FROM derivations d WHERE learner_id=$1 AND id=ANY($2::text[])
          AND NOT is_shadow AND lifecycle IN ('superseded','failed')
          AND NOT EXISTS (SELECT FROM running r WHERE r.id=d.id)
          AND NOT EXISTS (SELECT FROM projection_head WHERE learner_id=$1 AND derivation_id=d.id)
          AND NOT EXISTS (
            SELECT FROM dependency ref WHERE ref.learner_id=$1 AND ref.build_id=$3 AND ref.input_kind='slot'
              AND ref.input_key=jsonb_build_array(d.slot_type,d.slot_key)::text AND ref.input_version=d.id
          )
        RETURNING id,greatest(effective_tick,selection_ended_tick,invalidated_tick) AS through
      ), edges AS (
        DELETE FROM dependency e USING pruned p
        WHERE e.learner_id=$1 AND e.output_kind='derivation' AND e.output_key=p.id RETURNING 1
      ), coverage AS (
        -- ADR-0051 §2.8: the next rebuild must report the missing prefix, even after a crash.
        UPDATE learners SET projection_floor=(SELECT max(through) FROM pruned)
        WHERE id=$1 AND projection_floor<(SELECT max(through) FROM pruned)
      )
      SELECT (SELECT count(*)::int FROM pruned) AS "prunedDerivations",
        (SELECT count(*)::int FROM edges) AS "prunedDependencies"`, [tx.learner, ids, batch.build]);
    if (result?.prunedDerivations !== ids.length) throw new Error('Derivation references changed, retry compaction');
    return { ...result, keptActive };
  });
}
