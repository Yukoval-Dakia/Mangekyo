import { queryOne, queryRows } from '../db/insert.ts';
import type { ReadTransaction } from '../db/types.ts';
import type { Tick } from '../declarations/ids.ts';
import { LifecycleError } from '../lifecycle.ts';
import { revalidateManifestBatch, type BatchManifestRequest } from '../derivations/batch-revalidate.ts';
import type { ManifestVerdict } from '../derivations/manifest.ts';

export type AuthBarrierVerdict = Readonly<{
  valid: boolean; authChangedTick: Tick; verdicts: readonly ManifestVerdict[];
}>;

export const readAuthChangedTick = async (tx: ReadTransaction): Promise<Tick> => {
  const row = await queryOne<{ tick: string }>(tx,
    'SELECT auth_changed_tick::text AS tick FROM learners WHERE id=$1', [tx.learner]);
  if (!row) throw new Error('Learner does not exist');
  return row.tick as Tick;
};

/** Recheck the complete witness closure in one snapshot. Lagging results never skip their sources. */
export async function verifyManifestAuth(
  tx: ReadTransaction, manifests: readonly BatchManifestRequest[],
): Promise<AuthBarrierVerdict> {
  const authChangedTick = await readAuthChangedTick(tx);
  const verdicts = await revalidateManifestBatch(tx, manifests);
  return { valid: verdicts.every(verdict => verdict.kind === 'valid'), authChangedTick, verdicts };
}

export async function assertManifestAuth(
  tx: ReadTransaction, manifests: readonly BatchManifestRequest[], purpose?: string,
): Promise<AuthBarrierVerdict> {
  const requests = manifests.map(request => {
    const resolved = request.purpose ?? purpose;
    return resolved === undefined ? { manifest: request.manifest } : { manifest: request.manifest, purpose: resolved };
  });
  const verdict = await verifyManifestAuth(tx, requests);
  if (!verdict.valid) {
    throw new LifecycleError(409, '授权状态已变化，请重新读取。', 'auth_barrier_stale');
  }
  return verdict;
}

/** Advance a projection watermark only when its derivation and the barrier still match. */
export async function advanceProjectionAuth(
  tx: ReadTransaction, slotType: string, slotKey: string, derivationId: string, barrier: Tick,
): Promise<boolean> {
  const result = await tx.query(
    `UPDATE projection_head SET validated_auth_tick=GREATEST(validated_auth_tick,$5::bigint),
       changed_tick=GREATEST(changed_tick,$5::bigint)
     WHERE learner_id=$1 AND build_id=(SELECT shadow_build FROM learners WHERE id=$1)
       AND slot_type=$2 AND slot_key=$3 AND derivation_id=$4
       AND lifecycle='effective' AND freshness='current'
       AND EXISTS (SELECT 1 FROM learners l WHERE l.id=$1 AND l.auth_changed_tick=$5::bigint)`,
    [tx.learner, slotType, slotKey, derivationId, barrier],
  );
  return result.rowCount === 1;
}

/** Check whether every retained auth-affecting change since a watermark lies outside a witness set. */
export async function proveAuthDisjoint(
  tx: ReadTransaction, since: Tick, witnessIds: readonly string[], selectionKeys: readonly string[] = [],
): Promise<{ disjoint: boolean; authChangedTick: Tick; facts: readonly string[]; selections: readonly string[] }> {
  const authChangedTick = await readAuthChangedTick(tx);
  const learner = await queryOne<{ build: string; projectionFloor: string }>(tx,
    'SELECT shadow_build::text AS build, projection_floor::text AS "projectionFloor" FROM learners WHERE id=$1', [tx.learner]);
  if (!learner) throw new Error('Learner does not exist');
  if (BigInt(authChangedTick) <= BigInt(since)) return { disjoint: true, authChangedTick, facts: [], selections: [] };
  if (BigInt(since) < BigInt(learner.projectionFloor)) {
    return { disjoint: false, authChangedTick, facts: [], selections: [] };
  }
  const hits = await queryRows<{ source_kind: string; source_key: string; scope_key: string | null; change_kind: string }>(tx,
    `SELECT DISTINCT source_kind, source_key, scope_key, change_kind FROM change_set
     WHERE learner_id=$1 AND build_id=$2 AND tick>$3::bigint AND tick<=$4::bigint
       AND ((source_kind='fact'
             AND change_kind IN ('revoke','grant','correction','restore','retract','hold','release','epoch','erase','receipt','gap')
             AND (source_key=ANY($5::text[])
               OR (change_kind IN ('hold','release') AND scope_key=ANY($5::text[]))))
         OR (source_kind IN ('selection','denial')
             AND change_kind IN ('revoke','grant','epoch','erase','receipt','gap')
             AND source_key=ANY($6::text[]))
         OR source_kind IN ('lifecycle','coverage'))`,
    [tx.learner, learner.build, since, authChangedTick, witnessIds, selectionKeys]);
  return {
    disjoint: hits.length === 0, authChangedTick,
    facts: [...new Set(hits.filter(hit => hit.source_kind === 'fact').map(hit =>
      hit.change_kind === 'hold' || hit.change_kind === 'release' ? (hit.scope_key ?? hit.source_key) : hit.source_key))],
    selections: [...new Set(hits.filter(hit => hit.source_kind !== 'fact').map(hit => hit.source_key))],
  };
}
