import { commandId, factId, type LearnerId } from '../src/declarations/ids.ts';
import type { FactWrite, Json } from '../src/declarations/types.ts';
import { applyFactWrites } from '../src/commands/writes.ts';
import type { Db } from '../src/db/types.ts';

/** Seed arbitrary evidence types while exercising the kernel's transactional writes and access epochs. */
export const factWriter = (db: Db, scope: { learner: LearnerId; purpose: string }) =>
  (writes: readonly FactWrite[], n: number) => db.tx(scope, tx => tx.withLearnerWrite(tick =>
    applyFactWrites(tx, tick, writes, {actor: 'learner', purpose: scope.purpose, commandId: commandId(factId(String(n).padStart(26, '0')))},
      type => ({type, schema: {parse: (value: Json) => value}}))));
