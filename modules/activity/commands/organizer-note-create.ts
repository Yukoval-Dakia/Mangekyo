import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { storagePurpose } from '../views/library-values.ts';
import note from '../facts/organizer-note.ts';
import { organizerNoteDraft, verifiedSource } from './organizer/note.ts';
import { optionalRecord } from '../views/validation.ts';

export default defineCommand({
  type: 'activity.organizerCreateNote', destructive: false,
  schema: {
    parse(input: unknown) {
      const row = optionalRecord(input);
      if (!row || typeof row.id !== 'string') throw new Error('笔记标识无效。');
      return { id: factId(row.id), ...organizerNoteDraft(row) };
    },
  },
  write: async (ctx, input): Promise<readonly FactWrite[]> => [{
    kind: 'create', id: input.id, factType: note.type,
    data: { title: input.title, markdown: input.markdown, source: await verifiedSource(ctx.read, input.materialId) },
    purpose: [storagePurpose],
  }],
});
