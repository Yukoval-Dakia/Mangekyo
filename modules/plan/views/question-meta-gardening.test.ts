import { expect, it } from 'vitest';
import { parseQuestionMetaDraft, validateQuestionMetaReferences } from '@mangekyo/module-content/views/question-state';
import { buildQuestionMetaGardeningProposal, type QuestionMetaGardeningSuggestion } from './question-meta-gardening.ts';

const q = '01ARZ3NDEKTSV4RRFFQ69G5FAV', other = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const candidate = { id: q as never, rev: 1 as never, accessEpoch: '0', purpose: ['teaching'], title: '题', prompt: '求值' };
const wire = (id: string, rev = 1) => JSON.stringify({ v: 1, fact: { id, rev, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' } });
const tag = (term: string, ref: string) => ({ kind: 'target_skill' as const, term, scope: '题', source_ref: ref });
const solution = (method: string, ref: string) => ({ method, explanation: '步骤', source_ref: ref });
const ladder = (ref: string) => ({ l1: '看', l2: '第一步', l3: '完整', source_ref: ref });
const build = (suggestion: QuestionMetaGardeningSuggestion) => buildQuestionMetaGardeningProposal(candidate, suggestion);

it('filters unverified source_ref per item, keeps verified ones, and preserves the reference guard', () => {
  const valid = wire(q), stale = wire(q, 2), foreign = wire(other);
  const prop = build({
    tags: [tag('保留', valid), tag('伪造', foreign)],
    solutions: [solution('合法解', valid), solution('跨版解', stale)],
    hint_ladder: ladder(foreign),
  });
  expect(prop?.input.append_metadata).toMatchObject({ tags: [expect.objectContaining({ term: '保留' })],
    solutions: [expect.objectContaining({ method: '合法解' })] });
  expect(prop?.input.append_metadata).not.toHaveProperty('hint_ladder');
  expect(build({ tags: [], solutions: [], hint_ladder: ladder(valid) })?.input.append_metadata).toMatchObject({ hint_ladder: { source_ref: valid } });
  expect(build({ tags: [], solutions: [] })).toBeNull();
  expect(build({ tags: [tag('伪造', foreign)], solutions: [solution('跨版解', stale)], hint_ladder: ladder(foreign) })).toBeNull();
  const draft = parseQuestionMetaDraft({ id: q as never, expectedRev: 1 as never, sticky: true,
    basis: [{ id: q as never, rev: 1 as never, epoch: '0', type: 'content.asset' }], append_metadata: { tags: [tag('伪造', foreign)], solutions: [] } });
  expect(() => validateQuestionMetaReferences(draft)).toThrow('请先打开题目元信息引用的来源版本。');
});
