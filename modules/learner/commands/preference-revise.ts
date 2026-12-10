import { defineCommand, FactReadDeniedError, type FactWrite } from '@mangekyo/kernel';
import {
  learnerPreference,
  learnerPreferenceType,
  preferenceReviseInput,
  revisePreferenceCommand,
} from '../views/preference-values.ts';

export default defineCommand({
  type: revisePreferenceCommand,
  destructive: true,
  schema: { parse(value: unknown) {
    const input = preferenceReviseInput(value);
    return { ...input, preserveScope: (value as { preserveScope?: unknown }).preserveScope === true };
  } },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    const current = await ctx.read.fact(input.id, { mode: 'following' });
    if (current.type !== learnerPreferenceType) throw new FactReadDeniedError('changed', '目标不是学习偏好。');
    const prior = learnerPreference(current.value);
    return [
      {
        kind: 'correct',
        id: input.id,
        expectedRev: input.expectedRev,
        data: input.preserveScope ? { ...prior, text: input.data.text } : input.data,
      },
    ];
  },
});
