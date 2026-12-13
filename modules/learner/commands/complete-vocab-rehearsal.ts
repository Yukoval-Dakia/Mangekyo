import { defineCommand } from '@mangekyo/kernel';
import { vocabRehearsal } from '../facts/vocabulary/rehearsal.ts';
import { vocabCuePurpose } from '../views/vocab-cue-values.ts';
import { completeVocabRehearsal, readVocabRehearsal, vocabRehearsalId, vocabRehearsalType, vocabRehearsed } from '../views/vocab-rehearsal.ts';

export default defineCommand({
  type: completeVocabRehearsal,
  destructive: true,
  requiredPurpose: vocabCuePurpose,
  schema: { parse: vocabRehearsal },
  async write(ctx, input) {
    const source = await readVocabRehearsal(ctx.read, input.cueId, input.cueRev);
    if (!source || source.materialId !== input.materialId) throw new Error('这条回看的学习依据已变化。');
    if (await vocabRehearsed(ctx.read, input.cueId, input.cueRev, input.day)) return [];
    return [{
      kind: 'create', id: vocabRehearsalId(input.cueId, input.cueRev, input.day), factType: vocabRehearsalType,
      data: input, purpose: [vocabCuePurpose],
    }];
  },
});
