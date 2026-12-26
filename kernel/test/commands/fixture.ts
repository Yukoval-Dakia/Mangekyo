import { z } from 'zod';
import { defineCommand, defineFact, defineModule } from '../../src/declarations/define.ts';
import { factId, type Revision } from '../../src/declarations/ids.ts';
import type { LoadedModule } from '../../src/loader.ts';

const noteData = z.object({ text: z.string() });
const note = defineFact({ type: 'note.entry', schema: noteData });
const identifier = z.string().transform(factId);
const recordInput = noteData.extend({ id: identifier });
const revision = z.number().refine(rev => Number.isInteger(rev) && rev >= 1).transform(rev => rev as Revision);
const editInput = recordInput.extend({ rev: revision });
const edits = (['correct', 'revise'] as const).map(kind => defineCommand({
  type: `note.${kind}`,
  destructive: kind === 'correct',
  schema: editInput,
  write: (_ctx, { id, rev, text }) => [{ kind, id, expectedRev: rev, data: { text } }],
}));

export function noteModule(purpose?: readonly string[]): LoadedModule {
  const record = defineCommand({
    type: 'note.record',
    schema: recordInput,
    destructive: false,
    write: (_ctx, { id, text }) => [{
      kind: 'create', id, factType: note.type, data: { text },
      ...(purpose === undefined ? {} : { purpose }),
    }],
  });
  return {
    definition: defineModule({ name: 'note' }),
    facts: new Map([[note.type, note]]),
    commands: new Map([record, ...edits].map(command => [command.type, command])),
    slots: new Map(),
    derivers: new Map(),
  };
}

const change = defineCommand({
  type: 'note.purpose', destructive: true,
  schema: z.object({ id: identifier, rev: revision, purpose: z.array(z.string()), scoped: z.string().optional() }),
  write: (_, { id, rev, purpose, scoped }) => [{
    kind: 'set_purpose', id, expectedRev: rev, purpose, ...(scoped ? { scopedPurpose: scoped } : {}),
  }],
});

export function noteAccessModule(purpose?: readonly string[]) {
  const note = noteModule(purpose);
  return { ...note, commands: new Map(note.commands).set(change.type, change) };
}
