import { defineCommand, type FactSnapshot, type FactWrite, type Revision, type Tick } from '@mangekyo/kernel';
import { knowledgeEdgeType, parseEdgeWrite, verifyKnowledgeEdge } from '../views/knowledge-edge.ts';
import {
  contentConflict, contentInvalid, editSequence, fields, list, pageId, purposeList, record,
} from '../views/parse.ts';
import { checkTextbookBasis, parseTextbookPage, requireTextbookBodyBasis, textbookPageFrom, textbookPageType, verifyTextbookBodyReference } from '../views/textbook-page.ts';
import { edgePurposes } from './knowledge-edge/purposes.ts';

export default defineCommand({
  type: 'content.createTextbookPage', destructive: false,
  schema: { parse(input: unknown) {
    const value = record(input);
    fields(value, 'id', 'clientEditSeq', 'purpose', 'page', 'authoredEdges');
    const authoredEdges = value.authoredEdges === undefined ? [] : list(value.authoredEdges).map(parseEdgeWrite);
    if (authoredEdges.length > 12) throw contentInvalid('教材关联过多。');
    return { id: pageId(value.id), clientEditSeq: editSequence(value.clientEditSeq), purpose: purposeList(value.purpose, '教材用途'), page: parseTextbookPage(value.page), authoredEdges };
  } },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const { page } = input;
    if (page.reflectionDecisions) throw contentInvalid('教材边注只能由本人在已有教材中确认。');
    if (page.archived || page.retiredBlockIds || page.movedBlocks || page.mergedFrom) {
      throw contentInvalid('教材归档或移动记录必须由现有页生成。');
    }
    if (page.parentPageId && textbookPageFrom(await ctx.read.fact(page.parentPageId, { mode: 'following' })).archived) {
      throw contentConflict('教材父页已归档。', 'page_archived');
    }
    if (page.basis) await checkTextbookBasis(ctx.read, page.basis);
    for (const block of page.blocks) {
      if (page.basis) requireTextbookBodyBasis(block.body, page.basis);
      await verifyTextbookBodyReference(ctx, block.body);
    }
    const data = { ...page, updatedAt: page.updatedAt ?? new Date().toISOString() };
    const writes: FactWrite[] = [{ kind: 'create', id: input.id, factType: textbookPageType, data, purpose: input.purpose }];
    const created: FactSnapshot = { ref: { id: input.id, learner: ctx.learner, rev: 1 as Revision }, type: textbookPageType, value: data, purpose: input.purpose, accessEpoch: '0' as Tick };
    const readWithCreated = { ...ctx.read, fact: (id: typeof input.id, opts: Parameters<typeof ctx.read.fact>[1]) => id === input.id ? Promise.resolve(created) : ctx.read.fact(id, opts) };
    for (const { id, edge, purpose } of input.authoredEdges) {
      const target = edge.to.sourceUse;
      if ((edge.kind !== 'explains' && edge.kind !== 'derived_from') || edge.from.kind !== 'chapter' || edge.from.sourceUse.id !== input.id ||
          target.id === input.id || !page.basis?.some(b => b.id === target.id && b.rev === target.rev && b.epoch === target.accessEpoch)) {
        throw contentInvalid('教材关联必须指向已核对的教材依据。');
      }
      const sources = await verifyKnowledgeEdge({ ...ctx, read: readWithCreated }, edge);
      writes.push({ kind: 'create', id, factType: knowledgeEdgeType, data: edge, purpose: edgePurposes(purpose, sources) });
    }
    return writes;
  },
});
