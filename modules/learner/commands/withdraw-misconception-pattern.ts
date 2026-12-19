import { defineCommand, factId, readable, type FactWrite, type Revision } from '@mangekyo/kernel';
import { str } from '../views/mastery.ts';
import { misconceptionPatternType, parseMisconceptionPattern } from '../views/misconception-pattern.ts';

export default defineCommand({
  type: 'learner.withdrawMisconceptionPattern',
  destructive: true,
  schema: {
    parse(input) {
      const row = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
      const expectedRev = Number(row.expectedRev);
      if (!Number.isSafeInteger(expectedRev) || expectedRev < 1) throw new Error('错因模式版本无效。');
      return { id: factId(str(row.id)), expectedRev: expectedRev as Revision };
    },
  },
  async write({ read }, { id, expectedRev }): Promise<readonly FactWrite[]> {
    const current = await readable(() => read.fact(id, { mode: 'following' }));
    if (!current || current.type !== misconceptionPatternType || current.ref.rev !== expectedRev) {
      throw new Error('错因模式不存在或版本已变化。');
    }
    const pattern = parseMisconceptionPattern(current.value);
    if (pattern.withdrawn) return [];
    return [{ kind: 'correct', id, expectedRev, data: parseMisconceptionPattern({ ...pattern, withdrawn: true }) }];
  },
});
