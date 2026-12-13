import { listFactIds, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import cognitiveRebuttal from '@mangekyo/module-learner/facts/cognitive-rebuttal';
import type { TextbookMasteryEvidenceBatch, TextbookMasteryScope } from '@mangekyo/module-learner/views/textbook-mastery';
import { busWitnessOf, openFactOrNull, tryOr } from './validation.ts';

type RebuttalReader = Parameters<typeof openFactOrNull>[0] & { preloadFollowing?(ids: readonly FactId[]): Promise<void> };

export async function readMasteryRebuttals(
  tx: ReadTransaction, read: RebuttalReader, scope: Pick<TextbookMasteryScope, 'purpose' | 'asOf'>, concepts: ReadonlySet<string>,
  isUnavailable?: (error: unknown) => boolean,
) {
  const rebuttals: NonNullable<TextbookMasteryEvidenceBatch['rebuttals']>[number][] = [];
  if (!concepts.size) return rebuttals;
  const ids = await listFactIds(tx, { types: [cognitiveRebuttal.type], purpose: scope.purpose });
  if (ids.length) await read.preloadFollowing?.(ids);
  const cutoff = Date.parse(scope.asOf);
  for (const id of ids) {
    const fact = await openFactOrNull(read, id, { mode: 'following' }, isUnavailable);
    if (fact?.type !== cognitiveRebuttal.type) continue;
    const data = tryOr(() => cognitiveRebuttal.schema.parse(fact.value));
    if (data && concepts.has(data.conceptId) && Date.parse(data.declaredAt) <= cutoff) {
      rebuttals.push({ id, rev: fact.ref.rev, data, witness: busWitnessOf(fact, 'following') });
    }
  }
  return rebuttals;
}
