import { factId, type FactRef, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { openMountedWorkbookItems, readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { releaseItemOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  workbookAttemptType, type WorkbookAttempt, type WorkbookPaper, type WorkbookQuestion,
} from '@mangekyo/module-activity/views/workbook-values';
import { competitionLoadTier } from '@mangekyo/module-learner/views/model-competition-engine';
import { storageRead } from '../core/identity.ts';

export function workbookCompetitionLoad(paper: WorkbookPaper, itemId: string, conceptCount: number, timed: boolean) {
  const release = releaseItemOf(paper, itemId);
  const multiStep = release?.slots.some(slot => slot.fields.some(field => field.kind === 'trace')) ?? false;
  return competitionLoadTier({ questionCount: paper.questions.length, mixedConcepts: conceptCount > 1, timed, multiStep });
}

// A linked concept alone does not distinguish the models. Require a question that actually elicited the old error.
export function competitionQuestionKey(question: WorkbookQuestion) {
  const source = question.sourceQuestionRef;
  if (source) return JSON.stringify([source.id, source.rev]);
  if (question.kind === 'bank') return undefined;
  const stem = [question.prompt, question.sharedMaterials, question.diagramOverlay, question.intakeDiagram];
  if (question.kind === 'exact' && !question.selfCheck) return JSON.stringify([...stem, question.answers]);
  if (question.kind === 'numeric') return JSON.stringify([...stem, question.answer, question.unit, question.tolerance]);
  return undefined;
}

export function competitionPassReader(tx: ReadTransaction) {
  const mounted = openMountedWorkbookItems(tx, storageRead(tx));
  return async (ref: FactRef, attempt: WorkbookAttempt, itemId: string) => {
    if (!attempt.paperRev || !attempt.feedback.some(f => f.questionId === itemId && f.result === 'correct')) return false;
    const birth = await readActivitySubmissionBirth(tx, ref, workbookAttemptType);
    if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return false;
    const paper = { id: factId(attempt.paperId), rev: attempt.paperRev };
    const { process } = await mounted(ref, paper, itemId, birth.tick);
    return process.helpLevel === 'independent';
  };
}
