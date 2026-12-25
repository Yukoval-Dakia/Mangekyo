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
import { birthOf, readBirths, readRevisionData } from './revision-data.ts';

export type ActivityEvidenceReadScope = {
  learner: LearnerId;
  query<Row>(sql: string, params: readonly (string | number | null | readonly string[])[]): Promise<{ rows: readonly Row[] }>;
};

const submissionCommands = {
  [workbookAttemptType]: submitWorkbookAttemptCommand,
  [posttestSubmissionType]: submitWorkbookAttemptCommand,
  [recallSubmissionType]: submitRecallCommand,
} as const;

function submissionInput(birth: { data: unknown; commandInput: unknown }, type: keyof typeof submissionCommands) {
  const input = recordAt(birth.commandInput, 'input');
  if (birth.data === null || asText(input?.condition) !== (type === posttestSubmissionType ? closedPosttest : null)) return;
  return { submittedAt: asText(recordAt(input, 'data')?.submittedAt) };
}

export async function firstWorkbookBirths(tx: ActivityEvidenceReadScope, ids: readonly FactRef['id'][]) {
  const rows = await readBirths(asReadTx(tx), ids, workbookAttemptType, submitWorkbookAttemptCommand, 'learner');
  return new Map([...rows].flatMap(([id, row]) => {
    const input = submissionInput(row, workbookAttemptType);
    return input ? [[id, { tick: row.tick, recordedAt: row.tick, unchanged: true, ...input }] as const] : [];
  }));
}

export async function readActivitySubmissionBirth(tx: ActivityEvidenceReadScope, ref: FactRef, type: keyof typeof submissionCommands) {
  if (ref.learner !== tx.learner) return;
  const readTx = asReadTx(tx);
  const birth = await birthOf(readTx, ref.id, type, [submissionCommands[type]], 'learner');
  const input = birth && submissionInput(birth, type);
  if (!birth || !input) return;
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
  return { tick: birthOrigin.tick, recordedAt, unchanged, ...input };
}
