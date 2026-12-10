import { expect, it } from 'vitest';
import { SURFACE_BLOCK_MASKS } from '@mangekyo/kernel';
import { applySurfaceMask, computeContextDigest, estimateBlockTokens } from './views/learner-context-assembler.ts';

const digestOf = (context: ReturnType<typeof applySurfaceMask>) =>
  computeContextDigest({
    version: 1, surface: context.surface, privacyProfile: context.privacyProfile,
    omissions: context.omissions, watermark: context.watermark,
    blocks: context.blocks.map(block => ({
      id: block.id, cache: block.cache, renderedText: block.renderedText,
      items: block.items.map(item => [item.factId ?? '', item.rev ?? 0, item.text]),
    })),
  });

it('keeps the B4 scratch region inside the digest with its measured token cost', () => {
  const text = '临时手写草稿当步答疑上下文（位置=第 3 题；区域=有效墨迹；笔数=12；questionId=q1）：'
    + '仅围绕当前卡步提供非剧透启发引导，绝不给出完整解答或最终答案，不判分、不阻塞继续做题；临时草稿未沉淀入原件库。';
  const assembled = applySurfaceMask('copilot', 'standard', [{
    blockId: 'B4', provenance: 'turn_confirmed', priority: 4, regionMaxTokens: 160, basis: [],
    text, sourceLabel: 'temporary-pen-scratch', surfacesVisible: ['copilot'],
  }], { heldFactIds: new Set() });
  const b4 = assembled.blocks.find(block => block.id === 'B4');
  expect(b4).toBeDefined();
  expect(b4!.estimatedTokens).toBe(estimateBlockTokens(b4!.renderedText));
  expect(b4!.estimatedTokens).toBeGreaterThan(80);
  expect(assembled.digest).toBe(digestOf(assembled));
  expect(assembled.totalEstimatedTokens).toBe(assembled.blocks.reduce((sum, block) => sum + block.estimatedTokens, 0));
});

it('reserves B9 inside the total budget and folds an oversized omission ledger by counts', () => {
  const causes = ['held', 'turn_only', 'save_only', 'no_workspace_grant', 'budget', 'purpose_denied', 'stale_fallback', 'surface_masked'] as const;
  const blocks = ['B0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8'] as const;
  const preOmissions = blocks.flatMap((blockId, index) =>
    causes.slice(0, 4 + (index % 5)).map((cause, offset) => ({ cause, blockId, count: 1 + offset })));
  const candidates = blocks.map((blockId, index) => ({
    blockId, provenance: 'learner_declared' as const, text: '内容'.repeat(12), sourceLabel: '预算候选', priority: 10 + index,
  }));
  const assembled = applySurfaceMask('classroom', 'standard', candidates, {
    heldFactIds: new Set(), preOmissions, tokenBudgetOverride: 100,
  });
  const b9 = assembled.blocks.find(block => block.id === 'B9');
  expect(b9).toBeDefined();
  expect(b9!.estimatedTokens).toBe(estimateBlockTokens(b9!.renderedText));
  expect(b9!.estimatedTokens).toBeLessThanOrEqual(SURFACE_BLOCK_MASKS.classroom.blockBudgets.B9!);
  expect(b9!.renderedText).toContain('已省略');
  expect(b9!.items).toHaveLength(assembled.omissions.length);
  expect(assembled.omissions.length).toBeGreaterThanOrEqual(preOmissions.length);
  expect(assembled.totalEstimatedTokens).toBeLessThanOrEqual(100);
});
