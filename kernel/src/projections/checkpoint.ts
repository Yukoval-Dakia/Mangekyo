import { queryRows } from '../db/insert.ts';
import type { DbTransaction, ReadTransaction } from '../db/types.ts';
import type { Tick } from '../declarations/ids.ts';

// Internal sufficient statistics are never a consumable slot outcome.
export const cognitionCheckpointSlot = 'kernel.cognitionCheckpoint';

// Publication needs a complete, uncapped set of identities, without the evidence payloads.
// A correction may supersede an assertion outside its own concept, even when storage-only.
export function conceptIdentities(
  tx: ReadTransaction, types: readonly string[], concepts: readonly string[], includeCorrections = false,
) {
  return queryRows<{ id: string; type: string; currentRev: number; accessEpoch: string; concept: string }>(tx,
    `SELECT f.id,f.type,f.current_rev AS "currentRev",f.access_epoch::text AS "accessEpoch",
       coalesce(r.data->>'conceptId',r.data#>>'{scope,object}','') AS concept
     FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type=ANY($2::text[]) AND f.retracted_rev IS NULL
       AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
       AND (btrim(coalesce(r.data->>'conceptId',r.data#>>'{scope,object}'))=ANY($3::text[])
         OR ($4 AND (r.data#>>'{supersedes,id}' IS NOT NULL OR r.data#>>'{belief,supersedes,id}' IS NOT NULL)))`,
    [tx.learner, types, concepts, includeCorrections]);
}

// The synchronous publisher already selected current under the learner lock. P3 recorded the
// head and both dependency roles. Enrol only the exact selections made by this publication.
export async function publishConceptCheckpoints(
  tx: DbTransaction, slotType: string, tick: Tick, ids: readonly string[],
  field: 'conceptId' | 'partition' = 'conceptId',
) {
  if (!ids.length) return;
  const scopes = await queryRows<{ concept: string }>(tx,
    `UPDATE slot_state s SET evidence_eligible=true
     FROM derivations d JOIN learners l ON l.id=d.learner_id
     JOIN projection_head h ON h.learner_id=l.id AND h.build_id=l.shadow_build
       AND h.slot_type=d.slot_type AND h.slot_key=d.slot_key AND h.derivation_id=d.id
       AND h.scope_key=kernel_projection_scope('storage',d.scope_keys)
     WHERE l.id=$1 AND d.slot_type=$2 AND d.id=ANY($4::text[]) AND d.effective_tick=$3
       AND d.lifecycle='effective' AND NOT d.is_shadow AND d.invalidated_tick IS NULL
       AND d.scope_keys ? $5::text AND d.freshness='current' AND d.selection_ended_tick IS NULL
       AND h.input_tick=d.gather_tick AND h.effective_tick=d.effective_tick AND h.input_tick=h.effective_tick
       AND h.lifecycle='effective' AND h.freshness='current' AND h.deletion_generation=l.projection_floor
       AND h.algorithm_version=d.deriver AND h.schema_version=1 AND h.extractor_version=2
       AND (l.active_build IS NULL OR l.active_build=h.build_id)
       AND h.coverage='complete' AND h.validated_auth_tick=l.auth_changed_tick
       AND (s.learner_id,s.slot_type,s.slot_key,s.current_id)=(l.id,d.slot_type,d.slot_key,d.id)
       AND s.scope_keys=d.scope_keys AND (NOT s.evidence_eligible OR NOT EXISTS (
         SELECT FROM scope_member m WHERE m.learner_id=l.id AND m.build_id=h.build_id
           AND m.slot_type=d.slot_type AND m.slot_key=d.slot_key AND m.valid_to_tick IS NULL
           AND m.scope_id=kernel_scope_id($2,'storage',jsonb_build_object($5::text,d.scope_keys->>($5::text)))
           AND m.eligible AND m.current_id=d.id))
     RETURNING s.scope_keys->>($5::text) AS concept`, [tx.learner, slotType, tick, ids, field]);
  if (scopes.length) await tx.query(
    `SELECT sync_range_scope_members($1,$2,'storage',jsonb_build_object($5::text,concept),$3)
     FROM unnest($4::text[]) concept`, [tx.learner, slotType, tick, [...new Set(scopes.map(s => s.concept))], field]);
}

