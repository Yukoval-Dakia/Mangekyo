import { isFactUnavailable } from '../commands/errors.ts';
import { updateOrInsert } from '../db/insert.ts';
import { withLearnerLock } from '../db/learner.ts';
import type { Db, DbTransaction } from '../db/types.ts';
import type { defineDeriver } from '../declarations/define.ts';
import { derivationId, type DerivationId, type Tick } from '../declarations/ids.ts';
import { stableId } from '../declarations/random.ts';
import type { Json, JsonObject, SlotRef } from '../declarations/types.ts';
import type { CandidateHooks } from './candidate.ts';
import { gatherSnapshot } from './gather.ts';
import type { Manifest } from './manifest.ts';
import { createPropagationHooks } from './propagation.ts';
import { revalidateManifest } from './revalidate.ts';

type Selection = {
  readonly slotType: SlotRef['type'];
  readonly key: SlotRef['key'];
  readonly id: DerivationId;
  readonly deriver: string;
  readonly scope: JsonObject;
  readonly value: Json;
  readonly manifest: Manifest;
} & (
  | { readonly kind: 'publish'; readonly previous: DerivationId | null }
  | { readonly kind: 'carry' }
);

/** Commit a synchronous result under the caller's learner lock and publication tick. */
export async function storeSettledValue(
  tx: DbTransaction, tick: Tick, selection: Selection, hooks: CandidateHooks,
) {
  const { slotType, key, id, deriver, manifest } = selection;
  if (manifest.learner !== tx.learner) throw new Error('Result manifest belongs to another learner');
  const previous = selection.kind === 'publish' ? selection.previous : null;
  if (previous) await tx.query(
    `UPDATE derivations SET lifecycle='superseded',selection_ended_tick=$3
     WHERE learner_id=$1 AND id=$2`, [tx.learner, previous, tick],
  );
  const scope = JSON.stringify(selection.scope);
  await tx.insert('derivations', {
    learner_id: tx.learner, id, slot_type: slotType, slot_key: key, deriver,
    scope_keys: scope, value: JSON.stringify(selection.value),
    lifecycle: 'effective', freshness: 'current', is_shadow: false,
    gather_tick: manifest.gatherTick, effective_tick: tick, manifest: JSON.stringify(manifest),
  });
  const values = [tx.learner, slotType, key, id, tick];
  if (selection.kind === 'carry') {
    await tx.query(
      `UPDATE slot_state SET current_id=$4,last_id=$4,changed_tick=$5,last_error=NULL
       WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`, values,
    );
  } else {
    await updateOrInsert(tx, () => tx.query(
      `UPDATE slot_state SET current_id=$4,last_id=$4,changed_tick=$5
       WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`, values,
    ), 'slot_state', {
      learner_id: tx.learner, slot_type: slotType, slot_key: key,
      current_id: id, last_id: id, changed_tick: tick, scope_keys: scope,
    }, ['learner_id', 'slot_type', 'slot_key']);
  }
  await hooks.onSlotChanged(tx, tick, {
    kind: 'effective', slot: { learner: tx.learner, type: slotType, key },
    id, previousCurrent: previous, freshness: 'current',
  });
}

/** Run an effect-free lazy derivation and settle it only while its inputs are current. */
export function createSettledDerivation<Key, Input extends Json, Value extends Json>(
  db: Db, scope: Parameters<typeof gatherSnapshot>[1],
  deriver: Pick<ReturnType<typeof defineDeriver<Key, Input, Value>>, 'name' | 'version' | 'slot' | 'gather' | 'derive'>,
) {
  const hooks = createPropagationHooks([]);
  return async (key: string, input: Key, isRequestedValue: (value: Value) => boolean): Promise<Value | undefined> => {
    try {
      const { manifest, plan } = await gatherSnapshot(db, scope, ctx => deriver.gather(ctx, input));
      if (plan.kind !== 'input') return;
      if (plan.effects.length) throw new Error('A synchronous derivation cannot request effects');
      const outcome = await deriver.derive(plan.data as Input);
      if (outcome.kind !== 'value' || !isRequestedValue(outcome.value)) return;
      const inputs = manifest.inputs.map(item => JSON.stringify(item)).sort();
      const basis = stableId(deriver.name, deriver.version, scope.purpose, key, ...inputs);
      return await withLearnerLock(db, scope, async tx => {
        const valid = await revalidateManifest(tx, manifest);
        if (valid.kind !== 'valid' || valid.freshness !== 'current') return;
        const { rows: [current] } = await tx.query<{ id: string; basis: string | null }>(
          `SELECT d.id, d.scope_keys->>'basis' AS basis FROM slot_state s JOIN derivations d
           ON (d.learner_id,d.id)=(s.learner_id,s.current_id) WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=$3`,
          [tx.learner, deriver.slot, key]);
        if (current?.basis === basis) return outcome.value;
        await tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
          kind: 'publish', previous: current ? derivationId(current.id) : null,
          slotType: deriver.slot, key, id: derivationId(stableId(basis, tick)), deriver: deriver.name,
          scope: { basis }, manifest, value: outcome,
        }, hooks));
        return outcome.value;
      });
    } catch (error) {
      if (!isFactUnavailable(error)) throw error;
      return undefined;
    }
  };
}
