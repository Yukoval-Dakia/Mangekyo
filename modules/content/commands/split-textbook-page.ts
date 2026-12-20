// 保留：待接线功能，勿为行数删除（Owner 2026-12-10 纪律）
import { defineCommand } from '@mangekyo/kernel';
import { compact, contentInvalid } from '../views/parse.ts';
import { parseTextbookPage, textbookPageType, type TextbookBlock } from '../views/textbook-page.ts';
import { parseSplitTextbookPage } from './textbook/input.ts';
import { correctTextbookPage, readTextbookHead, verifyMovedContent } from './textbook/writes.ts';

function selectSubtrees(blocks: readonly TextbookBlock[], selected: Set<string>) {
  const byId = new Map(blocks.map(block => [block.id, block]));
  for (const id of selected) if (!byId.has(id)) throw contentInvalid(`教材块不存在：${id}`);
  return blocks.filter(block => {
    for (let id: string | null = block.id; id !== null; id = byId.get(id)!.parentId) if (selected.has(id)) return true;
    return false;
  });
}

export default defineCommand({
  type: 'content.splitTextbookPage',
  destructive: true,
  schema: { parse: parseSplitTextbookPage },
  async write(ctx, input) {
    const { snapshot, page } = await readTextbookHead(ctx, input.source);
    const blocks = selectSubtrees(page.blocks, new Set(input.blockIds));
    await verifyMovedContent(ctx, page, blocks);
    const moved = new Set(blocks.map(block => block.id));
    const child = parseTextbookPage({
      title: input.title, parentPageId: input.source.id, ...compact({ basis: page.basis, tags: page.tags }),
      blocks: blocks.map(block => (block.parentId !== null && !moved.has(block.parentId) ? { ...block, parentId: null } : block)),
    });
    return [
      correctTextbookPage(snapshot, {
        ...page, blocks: page.blocks.filter(block => !moved.has(block.id)),
        movedBlocks: [...(page.movedBlocks ?? []), ...blocks.map(block => ({ blockId: block.id, pageId: input.newId }))],
      }),
      { kind: 'create', id: input.newId, factType: textbookPageType, data: child, purpose: snapshot.purpose },
    ];
  },
});
