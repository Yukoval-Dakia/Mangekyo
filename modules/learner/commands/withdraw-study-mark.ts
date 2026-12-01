import { defineCommand, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import { studyMark, studyMarkType, withdrawStudyMark, withdrawStudyMarkInput } from '../study-mark.ts';

export default defineCommand({
  type: withdrawStudyMark,
  destructive: true,
  requiredPurpose: 'storage',
  schema: { parse: withdrawStudyMarkInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const current = await ctx.read.fact(input.id, { mode: 'following' }).catch(error => { if (isFactNotFound(error)) return undefined; throw error; });
    if (!current) return [];
    if (current.type !== studyMarkType) throw new Error('标词记录类型不符。');
    studyMark(current.value);
    return [{ kind: 'retract', id: input.id, expectedRev: current.ref.rev }];
  },
});
