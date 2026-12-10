import { createAuthorizedFactReader, factId, readable, type ExternalSourceRecipient, type ReadTransaction } from '@mangekyo/kernel';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/submission-birth';
import { posttestSubmissionType } from '@mangekyo/module-activity/views/retention-posttest';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { objectiveBeliefEvidence } from './belief.ts';
import { opensCitation, type ActivityCitation } from './understanding.ts';

export const openObjectiveActivity = (tx: ReadTransaction, id: string, purpose: string, maySend: ExternalSourceRecipient) =>
  readable(async () => {
    const fact = await createAuthorizedFactReader(tx, purpose, maySend).fact(factId(id), { mode: 'following' });
    if (
      (fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) ||
      !(await readActivitySubmissionBirth(tx, fact.ref, fact.type))
    )
      return;
    const evidence = objectiveBeliefEvidence(fact);
    return evidence?.fragments.length
      ? { ...evidence, fact, ref: { id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch } }
      : undefined;
  });

export async function openObjectiveCitations(
  tx: ReadTransaction,
  refs: readonly ActivityCitation[],
  purpose: string,
  maySend: ExternalSourceRecipient,
) {
  const sources = await Promise.all(refs.map(ref => openObjectiveActivity(tx, ref.id, purpose, maySend)));
  return sources.filter((source, index): source is NonNullable<typeof source> => Boolean(source && opensCitation(source, refs[index]!)));
}