type Checkpoint = {
  id: string; slotKey: string; concept: string; gatherTick: Tick; value: unknown; manifest: unknown;
  roots: string[];
};

// Return candidates, never an authorization decision. An empty or incomplete result needs
// the ledger. Lookup starts at the indexed scope, not at the learner's derivation history.
export function readConceptCheckpoints(
  tx: ReadTransaction, slotType: string, deriver: string, concepts: readonly string[], roots: readonly string[],
  assessments: readonly string[], field: 'conceptId' | 'partition' = 'conceptId',
) {
  return queryRows<Checkpoint>(tx,
    `SELECT d.id,d.slot_key AS "slotKey",c.concept,d.gather_tick::text AS "gatherTick",d.value,d.manifest,
       ARRAY(SELECT DISTINCT dep.input_key FROM dependency dep
         JOIN facts f ON f.learner_id=dep.learner_id AND f.id=dep.input_key
         JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE dep.learner_id=l.id AND dep.build_id=l.shadow_build
           AND dep.output_kind='derivation' AND dep.output_key=d.id AND dep.output_version='effective'
           AND dep.input_kind='fact' AND dep.role='evidence' AND dep.purpose='storage'
           AND dep.member_ordinal=0 AND dep.extractor_version=2 AND r.data->>'conceptId'=c.concept
           AND d.manifest->'inputs'->dep.input_ordinal->>'id'=dep.input_key
           AND f.type=ANY($5::text[]) AND f.current_rev::text=dep.input_version
           AND f.access_epoch=dep.input_epoch AND f.retracted_rev IS NULL
           AND (r.data->>'origin' IS DISTINCT FROM 'activity.workbookAttempt' OR EXISTS (
             SELECT FROM evidence_event e JOIN facts a ON (a.learner_id,a.id)=(e.learner_id,e.source_id)
             WHERE e.learner_id=l.id AND e.build_id=m.build_id AND e.source_id=r.data#>>'{source,id}'
               AND e.source_rev=a.current_rev AND e.source_epoch=a.access_epoch AND a.retracted_rev IS NULL
               AND a.type=r.data->>'origin' AND e.changed_tick<=h.input_tick
               AND e.event_kind='attempt' AND e.item_id=r.data->>'itemId' AND e.concept_id=c.concept
               AND e.extractor_version=2))) AS roots
     FROM learners l CROSS JOIN unnest($4::text[]) c(concept)
     JOIN scope_member m ON m.scope_id=kernel_scope_id($2,'storage',jsonb_build_object($7::text,c.concept))
     JOIN slot_state s USING (learner_id,slot_type,slot_key)
     JOIN derivations d ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.current_id)
     JOIN projection_head h ON (h.learner_id,h.build_id,h.slot_type,h.slot_key,h.derivation_id)=
       (m.learner_id,m.build_id,m.slot_type,m.slot_key,d.id)
     LEFT JOIN work w ON (w.learner_id,w.slot_type,w.slot_key)=(s.learner_id,s.slot_type,s.slot_key)
     WHERE l.id=$1 AND m.learner_id=l.id AND m.build_id=l.shadow_build AND m.slot_type=$2
       AND (l.active_build IS NULL OR l.active_build=m.build_id)
       AND m.valid_to_tick IS NULL AND m.valid_from_tick<=l.clock AND m.eligible AND m.current_id=d.id
       AND m.eligibility_tick<=l.clock AND m.member_changed_tick<=l.clock
       AND m.extractor_version=2 AND s.evidence_eligible AND s.last_error IS NULL AND s.pending='none'
       AND s.scope_keys=d.scope_keys AND d.scope_keys->>($7::text)=c.concept
       AND d.deriver=$3 AND d.lifecycle='effective' AND d.freshness='current' AND NOT d.is_shadow
       AND d.invalidated_tick IS NULL AND d.selection_ended_tick IS NULL AND d.manifest->>'purpose'='storage'
       AND h.scope_key=kernel_projection_scope('storage',d.scope_keys)
       AND h.lifecycle='effective' AND h.freshness='current' AND h.coverage='complete'
       AND h.algorithm_version=d.deriver AND h.schema_version=1 AND h.extractor_version=2
       AND h.generation=COALESCE(w.generation,0) AND h.deletion_generation=l.projection_floor
       AND h.validated_auth_tick=l.auth_changed_tick AND h.input_tick=d.gather_tick
       AND h.effective_tick=d.effective_tick AND h.input_tick=h.effective_tick AND h.input_tick<=l.clock
       AND h.input_tick>=l.projection_floor AND h.changed_tick<=l.clock
       AND jsonb_typeof(d.manifest->'inputs')='array' AND NOT EXISTS (
         SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.manifest->'inputs')='array'
           THEN d.manifest->'inputs' END) WITH ORDINALITY AS i(item,pos)
         CROSS JOIN (VALUES ('access'),('evidence')) AS roles(role)
         WHERE NOT EXISTS (SELECT FROM dependency p
           WHERE p.learner_id=l.id AND p.build_id=m.build_id AND p.output_kind='derivation'
             AND p.output_key=d.id AND p.output_version='effective' AND p.input_ordinal=i.pos-1
             AND p.member_ordinal=0 AND p.role=roles.role AND p.input_kind=i.item->>'kind'
             AND p.purpose='storage' AND p.mode=i.item->>'mode' AND p.extractor_version=2
             AND CASE p.input_kind WHEN 'fact' THEN p.input_key=i.item->>'id'
               AND p.input_version=i.item->>'rev' AND p.input_epoch::text=i.item->>'accessEpoch'
             WHEN 'slot' THEN p.input_version=i.item->>'derivationId'
               AND p.input_key=jsonb_build_array(i.item->>'slotType',i.item->>'slotKey')::text ELSE false END))
       AND EXISTS (SELECT FROM change_set x WHERE x.learner_id=l.id AND x.build_id=m.build_id
         AND x.tick=h.effective_tick AND x.changed_tick=x.tick AND x.source_kind='slot' AND x.change_kind='effective'
         AND x.source_key=jsonb_build_array(d.slot_type,d.slot_key)::text AND x.new_version=d.id
         AND NOT EXISTS (SELECT FROM change_set y
           WHERE y.learner_id=l.id AND y.build_id=m.build_id AND y.tick=x.tick
             AND y.ordinal>x.ordinal AND y.source_kind='fact'))
       AND NOT EXISTS (SELECT FROM facts f JOIN fact_revs r
         ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.learner_id=l.id AND f.type=ANY($5::text[]) AND f.retracted_rev IS NULL
           AND f.changed_tick>h.input_tick
           AND btrim(coalesce(r.data->>'conceptId',r.data#>>'{scope,object}'))=c.concept)
       AND NOT EXISTS (SELECT FROM facts f JOIN fact_revs r
         ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.learner_id=l.id AND f.type=ANY($6::text[]) AND f.changed_tick>h.input_tick
           AND f.retracted_rev IS NULL AND EXISTS (SELECT FROM dependency p
             WHERE p.learner_id=l.id AND p.build_id=m.build_id AND p.output_kind='derivation'
               AND p.output_key=d.id AND p.input_kind='fact' AND p.role='evidence'
               AND p.input_key=coalesce(r.data->>'attemptId',r.data#>>'{attempt,id}')))
       AND NOT EXISTS (SELECT FROM tombstones t WHERE t.learner_id=l.id AND t.kind='fact' AND t.id=d.slot_key)`,
    [tx.learner, slotType, deriver, concepts, roots, assessments, field]);
}
