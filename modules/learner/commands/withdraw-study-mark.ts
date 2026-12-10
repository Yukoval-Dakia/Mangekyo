import { defineCommand, readable, type FactWrite } from '@mangekyo/kernel';
import { studyMark, studyMarkType, withdrawStudyMark, withdrawStudyMarkInput } from '../views/study-mark-values.ts';
import { StudyMarkUnavailable } from '../views/study-mark.ts';

export default defineCommand({
  type: withdrawStudyMark,
  destructive: true,
  requiredPurpose: 'storage',
  schema: { parse: withdrawStudyMarkInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const current = await readable(() => ctx.read.fact(input.id, { mode: 'following' }));
    if (!current) return [];
    if (current.type !== studyMarkType) throw new StudyMarkUnavailable('标词记录类型不符。', 404);
    if (studyMark(current.value).withdrawn) return [];
    return [{ kind: 'correct', id: input.id, expectedRev: current.ref.rev, data: { ...studyMark(current.value), withdrawn: true } }];
  },
});
