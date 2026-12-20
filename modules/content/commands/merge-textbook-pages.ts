// 保留：待接线功能，勿为行数删除（Owner 2026-12-10 纪律）
import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { compact, contentConflict } from '../views/parse.ts';
import { checkTextbookBasis, mergeTextbookBasis, type TextbookPage } from '../views/textbook-page.ts';
import { parseMergeTextbookPages } from './textbook/input.ts';
import { correctTextbookPage, readTextbookHead, verifyMovedContent } from './textbook/writes.ts';

function reserveMovedBlockIds(page: TextbookPage, sourceId: string, used: Set<string>) {
  const ids = new Map<string, string>();
  for (const { id } of page.blocks) if (!used.has(id)) {
    ids.set(id, id);
    used.add(id);
  }
  for (const { id } of page.blocks) {
    if (ids.has(id)) continue;
    const prefix = `${sourceId}-${id.slice(0, 80)}`;
    let assigned = prefix;
    for (let suffix = 1; used.has(assigned); suffix++) assigned = `${prefix}-${suffix}`;
    ids.set(id, assigned);
    used.add(assigned);
  }
  return ids;
}

export default defineCommand({
  type: 'content.mergeTextbookPages',
  destructive: true,
  schema: { parse: parseMergeTextbookPages },
  async write(ctx, input) {
    const target = await readTextbookHead(ctx, input.target);
    await checkTextbookBasis(ctx.read, target.page.basis ?? []);
    let basis = target.page.basis;
    const tags = new Set(target.page.tags);
    const blocks = [...target.page.blocks];
    const used = new Set([
      ...blocks.map(b => b.id), ...(target.page.retiredBlockIds ?? []),
      ...(target.page.movedBlocks ?? []).map(move => move.blockId),
    ]);
    const writes: FactWrite[] = [];
    for (const source of input.sources) {
      const { snapshot, page } = await readTextbookHead(ctx, source);
      if (snapshot.purpose.length !== target.snapshot.purpose.length ||
          snapshot.purpose.some(purpose => !target.snapshot.purpose.includes(purpose))) {
        throw contentConflict('教材合并要求来源页与目标页的用途一致。', 'merge_purpose_mismatch');
      }
      await verifyMovedContent(ctx, page);
      if (page.basis) basis = mergeTextbookBasis(basis, page.basis);
      for (const tag of page.tags ?? []) tags.add(tag);
      const ids = reserveMovedBlockIds(page, source.id, used);
      for (const block of page.blocks) {
        blocks.push({ ...block, id: ids.get(block.id)!, parentId: block.parentId === null ? null : ids.get(block.parentId)! });
      }
      const movedBlocks = [...(page.movedBlocks ?? []), ...page.blocks.map(block => ({
        blockId: block.id, pageId: input.target.id,
        ...compact({ targetBlockId: ids.get(block.id) === block.id ? undefined : ids.get(block.id) }),
      }))];
      writes.push(correctTextbookPage(snapshot, { ...page, blocks: [], archived: true, mergedInto: input.target.id, movedBlocks }));
    }
    return [correctTextbookPage(target.snapshot, {
      ...target.page, blocks, mergedFrom: [...(target.page.mergedFrom ?? []), ...input.sources.map(s => s.id)],
      ...compact({ basis, tags: tags.size ? [...tags] : undefined }),
    }), ...writes];
  },
});
