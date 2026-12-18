import { recordRetrievalUseInDb } from '@mangekyo/kernel';
import { asReadTx, type RetrievalTransaction } from './types.ts';

type RetrievalScene = 'companion_turn' | 'classroom_prep' | 'today_plan';
type Feedback = 'used' | 'unused' | 'hold' | 'forget' | 'posttest_positive' | 'posttest_negative';
type Reference = { id: string; rev: number };

export async function recordMemoryUtilization(
  tx: RetrievalTransaction,
  scene: RetrievalScene,
  eventSource: string,
  suggestions: readonly { fact: Reference; feedback: Feedback }[],
) {
  await recordRetrievalUseInDb(
    asReadTx(tx),
    suggestions.map(({ fact, feedback }) => ({ factId: fact.id, rev: fact.rev, eventSource, scene, feedback })),
  );
}

type Exposure = Reference & {
  readonly epoch: string;
  readonly quotation?: { readonly start: number; readonly end: number; readonly text: string };
};
/** Score only evidence that survived the final presentation. A navigation
 * link alone cannot make a recalled item more likely to be retrieved. */
export function teachingMemoryUse(exposures: readonly Exposure[], message: string) {
  const versions = Map.groupBy(exposures, fact => fact.id);
  const items: { fact: Reference; feedback: 'used' | 'unused' }[] = [];
  for (const [id, refs] of versions) {
    const rev = refs[0]!.rev;
    if (refs.some(ref => ref.rev !== rev || ref.epoch !== refs[0]!.epoch)) continue;
    const used = refs.some(({ quotation: q }) => q && q.start >= 0 && q.end > q.start &&
      q.end <= message.length && message.slice(q.start, q.end) === q.text);
    items.push({ fact: { id, rev }, feedback: used ? 'used' : 'unused' });
  }
  return items;
}
