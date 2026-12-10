import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { organizerNote, organizerNoteRestoreInput, restoreOrganizerNote } from '../views/organizer-values.ts';
import { verifiedSource } from '../views/organizer-note.ts';

export default defineCommand({
  type: restoreOrganizerNote, destructive: true, schema: { parse: organizerNoteRestoreInput },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    organizerNote((await ctx.read.fact(input.id, { mode: 'following' })).value);
    const data = organizerNote((await ctx.read.fact(input.id, { mode: 'pinned', rev: input.restoreRev })).value);
    const source = data.source === null ? null : await verifiedSource(ctx, data.source.id);
    return [{ kind: 'correct', id: input.id, expectedRev: input.expectedRev, data: { ...data, source } }];
  },
});
