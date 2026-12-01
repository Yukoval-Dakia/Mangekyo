import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { editSequence, fields, list, pageId, record, text } from '../parse.ts';
import { checkTextbookBasis, parseTextbookPage, requireTextbookBodyBasis, textbookPageFrom, textbookPageType, verifyTextbookBodyReference } from '../textbook-page.ts';
import { edgePurposes, knowledgeEdgeType, parseEdgeWrite, verifyKnowledgeEdge } from '../knowledge-edge.ts';
import type { FactSnapshot, Revision, Tick } from '@mangekyo/kernel';

export default defineCommand({
  type: 'content.createTextbookPage',
  destructive: false,
  schema: {
    parse(input: unknown) {
      const value = record(input);
      fields(value, 'id', 'clientEditSeq', 'purpose', 'page', 'authoredEdges');
      const purpose = value.purpose === undefined
        ? ['storage']
        : list(value.purpose).map(entry => text(entry, '用途'));
      if (!purpose.length || new Set(purpose).size !== purpose.length) throw new Error('教材用途无效。');
      const authoredEdges = value.authoredEdges === undefined ? [] : list(value.authoredEdges).map(parseEdgeWrite);
      if (authoredEdges.length > 12) throw new Error('教材关联过多。');
      return { id: pageId(value.id), clientEditSeq: editSequence(value.clientEditSeq), purpose, page: parseTextbookPage(value.page), authoredEdges };
    },
  },
  write: async (ctx, input): Promise<readonly FactWrite[]> => {
    if (input.page.archived || input.page.retiredBlockIds || input.page.movedBlocks || input.page.mergedFrom) {
      throw new Error('教材归档或移动记录必须由现有页生成。');
    }
    if (input.page.parentPageId) {
      const parent = textbookPageFrom(await ctx.read.fact(input.page.parentPageId, { mode: 'following' }));
      if (parent.archived) throw new Error('教材父页已归档。');
    }
    if (input.page.basis) await checkTextbookBasis(ctx.read, input.page.basis);
    for (const block of input.page.blocks) {
      if (input.page.basis) requireTextbookBodyBasis(block.body, input.page.basis);
      await verifyTextbookBodyReference(ctx, block.body);
    }
    const data = { ...input.page, updatedAt: input.page.updatedAt ?? new Date().toISOString() };
    const writes: FactWrite[] = [{ kind: 'create', id: input.id, factType: textbookPageType, data, purpose: input.purpose }];
    const page: FactSnapshot = {
      ref: { id: input.id, learner: ctx.learner, rev: 1 as Revision },
      type: textbookPageType, value: data, purpose: input.purpose, accessEpoch: '0' as Tick,
    };
    for (const { id, edge, purpose } of input.authoredEdges) {
      const target = edge.to.sourceUse;
      if ((edge.kind !== 'explains' && edge.kind !== 'derived_from') || edge.from.kind !== 'chapter' ||
          edge.from.sourceUse.id !== input.id || target.id === input.id ||
          !input.page.basis?.some(basis => basis.id === target.id && basis.rev === target.rev && basis.epoch === target.accessEpoch))
        throw new Error('教材关联必须指向已核对的教材依据。');
      const sources = await verifyKnowledgeEdge({ ...ctx, read: { ...ctx.read,
        fact: (sourceId, options) => sourceId === input.id ? Promise.resolve(page) : ctx.read.fact(sourceId, options),
      } }, edge);
      writes.push({ kind: 'create', id, factType: knowledgeEdgeType, data: edge, purpose: edgePurposes(purpose, sources) });
    }
    return writes;
  },
});
