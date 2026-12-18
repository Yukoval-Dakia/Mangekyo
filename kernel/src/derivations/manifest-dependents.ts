import { followingRevisionFloor, followingWitnessMatches } from '../commands/purpose-witness.ts';
import type { ReadTransaction } from '../db/types.ts';
import type { DerivationId, FactId } from '../declarations/ids.ts';


export type ManifestChange =
  | { readonly kind: 'fact-changed'; readonly factId: FactId; readonly scopedPurpose?: string }
  | { readonly kind: 'slot-replaced'; readonly previousDerivationId: DerivationId }
  | { readonly kind: 'derivation-invalidated'; readonly derivationId: DerivationId }
  | { readonly kind: 'derivation-published'; readonly derivationId: DerivationId };

export type ManifestDependent = { readonly derivationId: DerivationId } & (
  | { readonly effect: 'stale'; readonly reason: 'fact-revision-changed' | 'fact-access-changed' | 'following-slot-replaced' | 'slot-derivation-invalidated' | 'range-member-invalidated' }
  | { readonly effect: 'behind'; readonly reason: 'asof-slot-replaced' | 'range-member-replaced' | 'range-member-added' }
);

const dependents = `SELECT id, manifest FROM derivations
  WHERE learner_id=$1 AND manifest @> jsonb_build_object('learner', $1::text) AND NOT is_shadow AND invalidated_tick IS NULL
    AND (lifecycle='candidate' OR (lifecycle IN ('effective','superseded') AND effective_tick IS NOT NULL))`;

const scopedFollowingChanged = `NOT ${followingWitnessMatches('fact',
  followingRevisionFloor('fact', "(dependent.manifest->>'purpose')"),
  "(entry.input->>'rev')::int", "(entry.input->>'accessEpoch')")}`;

const factDependents = (scoped: boolean) => `WITH dependents AS (${dependents}),
  changed_fact AS (
    SELECT learner_id, id, current_rev, access_epoch, retracted_rev, jsonb_build_object('kind','fact','id',id) AS ref
    FROM facts WHERE learner_id=$1 AND id=$2
  )
  SELECT DISTINCT dependent.id AS "derivationId", 'stale' AS effect,
    CASE WHEN fact_access.changed THEN 'fact-access-changed' ELSE 'fact-revision-changed' END AS reason
  FROM changed_fact AS fact
  JOIN dependents AS dependent ON (dependent.manifest->'inputs') @> jsonb_build_array(fact.ref)
  CROSS JOIN LATERAL jsonb_array_elements(dependent.manifest->'inputs') AS entry(input)
  CROSS JOIN LATERAL (VALUES (fact.retracted_rev IS NOT NULL OR entry.input->>'accessEpoch' <> fact.access_epoch::text)) AS fact_access(changed)
  WHERE entry.input @> fact.ref AND ${scoped
    ? `(fact.retracted_rev IS NOT NULL OR CASE WHEN entry.input->>'mode'='following' THEN ${scopedFollowingChanged} ELSE fact_access.changed END)`
    : `(fact_access.changed OR (entry.input->>'mode'='following' AND entry.input->'rev' <> to_jsonb(fact.current_rev)))`}
  ORDER BY dependent.id, reason`;

const derivationDependents = `WITH dependents AS (${dependents}),
  source AS (
    SELECT jsonb_build_object('kind','slot','slotType',slot_type,'slotKey',slot_key,'derivationId',id) AS slot_input,
      jsonb_build_object('kind','range','slotType',slot_type,'members',jsonb_build_array(jsonb_build_object('slotKey',slot_key,'derivationId',id))) AS range_input
    FROM derivations WHERE learner_id=$1 AND id=$2 AND NOT is_shadow
  )
  SELECT dependent.id AS "derivationId", hit.effect, hit.reason FROM source
  CROSS JOIN LATERAL (VALUES
    ('slot-replaced', 'stale', 'following-slot-replaced', source.slot_input || '{"mode":"following"}'::jsonb),
    ('slot-replaced', 'behind', 'asof-slot-replaced', source.slot_input || '{"mode":"asof"}'::jsonb),
    ('slot-replaced', 'behind', 'range-member-replaced', source.range_input),
    ('derivation-invalidated', 'stale', 'slot-derivation-invalidated', source.slot_input),
    ('derivation-invalidated', 'stale', 'range-member-invalidated', source.range_input)
  ) AS hit(change_kind, effect, reason, input)
  JOIN dependents AS dependent ON (dependent.manifest->'inputs') @> jsonb_build_array(hit.input)
  WHERE hit.change_kind=$3 ORDER BY dependent.id, hit.reason`;

