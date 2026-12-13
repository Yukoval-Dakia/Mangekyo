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
