import { defineCommand, FactReadDeniedError, type FactWrite } from '@mangekyo/kernel';
import { learnerPreference } from '../facts/preference/values.ts';
import {
  learnerPreferenceType,
  revisePreferenceCommand,
} from '../views/understanding.ts';
import { preferenceReviseInput } from './preference/input.ts';

export default defineCommand({
  type: revisePreferenceCommand,
  destructive: true,
  schema: { parse: preferenceReviseInput },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    const current = await ctx.read.fact(input.id, { mode: 'following' });
    if (current.type !== learnerPreferenceType) throw new FactReadDeniedError('changed', '目标不是学习偏好。');
    const prior = learnerPreference(current.value);
    return [
      {
        kind: 'correct',
        id: input.id,
        expectedRev: input.expectedRev,
        data: input.preserveScope ? {
          ...prior, text: input.data.text,
          tags: prior.tags.filter(tag => tag !== 'onboarding' && !tag.startsWith('onboarding-day:')),
        } : input.data,
      },
    ];
  },
});
