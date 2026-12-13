import type { FactRef, Tick } from '@mangekyo/kernel';
import type issuanceFact from '../facts/recall-issuance.ts';
import type submissionFact from '../facts/recall-submission.ts';
import { recallResponseId, type RecallMount } from './recall-values.ts';
import { sameHelpRef, sameHelpTarget, type HelpExposureEvent, type HelpRef, type HelpTarget } from './help-exposure-values.ts';
import { projectHelpExposure, type AdmittedHelpEvent } from './help-exposure.ts';
import { gradeWorkbook, type WorkbookQuestion } from './workbook-values.ts';

export const recallTarget = (issuance: HelpRef, itemId: string): HelpTarget => ({ activityId: issuance.id, issuance, item: { itemId, responseId: recallResponseId } });

type RecallItem = ReturnType<typeof issuanceFact.schema.parse>['items'][number];

export const recallMountedItem = (issuance: { items: readonly RecallItem[]; turn: HelpRef; version: string }, mount: RecallMount) =>
  issuance.turn.id === mount.turnId && issuance.version === mount.derivationId ? issuance.items.find(item => item.itemId === mount.itemId) : undefined;
export const recallItemView = (mount: RecallMount, issuance: HelpRef, item: RecallItem) => ({ ...mount, issuanceId: issuance.id, responseId: recallResponseId, prompt: item.prompt });
export const recallRevealView = (revealId: FactRef['id'], item: RecallItem) => ({ revealId, itemId: item.itemId, reference: item.answer, ...(item.rubric ? { rubric: item.rubric } : {}) });
export const matchingRecallReveal = (reveal: HelpExposureEvent | null, issuance: HelpRef, item: RecallItem) =>
  reveal?.kind === 'opened' && sameHelpTarget(reveal.mount, recallTarget(issuance, item.itemId)) && sameHelpRef(reveal.content, issuance) &&
    reveal.step.kind === 'solution' && reveal.step.order === 1 && reveal.alsoAppliesTo.length === 0 ? reveal : undefined;

export function recallResultView(
  submission: ReturnType<typeof submissionFact.schema.parse>, submissionRef: FactRef, item: RecallItem, cutoff: Tick,
  review: { events: readonly AdmittedHelpEvent[]; omitted: boolean },
) {
  const base = { id: item.itemId, prompt: item.prompt, explanation: null };
  const question: WorkbookQuestion = item.rubric ? { ...base, kind: 'rubric', rubric: item.rubric, rubricVersion: 'rubric-v1' } : { ...base, kind: 'exact', answers: [item.answer], selfCheck: false };
  const { feedback: [feedback] } = gradeWorkbook({ title: '回忆题', materialId: null, savedAt: '', questions: [question] }, { [item.itemId]: submission.answer });
  if (!feedback) throw new Error('Missing Recall result');
  const target = recallTarget(submission.issuance, submission.itemId);
  const coverage = !review.omitted && submission.observation === 'complete' ? { submission: submissionRef, target, through: cutoff } : null;
  return {
    submission: submissionRef, itemId: item.itemId, responseId: recallResponseId, result: feedback.result,
    exposure: projectHelpExposure({ submission: { ref: submissionRef, target, cutoff }, events: review.events, coverage }),
  };
}
