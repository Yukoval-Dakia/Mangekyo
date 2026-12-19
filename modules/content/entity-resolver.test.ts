import { factId } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import {
  findDuplicateEntityCandidates, matchBoardTopic, resolveBoardTopic, resolveKnowledgeEntity, type ResolvableEntityInput,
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

const boardHints = [
  '电磁感应·双杆模型（动量守恒、能量守恒与电荷量推导）', '电磁感应双杆模型课堂板书', '安培力与动量守恒',
];
const concept = (tail: string, title: string) => ({ id: entity(tail, title).id, title });
const rods = concept('01', '双杆模型的电路、安培力与运动分析');
const mechanics = concept('02', '牛顿第二定律的运动分析');
const immunity = concept('03', '体液免疫与二次免疫');

it('MAN-348 · 标题零命中与短语平分、完整撞名可区分', () => {
  const topic = concept('01', '双杆模型与安培力耦合');
  const catalog = [topic, concept('02', '动量守恒与冲量')];
  expect(matchBoardTopic(['电磁感应双杆模型'], catalog)).toBe(topic.id);
  expect(matchBoardTopic(['IMG_001.jpg'], catalog)).toBeUndefined();
  expect(matchBoardTopic(['磁场中的安培力'], [rods])).toBe('ambiguous');
  expect(matchBoardTopic(['双杆模型与动量守恒'], catalog)).toBe('ambiguous');
  expect(matchBoardTopic(catalog.map(c => c.title), catalog)).toBe('ambiguous');
});

it('MAN-346 · 复合板书标题命中唯一核心主题，规范名与别名使用同一规则', () => {
  expect(resolveBoardTopic(boardHints, [mechanics, rods, immunity])).toBe(rods.id);
  const alias = { ...rods, title: '导轨问题', aliases: [rods.title] };
  expect(resolveBoardTopic(boardHints.slice(0, 1), [alias, immunity])).toBe(rods.id);
});

it('MAN-346 · 共享核心主题时单个次要短语不足以消歧，重复提示不加分', () => {
  const other = concept('04', '双杆模型的能量与动量推导');
  expect(resolveBoardTopic(boardHints, [rods, other])).toBeUndefined();
  expect(resolveBoardTopic([...boardHints, '安培力', '安培力'], [other, rods])).toBeUndefined();
  expect(resolveBoardTopic([...boardHints, rods.title, immunity.title], [rods, immunity])).toBeUndefined();
});

it('MAN-346 · 两条独立的额外证据足以区分同一主题下的概念', () => {
  const distinct = concept('04', '双杆模型：动量守恒（能量守恒）');
  expect(resolveBoardTopic(boardHints.slice(0, 1), [rods, distinct])).toBe(distinct.id);
});

it('MAN-346 · 仅共享泛词或单个三字片段不挂接', () => {
  const catalog = [mechanics, { ...immunity, title: '体液免疫的综合应用' }];
  expect(resolveBoardTopic(['运动分析与综合应用', '课堂板书'], catalog)).toBeUndefined();
  expect(resolveBoardTopic(['磁场中的安培力'], [rods])).toBeUndefined();
});

it('MAN-672 结构化学科消歧，名称归一不吃掉数学运算符，重定向不得跨科', () => {
  const math = { ...entity('41', 'A+B'), discipline: 'math', aliases: ['Ｖ Ａ', 'A·B'] };
  const art = { ...entity('42', 'VA'), discipline: 'art' };
  const query = { kind: 'concept', name: 'v a', discipline: 'Math' } as const;
  expect(resolveKnowledgeEntity(query, [art, math])).toMatchObject({ decision: 'exact_link', targetId: math.id });
  expect(resolveKnowledgeEntity({ ...query, name: 'AB' }, [math]).decision).not.toBe('exact_link');
  expect(resolveKnowledgeEntity({ ...query, name: 'Ａ · Ｂ' }, [math]).targetId).toBe(math.id);
  expect(findDuplicateEntityCandidates([entity('43', 'A·B'), entity('44', 'AB')])).toEqual([]);
  const redirect = { ...math, merged_into: art.id };
  expect(resolveKnowledgeEntity(query, [redirect, art]).candidates).toHaveLength(0);
  expect(findDuplicateEntityCandidates([math, art])).toEqual([]);
  expect(findDuplicateEntityCandidates([math, { ...art, discipline: 'math' }])).toHaveLength(1);
});
