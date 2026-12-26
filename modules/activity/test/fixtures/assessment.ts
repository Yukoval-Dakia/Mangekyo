import { factId, type Revision } from '@mangekyo/kernel';
import {
  assessmentRelease, assessmentSubmission, type AssessmentAnswerValue, type AssessmentCriterion,
} from '../../views/assessment-values.ts';

export const assessmentRef = (suffix: number, rev = 1) => ({
  id: factId(`01ARZ3NDEKTSV4RRFFQ69G5F${suffix}`), rev: rev as Revision,
});

type AnswerKind = AssessmentAnswerValue['kind'];

export function singleItemAssessment(
  itemId: string, criteria: readonly AssessmentCriterion[],
  { releaseRef = assessmentRef(10), submissionRef = assessmentRef(11), schemaVersion = 'v1',
    addresses = criteria[0]!.inputs, kind = 'text' as AnswerKind | Record<string, AnswerKind>, promptRef = false } = {},
) {
  const slots = [...Map.groupBy(addresses, address => address.slotId)].map(([slotId, fields]) => ({
    slotId, schemaVersion,
    fields: fields.map(({ path }) => ({ path, kind: typeof kind === 'string' ? kind : kind[slotId] })),
  }));
  const item = { itemId, slots, criteria, ...(promptRef && { promptRef: releaseRef }) };
  const release = assessmentRelease({ releaseRef, items: [item] });
  const refs = { releaseRef, submissionRef };
  const submitText = (value: string) => assessmentSubmission({
    ...refs, answers: [{ itemId, ...addresses[0], schemaVersion, value: { kind: 'text', value } }],
  }, release);
  return { release, item: release.items[0]!, refs, submitText };
}
