import { defineCommand, FactReadDeniedError, type FactWrite } from '@mangekyo/kernel';
import {
  learnerPreferenceType,
  retractPreferenceCommand,
} from '../views/understanding.ts';
import { preferenceRetractInput } from './preference/input.ts';

export default defineCommand({
  type: retractPreferenceCommand,
  destructive: true,
  schema: { parse: preferenceRetractInput },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    const current = await ctx.read.fact(input.id, { mode: 'following' });
    if (current.type !== learnerPreferenceType) throw new FactReadDeniedError('changed', '目标不是学习偏好。');
    return [
      {
        kind: 'retract',
        id: input.id,
        expectedRev: input.expectedRev,
      },
    ];
  },
});
