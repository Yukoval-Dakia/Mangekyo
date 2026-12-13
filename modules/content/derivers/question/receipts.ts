import type { DerivationId, EffectRequest } from '@mangekyo/kernel';
import { jsonDeepEqual } from '../../views/parse.ts';
import { jsonObject, matchesQuestionExecution, readQuestionExecution, type QuestionEffectReceipt } from '../../views/question-effects.ts';

export function readQuestionEffect(ownerId: DerivationId, expected: EffectRequest, receipt: QuestionEffectReceipt | undefined) {
  if (!receipt?.request || receipt.ownerId !== ownerId || receipt.request.stepKey !== expected.stepKey ||
      receipt.request.label !== expected.label || !jsonDeepEqual(receipt.request.input, expected.input)) {
    return { kind: 'invalid' as const, reason: '效果回执与封存请求不一致。' };
  }
  if (receipt.state !== 'done' || !jsonObject(receipt.result)) {
    return { kind: 'invalid' as const, reason: '效果尚无确定回执。' };
  }
  const { invocationId, result } = receipt.result;
  if (typeof invocationId !== 'string' || !invocationId || invocationId.trim() !== invocationId || result === undefined) {
    return { kind: 'invalid' as const, reason: '效果缺少服务端调用身份或结果。' };
  }
  return { kind: 'done' as const, invocationId, result, envelope: receipt.result };
}

export function readQuestionVerificationEffect(ownerId: DerivationId, expected: EffectRequest, receipt: QuestionEffectReceipt | undefined) {
  const checked = readQuestionEffect(ownerId, expected, receipt);
  if (checked.kind !== 'done') return checked;
  const execution = readQuestionExecution(checked.envelope.execution);
  if (!execution || !matchesQuestionExecution(expected, execution)) {
    return { kind: 'invalid' as const, reason: '效果回执未绑定封存的实际核验方。' };
  }
  return { kind: 'done' as const, invocationId: checked.invocationId, result: checked.result, execution };
}