const rangeSubscribers = `WITH dependents AS (${dependents}),
  published AS (
    SELECT source.effective_tick, source.scope_keys, jsonb_build_object('kind','range','slotType',source.slot_type) AS ref,
      jsonb_build_array(jsonb_build_object('slotKey',source.slot_key,'derivationId',source.id)) AS member
    FROM derivations AS source
    JOIN slot_state AS slot ON (slot.learner_id,slot.slot_type,slot.slot_key,slot.current_id)=(source.learner_id,source.slot_type,source.slot_key,source.id)
    WHERE source.learner_id=$1 AND source.id=$2 AND source.lifecycle='effective' AND source.invalidated_tick IS NULL
      AND NOT source.is_shadow AND slot.evidence_eligible
  )
  SELECT DISTINCT dependent.id AS "derivationId", 'behind' AS effect, 'range-member-added' AS reason
  FROM published JOIN dependents AS dependent ON (dependent.manifest->'inputs') @> jsonb_build_array(published.ref)
  CROSS JOIN LATERAL jsonb_array_elements(dependent.manifest->'inputs') AS entry(input)
  WHERE entry.input @> published.ref AND published.scope_keys @> (entry.input->'scope')
    AND (entry.input->>'watermark')::bigint < published.effective_tick AND NOT ((entry.input->'members') @> published.member)
  ORDER BY dependent.id`;

export async function findManifestDependents(tx: ReadTransaction, change: ManifestChange): Promise<readonly ManifestDependent[]> {
  if (change.kind === 'fact-changed') {
    return (await tx.query<ManifestDependent>(factDependents(change.scopedPurpose !== undefined), [tx.learner, change.factId])).rows;
  }
  if (change.kind === 'derivation-published') {
    return (await tx.query<ManifestDependent>(rangeSubscribers, [tx.learner, change.derivationId])).rows;
  }
  const id = change.kind === 'slot-replaced' ? change.previousDerivationId : change.derivationId;
  return (await tx.query<ManifestDependent>(derivationDependents, [tx.learner, id, change.kind])).rows;
}

const factDependentsBatchSql = `WITH dependents AS (${dependents}),
  changed_facts AS (
    SELECT learner_id, id, current_rev, access_epoch, retracted_rev, jsonb_build_object('kind','fact','id',id) AS ref
    FROM facts WHERE learner_id=$1 AND id=ANY($2::text[])
  )
  SELECT DISTINCT dependent.id AS "derivationId", 'stale' AS effect,
    CASE WHEN fact_access.changed THEN 'fact-access-changed' ELSE 'fact-revision-changed' END AS reason
  FROM changed_facts AS fact
  JOIN dependents AS dependent ON (dependent.manifest->'inputs') @> jsonb_build_array(fact.ref)
  CROSS JOIN LATERAL jsonb_array_elements(dependent.manifest->'inputs') AS entry(input)
  CROSS JOIN LATERAL (VALUES (fact.retracted_rev IS NOT NULL OR entry.input->>'accessEpoch' <> fact.access_epoch::text)) AS fact_access(changed)
  WHERE entry.input @> fact.ref AND (fact_access.changed
    OR (entry.input->>'mode'='following' AND entry.input->'rev' <> to_jsonb(fact.current_rev)))
  ORDER BY dependent.id, reason`;

export async function findFactDependentsBatch(
  tx: ReadTransaction, factIds: readonly FactId[],
): Promise<readonly ManifestDependent[]> {
  if (!factIds.length) return [];
  return (await tx.query<ManifestDependent>(factDependentsBatchSql, [tx.learner, factIds])).rows;
}

const invalidatedDependentsBatchSql = `WITH dependents AS (${dependents}),
  sources AS (
    SELECT id, slot_type, slot_key FROM derivations WHERE learner_id=$1 AND id=ANY($2::text[]) AND NOT is_shadow
  ),
  hits AS (
    SELECT id AS source_id, 'stale' AS effect, 'slot-derivation-invalidated' AS reason,
      jsonb_build_object('kind','slot','slotType',slot_type,'slotKey',slot_key,'derivationId',id) AS input
    FROM sources
    UNION ALL
    SELECT id, 'stale', 'range-member-invalidated',
      jsonb_build_object('kind','range','slotType',slot_type,
        'members',jsonb_build_array(jsonb_build_object('slotKey',slot_key,'derivationId',id)))
    FROM sources
  )
  SELECT dependent.id AS "derivationId", hit.effect, hit.reason
  FROM hits AS hit
  JOIN dependents AS dependent ON (dependent.manifest->'inputs') @> jsonb_build_array(hit.input)
  ORDER BY dependent.id, hit.reason`;

export async function findDerivationInvalidatedBatch(
  tx: ReadTransaction, derivationIds: readonly string[],
): Promise<readonly ManifestDependent[]> {
  if (!derivationIds.length) return [];
  return (await tx.query<ManifestDependent>(invalidatedDependentsBatchSql, [tx.learner, derivationIds])).rows;
}
