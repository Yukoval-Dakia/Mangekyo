import { factId } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import {
  findDuplicateEntityCandidates, matchBoardTopic, resolveBoardTopic, resolveKnowledgeEntity, type ResolvableEntityInput,
} from './views/entity-resolver.ts';

const entity = (tail: string, canonicalName: string): ResolvableEntityInput => ({
  id: factId(`01KMAN11C000000000000000${tail}`), kind: 'concept', canonicalName, purpose: ['teaching'],
});

it('MAN-91 精确命中按重定向终点消歧，逐跳核对授权，截断候选不改变决策', () => {
  const target = entity('01', '目标'), middle = { ...entity('02', '中间名'), mergedInto: target.id };
  const old = { ...entity('03', '旧名'), aliases: [' ＡＢ '], merged_into: middle.id };
  const query = { kind: 'concept', name: 'ab', requiredPurpose: ' teaching ', thresholds: { maxCandidates: 1 } } as const;
  const chain = [old, middle, target], ambig = resolveKnowledgeEntity(query, [...chain, entity('04', 'AB')]);
  expect([
    resolveKnowledgeEntity(query, chain), ambig.decision, ambig.candidates.length,
    resolveKnowledgeEntity({ ...query, revokedIds: new Set([middle.id]) }, chain),
    resolveKnowledgeEntity(query, [...chain, { ...middle, purpose: ['storage'] }]).excludedCount,
  ]).toMatchObject([
    { decision: 'exact_link', targetId: target.id, redirectChain: [old.id, middle.id],
      candidates: [{ matchedBy: 'alias', matchedName: ' ＡＢ ' }] },
    'needs_agent_disambiguation', 1, { decision: 'create_new', excludedCount: 2 }, 2,
  ]);
});

it('MAN-212 重名优先于向量缺测，保留引用较多的实体并按来源去重排序', () => {
  const left = { ...entity('01', '线性函数'), sourceKind: ' paper ' };
  const right = { ...entity('02', '一次函数'), aliases: ['线性函数'], referenceCount: 2, sourceKind: 'book' };
  expect(findDuplicateEntityCandidates([right, left, { ...entity('03', '线性函数'), mergedInto: left.id }])).toMatchObject([{
    leftId: left.id, rightId: right.id, recommendedKeepId: right.id, recommendedMergeId: left.id,
    score: 1, embeddingScore: null, crossSource: true, sources: ['book', 'paper'],
  }]);
});

it('MAN-109 · 板书提要可匹配别名，多个候选无法消歧时不挂接', () => {
  const first = { id: entity('01', '等差数列').id, title: '等差数列', aliases: ['算术数列'] };
  const catalog = [first, { id: entity('02', '等比数列').id, title: '等比数列' }];
  expect(['复习算术数列的通项公式', '比较等差数列和等比数列的公差与公比', '级数求和'].map(h => resolveBoardTopic([h], catalog)))
    .toEqual([first.id, undefined, undefined]);
});

const boardHints = [
  '电磁感应·双杆模型（动量守恒、能量守恒与电荷量推导）', '电磁感应双杆模型课堂板书', '安培力与动量守恒',
];
const concept = (tail: string, title: string) => ({ id: entity(tail, title).id, title });
const rods = concept('01', '双杆模型的电路、安培力与运动分析');
const mechanics = concept('02', '牛顿第二定律的运动分析'), immunity = concept('03', '体液免疫与二次免疫');

it('MAN-348 · 标题零命中与短语平分、完整撞名可区分', () => {
  const topic = concept('01', '双杆模型与安培力耦合'), catalog = [topic, concept('02', '动量守恒与冲量')];
  expect([
    matchBoardTopic(['电磁感应双杆模型'], catalog), matchBoardTopic(['IMG_001.jpg'], catalog),
    matchBoardTopic(['磁场中的安培力'], [rods]), matchBoardTopic(['双杆模型与动量守恒'], catalog),
    matchBoardTopic(catalog.map(c => c.title), catalog),
  ]).toEqual([topic.id, undefined, 'ambiguous', 'ambiguous', 'ambiguous']);
});

it('MAN-346 · 复合板书标题按核心主题与独立额外证据消歧，拒绝单短语与泛词', () => {
  const alias = { ...rods, title: '导轨问题', aliases: [rods.title] };
  const other = concept('04', '双杆模型的能量与动量推导');
  const distinct = concept('04', '双杆模型：动量守恒（能量守恒）');
  const genericCatalog = [mechanics, { ...immunity, title: '体液免疫的综合应用' }];
  expect([
    resolveBoardTopic(boardHints, [mechanics, rods, immunity]),
    resolveBoardTopic(boardHints.slice(0, 1), [alias, immunity]),
    resolveBoardTopic(boardHints, [rods, other]),
    resolveBoardTopic([...boardHints, '安培力', '安培力'], [other, rods]),
    resolveBoardTopic([...boardHints, rods.title, immunity.title], [rods, immunity]),
    resolveBoardTopic(boardHints.slice(0, 1), [rods, distinct]),
    resolveBoardTopic(['运动分析与综合应用', '课堂板书'], genericCatalog),
    resolveBoardTopic(['磁场中的安培力'], [rods]),
  ]).toEqual([rods.id, rods.id, undefined, undefined, undefined, distinct.id, undefined, undefined]);
});

it('MAN-672 结构化学科消歧，名称归一不吃掉数学运算符，重定向不得跨科', () => {
  const math = { ...entity('41', 'A+B'), discipline: 'math', aliases: ['Ｖ Ａ', 'A·B'] };
  const art = { ...entity('42', 'VA'), discipline: 'art' };
  const query = { kind: 'concept', name: 'v a', discipline: 'Math' } as const;
  expect([
    resolveKnowledgeEntity(query, [art, math]), resolveKnowledgeEntity({ ...query, name: 'AB' }, [math]).decision !== 'exact_link',
    resolveKnowledgeEntity({ ...query, name: 'Ａ · Ｂ' }, [math]).targetId,
    findDuplicateEntityCandidates([entity('43', 'A·B'), entity('44', 'AB')]),
    resolveKnowledgeEntity(query, [{ ...math, merged_into: art.id }, art]).candidates.length,
    findDuplicateEntityCandidates([math, art]),
    findDuplicateEntityCandidates([math, { ...art, discipline: 'math' }]).length,
  ]).toMatchObject([{ decision: 'exact_link', targetId: math.id }, true, math.id, [], 0, [], 1]);
});
