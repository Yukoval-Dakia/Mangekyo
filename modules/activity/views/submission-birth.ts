import {
  listFactsStatus,
  readFactOrigin,
  type FactRef,
  type LearnerId,
  type Revision,
} from '@mangekyo/kernel';
import { asReadTx, asText, recordAt, sameJsonValue } from './validation.ts';
import { recallSubmissionType, submitRecallCommand } from './recall-values.ts';
import { closedPosttest, posttestSubmissionType } from './retention-posttest.ts';
import { submitWorkbookAttemptCommand, workbookAttemptType } from './workbook-values.ts';
import { birthOf, readRevisionData } from './revision-data.ts';

export type ActivityEvidenceReadScope = {
  learner: LearnerId;
  query<Row>(sql: string, params: readonly (string | number | null | readonly string[])[]): Promise<{ rows: readonly Row[] }>;
};

const submissionCommands = {
  [workbookAttemptType]: submitWorkbookAttemptCommand,
  [posttestSubmissionType]: submitWorkbookAttemptCommand,
  [recallSubmissionType]: submitRecallCommand,
} as const;

export async function readActivitySubmissionBirth(tx: ActivityEvidenceReadScope, ref: FactRef, type: keyof typeof submissionCommands) {
  if (ref.learner !== tx.learner) return;
  const readTx = asReadTx(tx);
  const birth = await birthOf(readTx, ref.id, type, [submissionCommands[type]], 'learner');
  const cmdInput = recordAt(birth?.commandInput, 'input');
  if (!birth || birth.data === null || asText(cmdInput?.condition) !== (type === posttestSubmissionType ? closedPosttest : null)) return;
  const [[status], birthOrigin] = await Promise.all([
    listFactsStatus(readTx, [ref.id], type as string),
    readFactOrigin(readTx, ref.id, 1 as Revision),
  ]);
  if (!status || !birthOrigin) return;
  let recordedAt = birthOrigin.tick;
  let unchanged = true;
  if (ref.rev !== 1) {
    const selectedOrigin = await readFactOrigin(readTx, ref.id, ref.rev);
    const selectedData = selectedOrigin
      ? await readRevisionData(readTx, ref.id, ref.rev, status.currentRev, status.retractedRev)
      : undefined;
    if (!selectedOrigin || selectedData == null) return;
    recordedAt = selectedOrigin.tick;
    unchanged = sameJsonValue(selectedData, birth.data);
  }
  return { tick: birthOrigin.tick, recordedAt, unchanged, submittedAt: asText(recordAt(cmdInput, 'data')?.submittedAt) };
}
