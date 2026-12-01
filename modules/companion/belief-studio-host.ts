import { createAuthorizedFactReader, factId, readable, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/facts/learning-attempt-read';
import { posttestSubmissionType } from '@mangekyo/module-activity/facts/retention-posttest';
import { workbookAttemptType } from '@mangekyo/module-activity/facts/workbook-values';
import { objectiveBeliefEvidence } from './belief.ts';
import { memoryAssertionType } from './memory-assertion.ts';
import { checkMemoryClaimsCurrent } from './memory-overview.ts';
import { opensCitation, type ActivityCitation } from './understanding.ts';

export type WorkspaceSourceRecipient = ((fact: FactSnapshot) => boolean) & {notionRecipientId?: string};
const claimWitness = (fact: FactSnapshot) => ({id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch});

export function openObjectiveActivity(tx: ReadTransaction, id: string, purpose: string, maySend: WorkspaceSourceRecipient) {
  return readable(async () => {
    const fact = await createAuthorizedFactReader(tx, purpose, maySend).fact(factId(id), { mode: 'following' });
    if ((fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) || !await readActivitySubmissionBirth(tx, fact.ref, fact.type)) return;
    const evidence = objectiveBeliefEvidence(fact);
    return evidence?.fragments.length ? { ...evidence, fact, ref: claimWitness(fact) } : undefined;
  });
}
export async function openObjectiveCitations(tx: ReadTransaction, refs: readonly ActivityCitation[], purpose: string, maySend: WorkspaceSourceRecipient) {
  const sources = await Promise.all(refs.map(ref => openObjectiveActivity(tx, ref.id, purpose, maySend)));
  return sources.filter((source, index): source is NonNullable<typeof source> => !!source && opensCitation(source, refs[index]!));
}
export function hypothesisIsHead(tx: ReadTransaction, id: string, ownTurn?: string, except?: string) {
  return checkMemoryClaimsCurrent(tx, [id], ownTurn, except, true, memoryAssertionType);
}
