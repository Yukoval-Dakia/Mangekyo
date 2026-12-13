import { defineCommand, FactReadDeniedError, type FactWrite } from '@mangekyo/kernel';
import {
  learnerPreferenceType,
  preferenceUnderstanding,
  textbookDogEarActivity,
  setPreferencePurposesCommand,
  storagePurpose,
} from '../views/understanding.ts';
import { preferencePurposesInput } from './preference/input.ts';

export default defineCommand({
  type: setPreferencePurposesCommand,
  destructive: true,
  schema: { parse: preferencePurposesInput },
  write: async (ctx, { id, expectedRev, teaching, research }): Promise<readonly FactWrite[]> => {
    const current = await ctx.read.fact(id, { mode: 'following' });
    if (current.type !== learnerPreferenceType) throw new FactReadDeniedError('changed', '目标不是学习偏好。');
    if ((teaching || research) && preferenceUnderstanding(current.value).scope.activity === textbookDogEarActivity) {
      throw new FactReadDeniedError('changed', '折角只能保存为个人阅读偏好。');
    }
    const purpose = [
      storagePurpose,
      ...(teaching ? ['teaching'] : []),
      ...(research ? ['background-research'] : []),
    ];
    return [{ kind: 'set_purpose', id, expectedRev, purpose }];
  },
});
