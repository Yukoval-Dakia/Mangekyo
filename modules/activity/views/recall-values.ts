import type { DerivationId, FactId } from '@mangekyo/kernel';
import { textValue } from './validation.ts';

export const recallIssuanceType = 'activity.recallIssuance';
export const recallSubmissionType = 'activity.recallSubmission';
export const issueRecallCommand = 'activity.issueRecall';
export const submitRecallCommand = 'activity.submitRecall';
export const recallResponseId = 'answer';

export const recallText = (value: unknown, limit: number): string => textValue(value, () => new Error('回忆题文本无效。'), { limit, preserveWhitespace: true });

export type RecallMount = { turnId: FactId; derivationId: DerivationId; itemId: FactId };
