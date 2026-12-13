import { defineCommand, readable, type FactWrite } from '@mangekyo/kernel';
import { studyMark, studyRefId } from '../facts/vocabulary/study-mark.ts';
import { studyMarkType, withdrawStudyMark } from '../views/study-mark-values.ts';
import { StudyMarkUnavailable } from '../views/study-mark.ts';

export default defineCommand({
  type: withdrawStudyMark,
  destructive: true,
  requiredPurpose: 'storage',
  schema: {
    parse(input) {
      return { id: studyRefId((input as { id?: unknown })?.id, '标词记录') };
    },
  },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const current = await readable(() => ctx.read.fact(input.id, { mode: 'following' }));
    if (!current) return [];
    if (current.type !== studyMarkType) throw new StudyMarkUnavailable('标词记录类型不符。', 'missing');
    const mark = studyMark(current.value);
    if (mark.withdrawn) return [];
    return [{ kind: 'correct', id: input.id, expectedRev: current.ref.rev, data: { ...mark, withdrawn: true } }];
  },
});
