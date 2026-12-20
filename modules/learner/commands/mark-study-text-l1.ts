import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { studyMark } from '../facts/vocabulary/study-mark.ts';
import {
  markStudyTextL1, readCurrentStudyMark, studyMarkId, studyMarkType,
} from '../views/study-mark-values.ts';
import { readStudySource, studySlice, StudyMarkUnavailable } from '../views/study-mark.ts';
import { wordAt } from '../views/vocab-cue.ts';

export default defineCommand({
  type: markStudyTextL1,
  destructive: false,
  requiredPurpose: 'storage',
  schema: { parse: studyMark },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const mark = studyMark(input);
    if (mark.withdrawn === true) {
      throw new StudyMarkUnavailable('L1 标词不能直接写入撤回态。', 'mismatch');
    }
    const source = await readStudySource({ material: ctx.read, question: ctx.read }, mark);
    if (!source) {
      throw new StudyMarkUnavailable(
        '这处词句当前无法标记，请刷新后重试。',
        mark.kind === 'material' ? 'denied' : 'missing',
      );
    }
    if (!studySlice(source.text, mark)) {
      throw new StudyMarkUnavailable('标词位置与来源不符，请刷新后重试。', 'mismatch');
    }
    if (mark.language === 'en' && mark.region !== 'option' && !wordAt(source.text, mark.head, mark.start)) {
      throw new StudyMarkUnavailable('请点选正文里完整的词。', 'mismatch');
    }
    const { id, current } = await readCurrentStudyMark(ctx.read, studyMarkId(mark));
    if (current) {
      throw new StudyMarkUnavailable('该处标词已存在，改写需本人确认。', 'mismatch');
    }
    return [{ kind: 'create', id, factType: studyMarkType, data: mark, purpose: ['storage'] }];
  },
});
