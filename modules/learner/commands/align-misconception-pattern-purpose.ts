import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { str } from '../views/mastery.ts';
import {
  effectiveMisconceptionPatternPurposes, isMisconceptionFactHeld, misconceptionPatternType,
  parseMisconceptionPattern, samePurposeSet,
} from '../views/misconception-pattern.ts';

export default defineCommand({
  type: 'learner.alignMisconceptionPatternPurpose',
  destructive: false,
  requiredPurpose: 'storage',
  schema: {
    parse(input) {
      const row = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
      const id = factId(str(row.id));
      if (!id) throw new Error('错因模式标识无效。');
      return { id };
    },
  },
  async write({ read }, { id }): Promise<readonly FactWrite[]> {
    if (await isMisconceptionFactHeld(read, id)) return [];
    const current = await read.fact(id, { mode: 'following' });
    if (current.type !== misconceptionPatternType) throw new Error('错因模式类型不符。');
    const pattern = parseMisconceptionPattern(current.value);
    if (pattern.withdrawn || pattern.mergedIntoId !== null) return [];
    const purpose = await effectiveMisconceptionPatternPurposes(read, pattern.conceptId, pattern.sourceRefs);
    if (samePurposeSet(current.purpose, purpose)) return [];
    return [{ kind: 'set_purpose', id, expectedRev: current.ref.rev, purpose }];
  },
});
