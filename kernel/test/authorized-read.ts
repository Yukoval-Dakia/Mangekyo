import {
  createPropagationHooks, derivationId, factId, learnerId, storeSettledValue,
  type DbTransaction, type ManifestInput, type Revision, type Tick,
} from '../src/index.ts';
import { newUlid } from '../src/work/identity.ts';
import type { Db } from '../src/db/types.ts';
import { factWriter } from './fact-writer.ts';
import { withLearnerDatabase } from './learner-database.ts';

export const actor = { purpose: 'teaching', recipient: 'model', maySend: () => true } as const;
export const teaching = ['storage', 'teaching'];
export const first = { mode: 'pinned', rev: 1 as Revision } as const;

export function noteEvidence() {
  const learner = learnerId(newUlid()), id = factId(newUlid());
  const scope = { learner, purpose: 'storage' };
  const fact: ManifestInput = { kind: 'fact', id, ...first, accessEpoch: '0' as Tick };
  const hold = () => ({
    kind: 'create', id: factId(newUlid()), factType: 'companion.memoryHold',
    data: { target: id, held: true }, purpose: ['storage'],
  } as const);
  const withNote = (purpose: string[], run: (db: Db, write: ReturnType<typeof factWriter>) => Promise<void>,
    postgres = true) => withLearnerDatabase(learner, async db => {
    const write = factWriter(db, scope);
    await write([{ kind: 'create', id, factType: 'note.entry', data: 'original', purpose }], 1);
    await run(db, write);
  }, { postgres });
  return { learner, scope, id, fact, hold, withNote };
}

export const eligible = (tx: DbTransaction, type: string) =>
  tx.query('UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type=$2', [tx.learner, type]);

export function publisher(tx: DbTransaction, tick: Tick) {
  return (slotType: string, key: string, id: string, value: string, inputs: ManifestInput[],
    scope: Record<string, string> = {}, options: { previous?: string; purpose?: string } = {}) =>
    storeSettledValue(tx, tick, {
      kind: 'publish', slotType, key, id: derivationId(id), deriver: 'test/v1', scope,
      previous: options.previous ? derivationId(options.previous) : null, value: { kind: 'value', value },
      manifest: { version: 1, learner: tx.learner, purpose: options.purpose ?? 'storage', gatherTick: tick, inputs },
    }, createPropagationHooks([]));
}

export async function publishEvidence(tx: DbTransaction, tick: Tick, slotType: string, inputs: ManifestInput[]) {
  const id = derivationId(newUlid());
  await publisher(tx, tick)(slotType, 'a', id, 'derived', inputs, {}, { purpose: 'teaching' });
  await eligible(tx, slotType);
  return { slotType, slotKey: 'a', derivationId: id };
}
