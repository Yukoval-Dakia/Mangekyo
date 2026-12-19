import {
  createPropagationHooks, derivationId, storeSettledValue, type DbTransaction, type ManifestInput, type Tick,
} from '../src/index.ts';
import { newUlid } from '../src/work/identity.ts';

export async function publishEvidence(tx: DbTransaction, tick: Tick, slotType: string, inputs: ManifestInput[]) {
  const id = derivationId(newUlid());
  const key = 'a';
  await storeSettledValue(tx, tick, {
    kind: 'publish', previous: null, id, deriver: 'test/v1',
    slotType, key, scope: {}, value: { kind: 'value', value: 'derived' },
    manifest: { version: 1, learner: tx.learner, purpose: 'teaching', gatherTick: tick, inputs },
  }, createPropagationHooks([]));
  await tx.query('UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type=$2',
    [tx.learner, slotType]);
  return { slotType, slotKey: key, derivationId: id };
}
