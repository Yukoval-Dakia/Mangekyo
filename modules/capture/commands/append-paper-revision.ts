import { defineCommand, type Json } from '@mangekyo/kernel';
import { captureId, captureObject, captureRev } from '../views/parse.ts';
import { appendPaperRevisionCommand } from '../views/source.ts';
export default defineCommand({
  type: appendPaperRevisionCommand,
  destructive: false,
  schema: { parse: input => {
    const row = captureObject(input);
    return { id: captureId(row.id, '原件标识'), expectedRev: captureRev(row.expectedRev), data: row.data as Json, purpose: row.purpose as readonly string[], sticky: row.sticky === true };
  } },
  write: (_ctx, input) => [{
    kind: 'restore', id: input.id, expectedRev: input.expectedRev, data: input.data,
    purpose: input.purpose, sticky: input.sticky,
  }],
});
