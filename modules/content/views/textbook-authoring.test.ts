import { learnerId, stableId } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { buildAuthoredTextbookDraft, type AuthoredTextbookSection } from './textbook-authoring.ts';

const heading = '磁场反转时的安培力';
const fields = {
  heading, kind: 'pitfall', trigger: '只反转磁场', misconception: '电流反向，力一定反向',
  whyWrong: '磁场同时反向', criterion: '两个因子的符号是否同时变化？',
} as const;
const project = async (...sections: AuthoredTextbookSection[]) => {
  const built = await buildAuthoredTextbookDraft({
    requestId: 'man-308',
    context: { concept: { id: '01KFS4AAA00000000000000001', title: '电磁感应' } },
    draft: { mode: 'full', title: heading, sections },
  });
  return built.page.page.blocks;
};

it('projects structured pitfalls into a single stable callout with an optional opening judgment', async () => {
  const blocks = await project(fields, {
    ...fields, body: '安培力仍向左。', criterion: ['先定电流方向', '再判断安培力'], bullets: ['原因：磁场同时反向'],
  });
  const rows = ['触发：只反转磁场', '误区：电流反向，力一定反向', '原因：磁场同时反向'];
  const callout = (index: number, lines: string[]) => ({
    id: `section-${index}-callout`, parentId: null,
    body: { kind: 'text', text: [`> [!pitfall] ${heading}`, ...lines.map(line => '> ' + line)].join('\n') },
  });
  expect(blocks).toEqual([
    callout(1, [...rows, '核对：两个因子的符号是否同时变化？']),
    callout(2, ['安培力仍向左。', ...rows, '核对：先定电流方向', '核对：再判断安培力']),
  ]);
});

it('retains existing prose and labeled bullets without requiring an extra paragraph', async () => {
  const blocks = await project(
    { heading, kind: 'pitfall', body: '不能只看电流方向。' },
    { heading, kind: 'pitfall', bullets: ['触发：磁场反向', '误区：力反向', '判据：两个因子同时反向'] },
  );
  expect(blocks.map(block => block.body)).toEqual([
    { kind: 'text', text: `> [!pitfall] ${heading}\n> 不能只看电流方向。` },
    { kind: 'text', text: `> [!pitfall] ${heading}\n> 触发：磁场反向\n> 误区：力反向\n> 判据：两个因子同时反向` },
  ]);
  await expect(project({ heading, kind: 'pitfall' })).rejects.toThrow('缺少判断或对照行');
  await expect(project({ ...fields, criterion: ['甲', '乙', '丙'] })).rejects.toThrow('正确判据最多 2 项');
});

it('MAN-307 写入微检验引用时复核题版，不接受普通见证、非题目资产或过期候选', async () => {
  const learner = learnerId(stableId('man307-learner'));
  const witnesses = ['bank', 'other', 'stale', 'concept'].map(name => ({
    id: stableId('man307', name), kind: name === 'concept' ? 'concept' : 'question', rev: 2,
  }));
  const candidateQuestions = [0, 2, 3].map(index => ({ questionId: witnesses[index]!.id, rev: index === 2 ? 1 : 2 }));
  const sections = witnesses.map(({ id }) => ({ kind: 'check' as const, heading, body: '比较反转前后的方向。', questionId: id }));
  const context = { learner, witnesses, candidateQuestions };
  const { page } = await buildAuthoredTextbookDraft({
    requestId: 'man307', context, draft: { mode: 'full', title: heading, sections },
  });
  expect(page.page.blocks.filter(b => b.body.kind === 'reference')).toMatchObject([
    { body: { role: 'question', target: { fact: { learner, id: witnesses[0]!.id, rev: 2 } } } },
  ]);
  const oversized = Array.from({ length: 33 }, () => sections[0]!);
  await expect(buildAuthoredTextbookDraft({
    requestId: 'man307-long', context, draft: { mode: 'full', title: heading, sections: oversized },
  })).rejects.toThrow('无法完整保留微检验题目');
});
