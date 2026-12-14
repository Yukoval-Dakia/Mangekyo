import { factId } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import {
  findDuplicateEntityCandidates, resolveBoardTopic, resolveKnowledgeEntity, type ResolvableEntityInput,
} from './views/entity-resolver.ts';

const entity = (tail: string, canonicalName: string): ResolvableEntityInput => ({
  id: factId(`01KMAN11C000000000000000${tail}`), kind: 'concept', canonicalName, purpose: ['teaching'],
});

it('MAN-91 精确命中按重定向终点消歧，逐跳核对授权，截断候选不改变决策', () => {
  const target = entity('01', '目标');
  const middle = { ...entity('02', '中间名'), mergedInto: target.id };
  const old = { ...entity('03', '旧名'), aliases: [' ＡＢ '], merged_into: middle.id };
  const query = { kind: 'concept', name: 'ab', requiredPurpose: ' teaching ', thresholds: { maxCandidates: 1 } } as const;
  const chain = [old, middle, target];
  expect(resolveKnowledgeEntity(query, chain)).toMatchObject({
    decision: 'exact_link', targetId: target.id, redirectChain: [old.id, middle.id],
    candidates: [{ matchedBy: 'alias', matchedName: ' ＡＢ ' }],
  });
  const result = resolveKnowledgeEntity(query, [...chain, entity('04', 'AB')]);
  expect(result.decision).toBe('needs_agent_disambiguation');
  expect(result.candidates).toHaveLength(1);
  expect(resolveKnowledgeEntity({ ...query, revokedIds: new Set([middle.id]) }, chain)).toMatchObject({
    decision: 'create_new', excludedCount: 2,
  });
  expect(resolveKnowledgeEntity(query, [...chain, { ...middle, purpose: ['storage'] }]).excludedCount).toBe(2);
});

it('MAN-212 重名优先于向量缺测，保留引用较多的实体并按来源去重排序', () => {
  const left = { ...entity('01', '线性函数'), sourceKind: ' paper ' };
  const right = { ...entity('02', '一次函数'), aliases: ['线性函数'], referenceCount: 2, sourceKind: 'book' };
  const duplicate = findDuplicateEntityCandidates([right, left, { ...entity('03', '线性函数'), mergedInto: left.id }]);
  expect(duplicate).toMatchObject([{
    leftId: left.id, rightId: right.id, recommendedKeepId: right.id, recommendedMergeId: left.id,
    score: 1, embeddingScore: null, crossSource: true, sources: ['book', 'paper'],
  }]);
});

it('MAN-109 · 板书提要可匹配别名，多个候选无法消歧时不挂接', () => {
  const first = { id: entity('01', '等差数列').id, title: '等差数列', aliases: ['算术数列'] };
  const second = { id: entity('02', '等比数列').id, title: '等比数列' };
  const catalog = [first, second];
  expect(resolveBoardTopic(['复习算术数列的通项公式'], catalog)).toBe(first.id);
  expect(resolveBoardTopic(['比较等差数列和等比数列的公差与公比'], catalog)).toBeUndefined();
  expect(resolveBoardTopic(['级数求和'], catalog)).toBeUndefined();
});
