import { expect, it } from 'vitest';
import { factId, learnerId, type FactId, type FactSnapshot, type ReadContext, type Revision, type Tick } from '@mangekyo/kernel';
import { assetType } from './asset-contract.ts';
import { knowledgeEdgeType } from './knowledge-edge.ts';
import { readQuestionPartMaterial } from './question-part-material.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const use = (suffix: string, rev = 1) => ({
  id: factId('01KFS4AAA0000000000000000' + suffix), rev: rev as Revision, accessEpoch: '4' as Tick,
});
const child = use('1'), parent = use('2', 3), link = use('3'), proof = use('4');
const blocks = [
  { id: 'prompt', parentId: null, body: { kind: 'text', text: '读图答题' } },
  { id: 'detail', parentId: 'prompt', body: { kind: 'formula', latex: 'x=1' } },
  { id: 'answer', parentId: 'prompt', body: { kind: 'text', text: '参考答案：保密' } },
];
function reader(denied?: FactId) {
  const reads: [FactId, number][] = [];
  const read = {
    async fact(id: FactId, options: Parameters<ReadContext['fact']>[1]) {
      if (options.mode !== 'pinned' || options.requirePurpose !== 'teaching') throw new Error('未固定教学用途');
      if (id === denied) throw new Error('见证已撤权');
      reads.push([id, options.rev]);
      const value = id === link.id ? {
        kind: 'part_of', from: { kind: 'question', sourceUse: child }, to: { kind: 'question', sourceUse: parent },
        sourceUses: [parent, child, use('2', 2)], verification: proof, scope: 'question-part:1',
      } : { kind: 'question', title: '材料', promptBlockId: 'prompt', blocks };
      return {
        ref: { id, rev: options.rev, learner }, value, purpose: ['teaching'], accessEpoch: link.accessEpoch,
        type: id === link.id ? knowledgeEdgeType : assetType,
      } as FactSnapshot;
    },
  } as ReadContext;
  return { read, reads };
}

it('selects the exact parent revision among multiple witnesses and projects only public blocks', async () => {
  const { read, reads } = reader();
  expect(await readQuestionPartMaterial(read, child, link)).toEqual({
    blockId: 'prompt', source: { ...parent, type: assetType },
    pieces: [{ blockId: 'prompt', text: '读图答题' }], blocks: [{ kind: 'formula', id: 'detail', latex: 'x=1' }],
  });
  expect(reads).toEqual([link, parent, child, use('2', 2), proof].map(({ id, rev }) => [id, rev]));
});

it.each([proof.id, child.id, parent.id])('rejects a revoked part witness %s', async id => {
  await expect(readQuestionPartMaterial(reader(id).read, child, link)).rejects.toThrow('见证已撤权');
});

it('rejects an edge to another child revision before opening its sources', async () => {
  const { read, reads } = reader();
  await expect(readQuestionPartMaterial(read, use('1', 2), link)).rejects.toThrow('题组关系已变化');
  expect(reads).toEqual([[link.id, link.rev]]);
});
