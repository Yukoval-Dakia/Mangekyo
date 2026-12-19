import { defineCommand, factId, readable, type FactWrite, type Revision } from '@mangekyo/kernel';
import { str } from '../views/mastery.ts';
import {
  misconceptionPatternType, parseMisconceptionPattern,
} from '../views/misconception-pattern.ts';

function parseInput(input: unknown) {
  const row = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const id = factId(str(row.id)), into = factId(str(row.into));
  const expectedRev = Number(row.expectedRev), targetRev = Number(row.targetRev);
  if (!Number.isSafeInteger(expectedRev) || expectedRev < 1 || !Number.isSafeInteger(targetRev) || targetRev < 1 || id === into) {
    throw new Error('错因模式合并目标或版本无效。');
  }
  return { id, expectedRev: expectedRev as Revision, into, targetRev: targetRev as Revision };
}

export default defineCommand({
  type: 'learner.mergeMisconceptionPattern',
  destructive: true,
  schema: { parse: parseInput },
  async write({ read }, { id, expectedRev, into, targetRev }): Promise<readonly FactWrite[]> {
    const [source, target] = await Promise.all([
      readable(() => read.fact(id, { mode: 'following' })), readable(() => read.fact(into, { mode: 'following' })),
    ]);
    if (!source || !target) throw new Error('错因模式不存在。');
    if (source.type !== misconceptionPatternType || target.type !== misconceptionPatternType) throw new Error('错因模式类型不符。');
    if (source.ref.rev !== expectedRev || target.ref.rev !== targetRev) throw new Error('错因模式版本已变化。');
    const from = parseMisconceptionPattern(source.value), to = parseMisconceptionPattern(target.value);
    if (from.withdrawn || to.withdrawn || from.mergedIntoId !== null || to.mergedIntoId !== null) {
      throw new Error('仅能合并两个当前有效的错因模式。');
    }
    if (from.conceptId !== to.conceptId) throw new Error('错因模式只能在同一概念下归并。');
    const data = parseMisconceptionPattern({ ...from, mergedIntoId: into });
    return [{ kind: 'correct', id, expectedRev: source.ref.rev, data }];
  },
});
