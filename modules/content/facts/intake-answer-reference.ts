import { defineFact } from '@mangekyo/kernel';
import { intakeAnswerReference, intakeAnswerReferenceType } from '../intake-answer-reference.ts';

export default defineFact({ type: intakeAnswerReferenceType, schema: { parse: intakeAnswerReference } });
