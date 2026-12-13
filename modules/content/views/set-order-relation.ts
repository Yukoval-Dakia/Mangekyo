import type { AnswerSlot, AssessmentCriterion } from './assessment.ts';
import { boundedList, criterionEvaluator, requireInputKinds, scored, structured } from './composable-grading.ts';
import { choice, fields, record, text } from './parse.ts';

export const setOrderRelationEvaluator = { id: 'set-order-relation', version: '1' } as const;

const maxEntries = 128;
const id = (v: unknown) => text(v, '关系项标识');
function ids(raw: unknown) {
  if (!Array.isArray(raw) || raw.length > maxEntries) throw new Error('关系项列表无效。');
  const result = raw.map(id);
  if (new Set(result).size !== result.length) throw new Error('关系项重复。');
  return result;
}

function associations(kind: 'pairs' | 'groups', raw: unknown) {
  const related = new Map<string, string>();
  const add = (from: string, to: string) => {
    if (related.has(from) || related.size === maxEntries) throw new Error('关系重复或超出预算。');
    related.set(from, to);
  };
  if (kind === 'pairs') {
    if (!Array.isArray(raw) || raw.length > maxEntries) throw new Error('配对列表无效。');
    for (const pair of raw) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new Error('配对须有两个标识。');
      add(id(pair[0]), id(pair[1]));
    }
  } else {
    const groups = Object.entries(record(raw));
    if (groups.length > maxEntries) throw new Error('分组超出预算。');
    for (const [group, members] of groups) for (const member of ids(members)) add(member, id(group));
  }
  return related;
}

function orderScore(expected: readonly string[], actual: readonly string[], mode: 'exact' | 'lcs' | 'inversion') {
  const indices = actual.map(entry => expected.indexOf(entry));
  if (indices.some(index => index < 0)) return 0;
  if (mode === 'exact') return Number(expected.length === actual.length && indices.every((v, i) => v === i));
  if (mode === 'inversion') {
    if (expected.length < 2) return Number(indices.length === expected.length);
    let aligned = 0;
    for (const [i, index] of indices.entries()) for (let j = 0; j < i; j++) if (indices[j]! < index) aligned++;
    return 2 * aligned / (expected.length * (expected.length - 1));
  }
  // With unique items, LCS is the longest increasing subsequence of their expected positions.
  const lengths: number[] = [];
  for (const [i, index] of indices.entries()) {
    let length = 1;
    for (let j = 0; j < i; j++) if (indices[j]! < index) length = Math.max(length, lengths[j]! + 1);
    lengths.push(length);
  }
  return Math.max(0, ...lengths) / expected.length;
}

function readRule(criterion: AssessmentCriterion, slots?: readonly AnswerSlot[]) {
  requireInputKinds(criterion, slots, ['structured']);
  const params = record(criterion.parameters);
  fields(params, 'kind', 'expected', 'scoring', 'diagnosticRules');
  const kind = choice(params.kind, ['selection', 'order', 'pairs', 'groups'] as const, '关系类型');
  if (kind === 'pairs' || kind === 'groups') {
    const expected = associations(kind, params.expected);
    if (!expected.size) throw new Error('须提供预期关系。');
    const scoring = choice(params.scoring ?? 'exact', ['exact', 'proportional'] as const, '关系计分');
    return ([answer]: readonly Parameters<typeof structured>[0][]) => {
      const actual = structured(answer);
      if (actual?.kind !== kind) return scored(0);
      const pairs = associations(kind, actual[kind]);
      const matched = [...pairs].filter(([key, value]) => expected.get(key) === value).length;
      return scored(scoring === 'exact' ? Number(matched === expected.size && matched === pairs.size)
        : matched / Math.max(expected.size, pairs.size));
    };
  }
  const expected = ids(boundedList(params.expected, maxEntries, '预期关系'));
  if (kind === 'order') {
    const mode = choice(params.scoring ?? 'exact', ['exact', 'lcs', 'inversion'] as const, '排序计分');
    return ([answer]: readonly Parameters<typeof structured>[0][]) => {
      const actual = structured(answer);
      return scored(actual?.kind === kind ? orderScore(expected, ids(actual.ids), mode) : 0);
    };
  }
  const mode = choice(params.scoring ?? 'exact', ['exact', 'omissions-half', 'jaccard'] as const, '多选计分');
  return ([answer]: readonly Parameters<typeof structured>[0][]) => {
    const actual = structured(answer);
    if (actual?.kind !== kind) return scored(0);
    const selected = ids(actual.ids);
    const matched = selected.filter(key => expected.includes(key)).length;
    if (mode === 'jaccard') return scored(matched / (expected.length + selected.length - matched));
    if (matched === expected.length && matched === selected.length) return scored(1);
    return scored(mode === 'omissions-half' && matched > 0 && matched === selected.length ? 0.5 : 0);
  };
}

export const { validate: validateSetOrderRelation, evaluate: evaluateSetOrderRelation } =
  criterionEvaluator(setOrderRelationEvaluator, readRule);
