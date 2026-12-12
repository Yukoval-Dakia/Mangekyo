import { expect, it } from 'vitest';
import { cosineSimilarity } from './views/entity-resolver.ts';

it('MAN-211 实体嵌入跨尺度可比，缺测与相似度为零保持不同', () => {
  const embedding = (vector: number[], model = 'v1') => ({ model, vector });
  for (const scale of [1, 1e200, 1e-200]) {
    expect(cosineSimilarity(embedding([3 * scale, 4 * scale]), embedding([1, 0]))).toBe(0.6);
    expect(cosineSimilarity(embedding([scale, 0]), embedding([-scale, 0]))).toBe(0);
  }
  for (const invalid of [embedding([]), embedding([0, 0]), embedding([NaN, 1]), embedding([1]), embedding([1, 2], 'v2'), null]) {
    expect(cosineSimilarity(embedding([1, 2]), invalid)).toBeNull();
  }
});
