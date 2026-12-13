import { defineDeriver } from '@mangekyo/kernel';
import { gather } from './question/verification.ts';
import { questionVerificationDeriver, questionVerificationMethodVersion, questionVerificationType } from '../views/question-verification.ts';
import { questionVerificationReview, type QuestionVerificationBasis } from '../views/question-state.ts';

export default defineDeriver({
  name: questionVerificationDeriver,
  version: questionVerificationMethodVersion,
  slot: questionVerificationType,
  gather,
  // An effect-aware host submits settle(sealed, receipts) for this deriver.
  derive(basis: QuestionVerificationBasis) {
    return { kind: 'value' as const, value: questionVerificationReview(basis, '验题需要封存计划与效果账本回执。') };
  },
});
