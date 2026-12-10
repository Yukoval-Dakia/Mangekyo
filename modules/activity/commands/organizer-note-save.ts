import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { organizerNote, organizerNoteSaveInput, saveOrganizerNote } from '../views/organizer-values.ts';
import { verifiedSource } from '../views/organizer-note.ts';

export default defineCommand({
  type: saveOrganizerNote, destructive: true, schema: { parse: organizerNoteSaveInput },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    organizerNote((await ctx.read.fact(input.id, { mode: 'following' })).value);
    const source = await verifiedSource(ctx, input.materialId);
    return [{ kind: 'correct', id: input.id, expectedRev: input.expectedRev, data: { title: input.title, markdown: input.markdown, source } }];
  },
});
