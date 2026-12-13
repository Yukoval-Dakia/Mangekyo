import { defineCommand, FactReadDeniedError, type FactWrite } from '@mangekyo/kernel';
import {
  learnerPreferenceType,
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
    const purpose = [
      storagePurpose,
      ...(teaching ? ['teaching'] : []),
      ...(research ? ['background-research'] : []),
    ];
    return [{ kind: 'set_purpose', id, expectedRev, purpose }];
  },
});
