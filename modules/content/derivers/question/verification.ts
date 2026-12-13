import type { EffectRequest, FactId, GatherContext, GatherInput, Revision } from '@mangekyo/kernel';
import { assetType, checkQuestionTeachingSources, freezeQuestionAssessment, questionAsset } from '../../views/asset-contract.ts';
import { hasPurpose } from '../../views/parse.ts';
import { verificationSteps } from '../../views/question-effects.ts';
import { questionVerificationMethodVersion, type QuestionVerificationBasis } from '../../views/question-state.ts';
import { projectQuestionPrompt } from '../../views/question-verification.ts';

type QuestionVerificationPlanData = QuestionVerificationBasis & { readonly blockedReason?: string };
type QuestionVerificationKey = { readonly id: FactId; readonly rev: Revision; readonly recheck?: number };

export async function gather(
  ctx: GatherContext, { id, rev, recheck = 0 }: QuestionVerificationKey,
): Promise<GatherInput<QuestionVerificationPlanData>> {
  const question = await ctx.read.fact(id, { mode: 'following' });
  if (question.type !== assetType || question.ref.rev !== rev) throw new Error('只核验当前题版。');
  const asset = questionAsset(question.value);
  if (!hasPurpose(question.purpose, 'teaching')) throw new Error('题目未授权教学用途。');
  await checkQuestionTeachingSources(ctx.read, asset);
  if (!Number.isSafeInteger(recheck) || recheck < 0) throw new Error('复验代次无效。');
  const data = { id, rev, accessEpoch: question.accessEpoch, recheck, methodVersion: questionVerificationMethodVersion };
  const blocked = (reason: string): GatherInput<QuestionVerificationPlanData> => ({
    kind: 'input', data: { ...data, blockedReason: reason }, effects: [],
  });
  if (!asset.response_schema || !asset.assessment_contract) return blocked('题目缺少完整作答与评分契约。');
  const contract = freezeQuestionAssessment(asset, { id, rev });
  const slots = contract.items[0]!.slots;
  const projection = await projectQuestionPrompt(ctx.read, asset, slots);
  if (projection.kind === 'blocked') return blocked(projection.reason);
  const publicInput = { ...projection.content, response_schema: slots, ref: { id, rev }, verification: data };
  const effects: EffectRequest[] = verificationSteps.map(step => ({
    ...step, input: step.stepKey === 'contract' ? { ...publicInput, contract } : publicInput,
  }));
  return { kind: 'input', data, effects };
}
