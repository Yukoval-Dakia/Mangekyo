import { gardeningStep, project, skipped, suggestions, type GardeningPlan } from '../derivers/question/gardening.ts';
import { readQuestionEffect } from '../derivers/question/receipts.ts';
import { jsonDeepEqual } from './parse.ts';
import { jsonObject, type QuestionEffectReceipt, type SealedQuestionEffects } from './question-effects.ts';
import { parseQuestionMetaDraft } from './question-state.ts';

export const questionMetaMethodVersion = '3';
export const questionMetaDeriver = 'content/question-meta';

/** Apply only suggestions from a ledger receipt bound to the current sealed metadata plan. */
export function settle(sealed: SealedQuestionEffects, receipts: readonly QuestionEffectReceipt[]) {
  const { data, effects } = sealed.plan;
  if (!jsonObject(data)) throw new Error('封存的题目元信息无效。');
  const draft = parseQuestionMetaDraft(data.draft);
  const { gardening: binding, reason } = data;
  if (!binding && effects.length === 0 && receipts.length === 0) {
    return skipped(draft, typeof reason === 'string' ? reason : undefined);
  }
  const review = (reason: string) => project(draft, { status: 'needs-review', reason });
  const [request] = effects;
  if (effects.length !== 1 || !request || request.stepKey !== gardeningStep.stepKey ||
      request.label !== gardeningStep.label || !jsonObject(binding) || binding.methodVersion !== questionMetaMethodVersion ||
      !jsonObject(binding.question) || binding.question.id !== draft.id || binding.question.rev !== draft.expectedRev ||
      !jsonObject(request.input) || !request.input.gardening || !jsonDeepEqual(request.input.gardening, binding)) {
    return review('封存园艺请求与当前方法或题版不符。');
  }
  if (receipts.length !== 1) return review('园艺效果回执缺失或重复。');
  const checked = readQuestionEffect(sealed.id, request, receipts[0]);
  if (checked.kind !== 'done') return review(checked.reason);
  try {
    return project(draft, { status: 'suggestions', invocationId: checked.invocationId },
      suggestions(checked.result, (binding as GardeningPlan).sources));
  } catch {
    return review('园艺结果的标签、解法或来源无效。');
  }
}
