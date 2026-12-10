import { derivationId, factId, type FactRef, type Tick } from '@mangekyo/kernel';
import { recallResponseId, recallSubmission, recallText, type recallIssuance } from './recall-values.ts';
import { sameHelpRef, sameHelpTarget, type HelpExposureEvent, type HelpRef, type HelpTarget } from './help-exposure-values.ts';
import { exactRecordParser } from './validation.ts';
import { projectHelpExposure, type AdmittedHelpEvent } from './help-exposure.ts';
import { gradeWorkbook, workbookRequestId, type WorkbookQuestion } from './workbook-values.ts';

const exactRecord = exactRecordParser(() => new Error('回忆题请求字段无效。'));

export const recallTarget = (issuance: HelpRef, itemId: string): HelpTarget => ({ activityId: issuance.id, issuance, item: { itemId, responseId: recallResponseId } });

export function parseRecallMount(value: unknown) {
  const { turnId, derivationId: version, itemId } = exactRecord(value, ['turnId', 'derivationId', 'itemId']);
  if (typeof turnId !== 'string' || typeof version !== 'string' || typeof itemId !== 'string') throw new Error('回忆题挂载标识无效。');
  return { turnId: factId(turnId), derivationId: derivationId(version), itemId: factId(itemId) };
}

export type RecallMount = ReturnType<typeof parseRecallMount>;
type RecallItem = ReturnType<typeof recallIssuance>['items'][number];

export const recallRevealInput = (value: unknown) => {
  const { mount, requestId } = exactRecord(value, ['mount', 'requestId']);
  return { mount: parseRecallMount(mount), requestId: workbookRequestId(requestId) };
};
export const recallSubmitInput = (value: unknown) => {
  const { mount, requestId, answer } = exactRecord(value, ['mount', 'requestId', 'answer']);
  return { mount: parseRecallMount(mount), requestId: workbookRequestId(requestId), answer: recallText(answer, 4000) };
};
export const recallMountedItem = (issuance: { items: readonly RecallItem[]; turn: HelpRef; version: string }, mount: RecallMount) =>
  issuance.turn.id === mount.turnId && issuance.version === mount.derivationId ? issuance.items.find(item => item.itemId === mount.itemId) : undefined;
export const recallItemView = (mount: RecallMount, issuance: HelpRef, item: RecallItem) => ({ ...mount, issuanceId: issuance.id, responseId: recallResponseId, prompt: item.prompt });
export const recallRevealView = (revealId: FactRef['id'], item: RecallItem) => ({ revealId, itemId: item.itemId, reference: item.answer, ...(item.rubric ? { rubric: item.rubric } : {}) });
export const recallDisplayEvent = (reveal: HelpExposureEvent | null, issuance: HelpRef, item: RecallItem) =>
  reveal?.kind === 'opened' && sameHelpTarget(reveal.mount, recallTarget(issuance, item.itemId)) && sameHelpRef(reveal.content, issuance) &&
    reveal.step.kind === 'solution' && reveal.step.order === 1 && reveal.alsoAppliesTo.length === 0 ? { ...reveal, kind: 'displayed' as const } : undefined;

export function recallResultView(
  submission: ReturnType<typeof recallSubmission>, submissionRef: FactRef, item: RecallItem, cutoff: Tick, review: { events: readonly AdmittedHelpEvent[]; omitted: boolean },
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
