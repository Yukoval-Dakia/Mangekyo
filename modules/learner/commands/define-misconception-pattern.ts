import { defineCommand, factId, readable, type FactWrite } from '@mangekyo/kernel';
import { arr, canonicalErrorStage, rec, str } from '../views/mastery.ts';
import {
  effectiveMisconceptionPatternPurposes, isMisconceptionFactHeld, misconceptionPatternId, misconceptionPatternType,
  openPatternSource, parseMisconceptionPattern, type MisconceptionPatternSource,
} from '../views/misconception-pattern.ts';
import { witness } from '../views/memory-evidence.ts';
import { classifyPatternSource } from '../views/misconception-state.ts';

function parseInput(input: unknown) {
  const row = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const conceptId = factId(str(row.conceptId));
  const patternKey = str(row.patternKey);
  const errorStage = row.errorStage === undefined ? undefined : canonicalErrorStage(row.errorStage);
  if (!patternKey || errorStage === null) throw new Error('错因模式定义无效。');
  const sourceRefs = arr(row.sourceRefs).map(value => {
    const entry = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const base = witness(entry);
    const origin = str(entry.origin);
    const itemId = str(entry.itemId);
    if (!origin || !itemId) throw new Error('错因模式来源见证无效。');
    return {
      ...base, origin, itemId,
      ...(entry.turnUses === undefined ? {} : { turnUses: entry.turnUses as readonly string[] }),
    } as MisconceptionPatternSource;
  });
  const purpose = row.purpose === 'teaching' ? 'teaching' : 'storage';
  const pattern = parseMisconceptionPattern({
    conceptId, patternKey, ...(errorStage ? { errorStage } : {}), sourceRefs, mergedIntoId: null, withdrawn: false,
  });
  const id = misconceptionPatternId(conceptId, pattern.patternKey);
  if (row.id !== undefined && factId(str(row.id)) !== id) throw new Error('错因模式稳定身份与内容不符。');
  return { id, pattern, purpose: purpose as 'storage' | 'teaching' };
}

export default defineCommand({
  type: 'learner.defineMisconceptionPattern',
  destructive: true,
  schema: { parse: parseInput },
  async write({ read }, { id, pattern, purpose }): Promise<readonly FactWrite[]> {
    const existing = await readable(() => read.fact(id, { mode: 'following' }));
    if (existing) throw new Error('错因模式已存在，请使用合并或撤回。');
    const concept = await read.fact(pattern.conceptId, { mode: 'following', ...(purpose === 'teaching' ? { requirePurpose: 'teaching' } : {}) });
    const value = rec(concept.value);
    if (concept.type !== 'content.asset' || value.kind !== 'concept' ||
        value.merged_into != null || value.mergedInto != null) throw new Error('错因模式概念端点无效。');
    if (await isMisconceptionFactHeld(read, id) || await isMisconceptionFactHeld(read, pattern.conceptId)) {
      throw new Error('错因模式或概念已暂缓。');
    }
    for (const ref of pattern.sourceRefs) {
      if (await isMisconceptionFactHeld(read, factId(ref.id))) throw new Error('错因模式来源已暂缓。');
      const source = await openPatternSource(read, ref);
      if (!source || !await classifyPatternSource(read, pattern, ref, source)) {
        throw new Error('错因模式来源见证无效或未授权。');
      }
    }
    const purposes = await effectiveMisconceptionPatternPurposes(read, pattern.conceptId, pattern.sourceRefs);
    if (purpose === 'teaching' && !purposes.includes('teaching')) throw new Error('错因模式来源见证未授权教学用途。');
    return [{ kind: 'create', id, factType: misconceptionPatternType, data: pattern, purpose: purposes }];
  },
});
