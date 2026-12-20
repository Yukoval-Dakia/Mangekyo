import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { assetType, checkQuestionTeachingSources, questionAsset, refreshPurposeOnlyTeachingSources } from '../views/asset-contract.ts';
import {
  contentConflict, contentInvalid, contentRevisionConflict, fields, hasPurpose, pageId, record, revision,
} from '../views/parse.ts';
import { parseQuestionMetaDraft, questionMetaDraftId, questionMetaDraftType, readQuestionState } from '../views/question-state.ts';
import { supersedePendingMetaDraft } from './question/writes.ts';

export default defineCommand({
  type: 'content.setQuestionTeaching', destructive: true,
  schema: { parse(input: unknown) {
    const value = record(input);
    fields(value, 'id', 'expectedRev', 'allowed');
    if (typeof value.allowed !== 'boolean') throw contentInvalid('请明确题目教学用途。');
    return { id: pageId(value.id), expectedRev: revision(value.expectedRev), allowed: value.allowed };
  } },
  async write(ctx, { id, expectedRev, allowed }): Promise<readonly FactWrite[]> {
    const question = await ctx.read.fact(id, { mode: 'following' });
    if (question.type !== assetType || question.ref.rev !== expectedRev) {
      throw contentRevisionConflict('题目基版已变化。', 'question_revision_conflict');
    }
    const asset = questionAsset(question.value);
    if (hasPurpose(question.purpose, 'teaching') === allowed) return [];
    const purpose = allowed ? ['storage', 'teaching'] : ['storage'];
    const { snapshot: state } = await readQuestionState(ctx.read, id);
    const metadata = await ctx.read.fact(await questionMetaDraftId(question.ref), { mode: 'following' });
    const draft = metadata.type === questionMetaDraftType ? parseQuestionMetaDraft(metadata.value) : null;
    if (!draft || draft.id !== id || draft.expectedRev !== expectedRev) {
      throw contentConflict('活元信息与题版不匹配。', 'question_meta_mismatch');
    }
    let refreshedDraftBasis = draft.basis;
    if (allowed) {
      await checkQuestionTeachingSources(ctx.read, { ...asset, basis: await refreshPurposeOnlyTeachingSources(ctx.read, asset.basis ?? []) });
      refreshedDraftBasis = await refreshPurposeOnlyTeachingSources(ctx.read, draft.basis);
      await checkQuestionTeachingSources(ctx.read, { basis: refreshedDraftBasis });
    }
    const superseded = await supersedePendingMetaDraft(ctx.read, question.ref);
    const nextRev = revision(expectedRev + 1);
    return [
      { kind: 'set_purpose', id, expectedRev, purpose },
      { kind: 'set_purpose', id: state.ref.id, expectedRev: state.ref.rev, purpose },
      ...(superseded.length ? superseded : [{ kind: 'set_purpose' as const, id: metadata.ref.id, expectedRev: metadata.ref.rev, purpose: ['storage'] }]),
      { kind: 'create', id: await questionMetaDraftId({ ...question.ref, rev: nextRev }), factType: questionMetaDraftType, purpose, data: { ...draft, expectedRev: nextRev, basis: refreshedDraftBasis } },
    ];
  },
});
