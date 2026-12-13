import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import note from '../facts/organizer-note.ts';
import { organizerNoteRestoreInput, verifiedSource } from './organizer/note.ts';

export default defineCommand({
  type: 'activity.organizerRestoreNote', destructive: true, schema: { parse: organizerNoteRestoreInput },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    note.schema.parse((await ctx.read.fact(input.id, { mode: 'following' })).value);
    const data = note.schema.parse((await ctx.read.fact(input.id, { mode: 'pinned', rev: input.restoreRev })).value);
    const source = await verifiedSource(ctx.read, data.source?.id ?? null);
    return [{ kind: 'correct', id: input.id, expectedRev: input.expectedRev, data: { ...data, source } }];
  },
});
