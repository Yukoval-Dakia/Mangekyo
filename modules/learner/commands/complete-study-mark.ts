import { reviewRevision } from '../facts/workbook/fields.ts';
import { defineCommand, factId } from '@mangekyo/kernel';
import { vocabRehearsal } from '../facts/vocabulary/rehearsal.ts';
import { vocabCuePurpose } from '../views/vocab-cue-values.ts';
import { vocabRehearsalId, vocabRehearsalType, vocabRehearsed } from '../views/vocab-rehearsal.ts';
import { studyMarkType } from '../views/study-mark-values.ts';

/** 个人复习推进：按 study-mark 出处校验来源仍可读，再写当日回看回执；不代表掌握。 */
export default defineCommand({
  type: 'learner.completeStudyMark',
  destructive: true,
  requiredPurpose: vocabCuePurpose,
  schema: { parse: vocabRehearsal },
  async write(ctx, input) {
    const fact = await ctx.read.fact(factId(input.cueId), { mode: 'pinned', rev: reviewRevision(input.cueRev) });
    if (fact.type !== studyMarkType) throw new Error('这条回看的学习依据已变化。');
    const mark = (fact.value as { kind: string; materialId?: string; paperId?: string });
    if ((mark.kind === 'material' ? mark.materialId : mark.paperId) !== input.materialId) throw new Error('这条回看的学习依据已变化。');
    if (await vocabRehearsed(ctx.read, input.cueId, input.cueRev, input.day)) return [];
    return [{ kind: 'create', id: vocabRehearsalId(input.cueId, input.cueRev, input.day), factType: vocabRehearsalType, data: input, purpose: [vocabCuePurpose] }];
  },
});
