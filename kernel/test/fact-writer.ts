import { commandId, factId, type FactId, type LearnerId, type Tick } from '../src/declarations/ids.ts';
import type { FactWrite, Json } from '../src/declarations/types.ts';
import { applyFactWrites } from '../src/commands/writes.ts';
import type { Db, DbTransaction, LearnerScope } from '../src/db/types.ts';
import { eraseOriginal } from '../src/lifecycle.ts';
import { newUlid } from '../src/work/identity.ts';

/** Exercise transactional writes and access epochs for arbitrary evidence types. */
export const applyEvidence = (
  tx: DbTransaction, tick: Tick, writes: readonly FactWrite[], purpose = 'storage', id: string = newUlid(),
) => applyFactWrites(tx, tick, writes, { actor: 'learner', purpose, commandId: commandId(id) },
  type => ({ type, schema: { parse: (value: Json) => value } }));

export const factWriter = (db: Db, scope: { learner: LearnerId; purpose: string }) =>
  (writes: readonly FactWrite[], n: number) => db.tx(scope, tx => tx.withLearnerWrite(tick =>
    applyEvidence(tx, tick, writes, scope.purpose, factId(String(n).padStart(26, '0')))));

export const eraseFact = (db: Db, scope: LearnerScope, root: FactId, expectedRev = 1) =>
  eraseOriginal(db, scope, { actor: 'learner', root, expectedRev, requestId: commandId(newUlid()), confirmed: true },
    async () => ({ ids: [root], commandTypes: [] }), async () => {});

// Exercise database triggers in the caller's tick, including the order of the head and revision inserts.
export async function insertStorageFact(
  tx: DbTransaction, tick: Tick, id: string, type: string, data: object, command: string,
) {
  await tx.insert('facts', {
    learner_id: tx.learner, id, type, current_rev: 1, created_tick: tick, changed_tick: tick,
  });
  await tx.insert('fact_revs', {
    learner_id: tx.learner, fact_id: id, rev: 1, tick, kind: 'value', author: 'learner', command_id: command,
    purpose: ['storage'], sticky: false, data: JSON.stringify(data),
  });
}
