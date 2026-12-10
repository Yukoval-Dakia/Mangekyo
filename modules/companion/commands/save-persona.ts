import { defineCommand, factId, type FactWrite, type Revision } from '@mangekyo/kernel';
import { companionPersonaType, parseCompanionPersona, savePersonaCommand } from '../views/persona.ts';

export default defineCommand({
  type: savePersonaCommand,
  destructive: false,
  schema: {
    parse(value: unknown) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('同伴人格命令格式无效。');
      const rec = value as Record<string, unknown>;
      const id = factId(String(rec.id ?? ''));
      const rev = rec.revision === undefined ? 0 : Number(rec.revision);
      if (!Number.isSafeInteger(rev) || rev < 0) throw new Error('同伴人格版本无效。');
      return { id, revision: rev as Revision, data: parseCompanionPersona(rec.data) };
    },
  },
  async write(_ctx, input): Promise<readonly FactWrite[]> {
    if (input.revision === 0) {
      return [{ kind: 'create', id: input.id, factType: companionPersonaType, data: input.data, purpose: ['storage', 'teaching'] }];
    }
    return [{ kind: 'correct', id: input.id, expectedRev: input.revision, data: input.data }];
  },
});
