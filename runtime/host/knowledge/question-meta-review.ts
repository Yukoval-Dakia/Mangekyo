import {
  createAuthorizedFactReader, deletionWatermark, isFactUnavailable, stableId,
  type ExternalSourceCheck, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import {
  AssetBasisError, assetBodyReference, checkQuestionTeachingSources, parseTextbookBasis, questionAsset,
  questionPrompt, type AssetBasis, type AssetReadContext,
} from '@mangekyo/module-content/views/asset-contract';
import { parseQuestionMetaProposal } from '@mangekyo/module-content/views/question-authoring';
import {
  parseQuestionMetaDraft, previewQuestionMeta, QuestionMetaConflict, questionMetaDraftId,
  validateQuestionMetaReferences, type QuestionMetaDraft,
} from '@mangekyo/module-content/views/question-state';
import { isUlidToken } from '@mangekyo/module-companion/views/recall-budget';
import { findFact, jsonDeepEqual, pageId, record, revision, safeSlice } from '@mangekyo/module-content/views/parse';
import { captureSourceType, isExternalSourceData } from '@mangekyo/module-capture/views/source';
import { createExternalSourceReader, externalSourceRecipient, verifyExternalSourceFact } from '../core/external-source-host.ts';
import { externalTeachingRecipients } from '../core/settings.ts';
import { purpose as teachingPurpose } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { listMemoryHolds } from './memory-holds.ts';

type Reader = AssetReadContext['read'];

export async function questionReviewGrant(tx: ReadTransaction, recipientId: string) {
  return stableId('question-meta-review', tx.learner, recipientId, await deletionWatermark(tx));
}

function assertActive(held: ReadonlySet<string>, id: string) {
  if (held.has(id)) throw new AssetBasisError('题目或来源已暂缓。', 'basis_stale');
}

async function checkSources(
  read: Reader, held: ReadonlySet<string>, target: FactSnapshot, draft?: QuestionMetaDraft,
  added: readonly AssetBasis[] = [],
) {
  assertActive(held, target.ref.id);
  const question = questionAsset(target.value);
  for (const { body } of question.blocks) {
    const ref = assetBodyReference(body);
    if (ref) assertActive(held, ref.fact.id);
  }
  if (draft) validateQuestionMetaReferences(draft);
  // Only the exact self-witness belongs to the draft. Every external dependency still requires teaching.
  const sources = draft?.basis.filter(w => w.id !== target.ref.id || w.rev !== target.ref.rev
    || w.type !== target.type || w.epoch !== target.accessEpoch) ?? [];
  await checkQuestionTeachingSources({
    fact(id, options) {
      assertActive(held, id);
      return read.fact(id, options);
    },
  }, { basis: [...question.basis ?? [], ...sources, ...added] });
  return question;
}

export async function checkQuestionRevisionSources(
  target: FactSnapshot, held: ReadonlySet<string>, own: Reader, teaching: Reader, added?: readonly AssetBasis[],
) {
  const metaId = await questionMetaDraftId(target.ref);
  assertActive(held, metaId);
  const meta = await findFact(own, metaId);
  await checkSources(teaching, held, target, meta && parseQuestionMetaDraft(meta.value), added);
  return meta;
}

export async function reviewQuestionMeta(
  tx: ReadTransaction, input: unknown, held: ReadonlySet<string>, purpose: string, check?: ExternalSourceCheck,
) {
  const proposal = trySync(() => parseQuestionMetaProposal(input));
  if (!proposal) return;
  const metaId = await questionMetaDraftId({ learner: tx.learner, id: proposal.id, rev: proposal.expectedRev });
  const teaching = createAuthorizedFactReader(tx, teachingPurpose, () => true);
  const own = purpose === teachingPurpose ? teaching : createExternalSourceReader(tx, { purpose });
  let recipient: ReturnType<typeof externalSourceRecipient> | undefined;
  const read: Reader = {
    async fact(id, options) {
      assertActive(held, id);
      const reader = id === proposal.id || id === metaId ? own : teaching;
      if (options.mode === 'pinned') {
        const current = await reader.fact(id, { mode: 'following' });
        if (current.ref.rev !== options.rev) throw new AssetBasisError('来源版本已变化。');
      }
      const source = await reader.fact(id, options);
      if (source.type === captureSourceType && isExternalSourceData(source.value)) {
        if (!check || !proposal.reviewGrant) throw new AssetBasisError('缺少原始教学授权。');
        if (!recipient) {
          for (const route of await externalTeachingRecipients()) {
            if (await questionReviewGrant(tx, route.id) === proposal.reviewGrant) {
              recipient = externalSourceRecipient(route.id);
              break;
            }
          }
        }
        if (!recipient) throw new AssetBasisError('教学接收方已变更。');
        // Check the original teaching grant separately from the learner's right to review.
        await verifyExternalSourceFact(tx, source, teachingPurpose, undefined, false, recipient);
        await verifyExternalSourceFact(tx, source, 'storage', check);
      }
      return source;
    },
  };
  try {
    const { target, data, previous } = await previewQuestionMeta({ learner: tx.learner, read }, proposal);
    const question = await checkSources(read, held, target, data);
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
      targetRef: { type: target.type, id: target.ref.id, rev: target.ref.rev },
      diff: { op: 'append_metadata', changes, basisCount: proposal.basis.length },
      title: safeSlice(stripMkxToFallback(questionPrompt(question)).trim() || question.title, 96),
      summary: `${changes.join(' · ')} · 来源：${source}`,
    };
  } catch (error) {
    if (error instanceof AssetBasisError || error instanceof QuestionMetaConflict || isFactUnavailable(error)) return;
    throw error;
  }
}

export async function canAcceptQuestionChange(
  tx: ReadTransaction, type: string, input: unknown, purpose: string, check?: ExternalSourceCheck,
) {
  const held = await listMemoryHolds(tx);
  const teaching = createExternalSourceReader(tx, { purpose: teachingPurpose });
  if (type === 'content.proposeQuestionMeta') {
    return Boolean(await reviewQuestionMeta(tx, input, held, purpose, check));
  }
  const change = trySync(() => {
    const { id, expectedRev, basis } = record(input);
    return { id: pageId(id), rev: revision(expectedRev), basis: parseTextbookBasis(basis ?? []) };
  });
  if (!change) return false;
  try {
    const read = createExternalSourceReader(tx, { purpose });
    const target = await read.fact(change.id, { mode: 'following' });
    if (target.ref.rev !== change.rev) return false;
    await checkQuestionRevisionSources(target, held, read, teaching, change.basis);
    return true;
  } catch (error) {
    if (error instanceof AssetBasisError || error instanceof QuestionMetaConflict || isFactUnavailable(error))
      return false;
    throw error;
  }
}
