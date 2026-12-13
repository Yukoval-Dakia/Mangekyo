import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import note from '../facts/organizer-note.ts';
import { organizerNoteSaveInput, verifiedSource } from './organizer/note.ts';

export default defineCommand({
  type: 'activity.organizerSaveNote', destructive: true, schema: { parse: organizerNoteSaveInput },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    note.schema.parse((await ctx.read.fact(input.id, { mode: 'following' })).value);
    const source = await verifiedSource(ctx.read, input.materialId);
    return [{ kind: 'correct', id: input.id, expectedRev: input.expectedRev, data: { title: input.title, markdown: input.markdown, source } }];
  },
});
