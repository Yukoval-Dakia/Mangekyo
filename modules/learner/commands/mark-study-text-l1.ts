import { defineCommand, factId, type FactSnapshot, type FactWrite } from '@mangekyo/kernel';
import { hasPurpose } from '@mangekyo/module-content/views/parse';
import { studyMark } from '../facts/vocabulary/study-mark.ts';
import { isCuriosityIsolated } from '../views/curiosity-isolation.ts';
import {
  markStudyTextL1, readCurrentStudyMark, studyMarkId, studyMarkType,
} from '../views/study-mark-values.ts';
import { readStudySource, studySlice, StudyMarkUnavailable } from '../views/study-mark.ts';
import { wordAt } from '../views/vocab-cue.ts';

function assertTeachingUnisolated(fact: FactSnapshot): void {
  if (!hasPurpose(fact.purpose, 'teaching') || isCuriosityIsolated(fact)) {
    throw new StudyMarkUnavailable('标词来源未获教学授权或处于好奇隔离。', 'denied');
  }
}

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
    if (mark.kind === 'material') {
      const matFact = await ctx.read.fact(factId(mark.materialId), { mode: 'following', requirePurpose: 'teaching' });
      if (matFact.ref.rev !== mark.materialRev) {
        throw new StudyMarkUnavailable('标词材料版本已变化，请刷新后重试。', 'mismatch');
      }
      assertTeachingUnisolated(matFact);
    } else {
      const paperFact = await ctx.read.fact(factId(mark.paperId), { mode: 'following', requirePurpose: 'teaching' });
      if (paperFact.ref.rev !== mark.paperRev) {
        throw new StudyMarkUnavailable('标词试卷版本已变化，请刷新后重试。', 'mismatch');
      }
      assertTeachingUnisolated(paperFact);
      if (mark.attemptId) {
        const attemptFact = await ctx.read.fact(
          factId(mark.attemptId), { mode: 'following', requirePurpose: 'teaching' },
        );
        assertTeachingUnisolated(attemptFact);
      }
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
    // L1 标词默认仅写入 {storage} 且非 sticky（省略 FactWrite.sticky），便于在表面查看与一键撤回，不自动进入 teaching 队列。
    return [{
      kind: 'create',
      id,
      factType: studyMarkType,
      data: mark,
      purpose: ['storage'],
    }];
  },
});
