import { defineFact, factId, isRecord, type FactId } from '@mangekyo/kernel';

function memoryHoldValue(input: unknown): { target: FactId; held: boolean } {
  if (!isRecord(input)) throw new Error('暂不带入标记格式无效。');
  const { target, held } = input;
  if (typeof target !== 'string' || typeof held !== 'boolean') throw new Error('暂不带入标记缺少目标或状态。');
  return { target: factId(target), held };
}

export default defineFact({ type: 'companion.memoryHold', schema: { parse: memoryHoldValue } });
