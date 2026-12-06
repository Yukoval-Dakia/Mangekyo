import { defineSlot } from '@mangekyo/kernel';
import { assetType } from '../views/asset-contract.ts';
import { questionVerificationKey, questionStateType, questionVerificationType, type QuestionVerification } from '../views/question-state.ts';

export default defineSlot<{ id: string; rev: number; recheck?: number }, QuestionVerification>({
  type: questionVerificationType,
  key: questionVerificationKey,
  triggers: [{ kind: 'fact', factType: assetType }, { kind: 'fact', factType: questionStateType }],
  policy: 'lazy',
});
