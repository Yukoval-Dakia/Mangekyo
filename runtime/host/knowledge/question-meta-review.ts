import { isFactUnavailable, type ReadContext, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import {
  AssetBasisError, checkQuestionTeachingSources, questionAsset, questionPrompt, type AssetReadContext,
} from '@mangekyo/module-content/views/asset-contract';
import { parseQuestionMetaProposal } from '@mangekyo/module-content/views/question-authoring';
import { previewQuestionMeta, QuestionMetaConflict } from '@mangekyo/module-content/views/question-state';
import { isUlidToken } from '@mangekyo/module-companion/views/recall-budget';
import { jsonDeepEqual, safeSlice } from '@mangekyo/module-content/views/parse';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { purpose } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { listMemoryHolds } from './memory-holds.ts';

export async function reviewQuestionMeta(
  tx: ReadTransaction, input: unknown, held: ReadonlySet<string>, teaching: Pick<ReadContext, 'fact'>,
) {
  const read: AssetReadContext['read'] = {
    async fact(id, options) {
      if (held.has(id)) throw new AssetBasisError('来源已暂缓。');
      if (options.mode === 'pinned') {
        const current = await teaching.fact(id, { mode: 'following' });
        if (current.ref.rev !== options.rev) throw new AssetBasisError('来源版本已变化。');
      }
      return teaching.fact(id, options);
    },
  };
  const proposal = trySync(() => parseQuestionMetaProposal(input));
  if (!proposal) return;
  try {
    const { target, data, previous } = await previewQuestionMeta({ learner: tx.learner, read }, proposal);
    const question = questionAsset(target.value);
    await checkQuestionTeachingSources(read, question);
    await checkQuestionTeachingSources(read, data);
    const before = previous.append_metadata;
    const after = data.append_metadata;
    const changes: string[] = [];
    if (proposal.append_metadata.tags.length) {
      const terms = proposal.append_metadata.tags.filter(tag => tag.kind !== 'discriminator' && !isUlidToken(tag.term))
        .map(tag => tag.term).join('、');
      changes.push(`标签 ${before?.tags.length ?? 0} → ${after.tags.length}${terms ? `（${terms}）` : ''}`);
    }
    if (proposal.append_metadata.solutions.length) {
      const methods = proposal.append_metadata.solutions.map(solution => solution.method).filter(name => !isUlidToken(name)).join('、');
      changes.push(`解法 ${before?.solutions.length ?? 0} → ${after.solutions.length}${methods ? `（${methods}）` : ''}`);
    }
    if (after.hint_ladder && !jsonDeepEqual(before?.hint_ladder ?? null, after.hint_ladder)) {
      changes.push(before?.hint_ladder ? '三阶提示 → 修订三阶提示' : '无提示 → 三阶提示');
    }
    if (!changes.length) changes.push('三阶提示保持不变');
    const source = `${safeSlice(question.title, 36)} · 第 ${target.ref.rev} 版，${proposal.basis.length} 条依据`;
    return {
      id: target.ref.id,
      title: safeSlice(stripMkxToFallback(questionPrompt(question)).trim() || question.title, 96),
      summary: `${changes.join(' · ')} · 来源：${source}`,
    };
  } catch (error) {
    if (error instanceof AssetBasisError || error instanceof QuestionMetaConflict || isFactUnavailable(error)) return;
    throw error;
  }
}

export async function canAcceptQuestionMeta(tx: ReadTransaction, input: unknown) {
  const read = createExternalSourceReader(tx, { purpose });
  return Boolean(await reviewQuestionMeta(tx, input, await listMemoryHolds(tx), read));
}
