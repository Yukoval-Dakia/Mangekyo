import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { assetType, checkQuestionTeachingSources, requireTextbookBodyBasis } from '../views/asset-contract.ts';
import { refreshIntakeQuestionSources } from './question/refresh-sources.ts';
import { unheldSourceRead } from '../views/intake-question-graph.ts';
import { refreshIntakeQuestionSourcesCommand } from '../views/intake-question-bank.ts';
import { contentConflict, contentRevisionConflict, fields, pageId, record, revision } from '../views/parse.ts';
import { parseQuestionMetaDraft, questionMetaDraftId, questionMetaDraftType } from '../views/question-state.ts';
import { supersedePendingMetaDraft } from './question/writes.ts';

export default defineCommand({
  type: refreshIntakeQuestionSourcesCommand, destructive: true,
  schema: { parse(input: unknown) {
    const value = record(input);
    fields(value, 'id', 'expectedRev');
    return { id: pageId(value.id), expectedRev: revision(value.expectedRev) };
  } },
  async write(ctx, { id, expectedRev }): Promise<readonly FactWrite[]> {
    const question = await ctx.read.fact(id, { mode: 'following' });
    if (question.type !== assetType || question.ref.rev !== expectedRev) {
      throw contentRevisionConflict('题目基版已变化。', 'question_revision_conflict');
    }
    const read = unheldSourceRead(ctx.read);
    const asset = await refreshIntakeQuestionSources(read, question);
    if (!asset) return [];
    for (const block of asset.blocks) requireTextbookBodyBasis(block.body, asset.basis ?? []);
    await checkQuestionTeachingSources(read, asset);
    const metadata = await ctx.read.fact(await questionMetaDraftId(question.ref), { mode: 'following' });
    const draft = metadata.type === questionMetaDraftType ? parseQuestionMetaDraft(metadata.value) : null;
    if (!draft || draft.id !== id || draft.expectedRev !== expectedRev) {
      throw contentConflict('活元信息与题版不匹配。', 'question_meta_mismatch');
    }
    const nextRev = revision(expectedRev + 1);
    return [
      { kind: 'correct', id, expectedRev, data: asset },
      ...await supersedePendingMetaDraft(ctx.read, question.ref),
      { kind: 'create', id: await questionMetaDraftId({ ...question.ref, rev: nextRev }), factType: questionMetaDraftType, purpose: metadata.purpose, data: { ...draft, expectedRev: nextRev } },
    ];
  },
});
