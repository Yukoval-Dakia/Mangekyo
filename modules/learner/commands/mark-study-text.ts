import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { wordAt } from '../views/vocab-cue.ts';
import { studyMark } from '../facts/vocabulary/study-mark.ts';
import { markStudyText, readCurrentStudyMark, studyMarkId, studyMarkPurpose, studyMarkType } from '../views/study-mark-values.ts';
import { readStudySource, studySlice, StudyMarkUnavailable } from '../views/study-mark.ts';

export default defineCommand({
  type: markStudyText,
  destructive: true,
  requiredPurpose: 'storage',
  schema: { parse: studyMark },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const mark = studyMark(input);
    const source = await readStudySource({ material: ctx.read, question: ctx.read }, mark);
    if (!source) throw new StudyMarkUnavailable('这处词句当前无法标记，请刷新后重试。', mark.kind === 'material' ? 'denied' : 'missing');
    if (!studySlice(source.text, mark)) throw new StudyMarkUnavailable('标词位置与来源不符，请刷新后重试。', 'mismatch');
    if (mark.language === 'en' && mark.region !== 'option' && !wordAt(source.text, mark.head, mark.start))
      throw new StudyMarkUnavailable('请点选正文里完整的词。', 'mismatch');
    const { id, current } = await readCurrentStudyMark(ctx.read, studyMarkId(mark));
    if (current && current.type !== studyMarkType) throw new StudyMarkUnavailable('标词记录类型不符。', 'missing');
    const previous = current && studyMark(current.value);
    if (previous && !previous.withdrawn && JSON.stringify(previous) === JSON.stringify(mark)) return [];
    // 撤回过（withdrawn:true）或内容有变化时以 correct 重新激活：rev 递增，同日重标自然产生新 (id, rev, day)。
    return current
      ? [{ kind: 'correct', id, expectedRev: current.ref.rev, data: mark }]
      : [{ kind: 'create', id, factType: studyMarkType, data: mark, purpose: ['storage', studyMarkPurpose], sticky: true }];
  },
});
