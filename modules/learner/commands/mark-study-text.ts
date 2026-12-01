import { defineCommand, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import { materialText, textMaterialType, wordAt } from '../vocab-cue.ts';
import { markStudyText, readStudySource, studyMark, studyMarkId, studyMarkPurpose, studyMarkType, studySlice } from '../study-mark.ts';

export default defineCommand({
  type: markStudyText,
  destructive: true,
  // 命令以 storage 用途运行以读作答快照；材料来源在 readStudySource 与下方二次检查里都 requirePurpose 'teaching'，仅保存材料无法标入复习。
  requiredPurpose: 'storage',
  schema: { parse: studyMark },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const mark = studyMark(input);
    // 教学用途下读取标记时的来源正文；读不到或区间对不上就不写，不猜。
    const source = await readStudySource({ material: ctx.read, question: ctx.read }, mark);
    if (!source || !studySlice(source.text, mark)) throw new Error('这处词句当前无法标记，请刷新后重试。');
    if (mark.language === 'en' && mark.region !== 'option' && !wordAt(source.text, mark.head, mark.start) && source.text.slice(mark.start, mark.end) !== mark.head)
      throw new Error('请点选正文里完整的词。');
    if (mark.kind === 'material') {
      const material = await ctx.read.fact(mark.materialId as never, { mode: 'pinned', rev: mark.materialRev, requirePurpose: 'teaching' });
      if (material.type !== textMaterialType || !materialText(material.value).text) throw new Error('这份材料当前为「仅保存」，获准学习使用后才能标词入复习。');
    }
    const id = studyMarkId(mark);
    const current = await ctx.read.fact(id, { mode: 'following' }).catch(error => { if (isFactNotFound(error)) return undefined; throw error; });
    if (current && current.type !== studyMarkType) throw new Error('标词记录类型不符。');
    if (current) return [];
    return [{ kind: 'create', id, factType: studyMarkType, data: mark, purpose: ['storage', studyMarkPurpose], sticky: true }];
  },
});
