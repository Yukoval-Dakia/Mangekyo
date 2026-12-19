import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import {
  buildAuthoredTextbookDraft, buildCompanionTextbookRevisionDraft, textbookGrowthLimit,
} from './views/textbook-authoring.ts';

it('MAN-672 自动编写需要来源和两块实质内容，不能用空列表凑数或丢弃超限块', async () => {
  const context = { concept: { id: '2'.repeat(26), title: '速度', rev: 1 } };
  const requestId = 'author-speed';
  const overview = { id: 'intro', parentId: null, body: { kind: 'text' as const, text: '速度有方向。' } };
  const example = { id: 'example', parentId: null, body: { kind: 'text' as const, text: '向东每秒两米。' } };
  const draft = { mode: 'full' as const, title: '速度', blocks: [overview, example] };
  await expect(buildAuthoredTextbookDraft({ requestId, context: {}, draft }))
    .rejects.toMatchObject({ code: 'no_sufficient_basis' });
  const list = { id: 'empty', parentId: null, body: { kind: 'list' as const, order: 'bullet' as const } };
  for (const blocks of [[overview], [overview, list]]) {
    await expect(buildAuthoredTextbookDraft({ requestId, context, draft: { ...draft, blocks } }))
      .rejects.toMatchObject({ code: 'invalid_draft' });
  }
  const blocks = Array.from({ length: 65 }, (_, i) => ({ ...example, id: 'b' + i }));
  await expect(buildAuthoredTextbookDraft({ requestId, context, draft: { ...draft, blocks } }))
    .rejects.toMatchObject({ code: 'invalid_draft' });
  const { summary } = await buildAuthoredTextbookDraft({ requestId, context, draft });
  expect(summary).toMatchObject({ blockCount: 2, basisCount: 1 });
});

it('MAN-672 按拟写入后的块数、Unicode 正文和当前修订限制自动扩写', async () => {
  const text = (value: string) => ({ kind: 'text' as const, text: value });
  const blocks = [{ id: 'original', parentId: null, body: text('我的理解') }];
  expect(textbookGrowthLimit(19, blocks, [text('𠮷'.repeat(11996))])).toBeUndefined();
  expect(textbookGrowthLimit(19, blocks, [text('𠮷'.repeat(11997))])).toBe('textbook_size_limit');
  expect(textbookGrowthLimit(1, blocks, Array(32).fill(text('例题')))).toBe('textbook_block_limit');
  const page = { id: factId('1'.repeat(26)), rev: 20 as Revision, blocks };
  const update = { rationale: '补充', suggestedAddition: '再写一段' };
  const { revision } = await buildCompanionTextbookRevisionDraft({ ...page, rev: 19 as Revision }, update);
  expect(revision.edits).toMatchObject([{ kind: 'insert', parentId: 'original' }]);
  await expect(buildCompanionTextbookRevisionDraft(page, update)).rejects.toMatchObject({
    code: 'textbook_revision_limit',
  });
  expect(page.blocks).toEqual([{ id: 'original', parentId: null, body: text('我的理解') }]);
});
