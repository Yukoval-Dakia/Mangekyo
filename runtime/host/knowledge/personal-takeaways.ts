import {
  factId, isFactUnavailable, readLearnerClock, type FactId, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  catchUnavailable, isInt32Revision, memoAsync, openFactOrNull, optionalRecord, tryFactId, tryOr,
} from '@mangekyo/module-activity/views/validation';
import { readItemDimensions } from '@mangekyo/module-activity/views/workbook-evidence-reader';
import { questionOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { workbookAttempt, workbookAttemptType, type WorkbookSourceQuestionRef } from '@mangekyo/module-activity/views/workbook-values';
import { AssetBasisError } from '@mangekyo/module-content/views/asset-contract';
import { openKnowledgeEntity } from '@mangekyo/module-content/views/knowledge-entity';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { allowsPersonalTakeaway } from '@mangekyo/module-content/views/textbook-elastic';
import { storageRead } from '../core/identity.ts';
import type { FactReader } from '../core/read-support.ts';
import { openKnowledgeEdge } from './source-read.ts';

export type ClaimAnchor = {
  paperId: string; itemId: string; attemptId: FactId; attemptRev: Revision;
  text?: string; conceptId?: string; savedAt?: string;
};

export function claimAnchorOf(value: unknown): ClaimAnchor | undefined {
  const row = optionalRecord(value);
  const scope = optionalRecord(row?.scope);
  const { paperId, itemId } = optionalRecord(scope?.anchor) ?? {};
  // ownWordsClaim 将作答见证固定放在最后，概念见证可选。
  const basis = Array.isArray(scope?.basis) ? optionalRecord(scope.basis.at(-1)) : undefined;
  const attemptId = tryFactId(basis?.id);
  if (typeof paperId !== 'string' || !paperId || typeof itemId !== 'string' || !itemId ||
      !attemptId || !isInt32Revision(basis?.rev)) return;
  return {
    paperId, itemId, attemptId, attemptRev: basis.rev,
    ...(typeof row?.text === 'string' ? { text: row.text } : {}),
    ...(typeof scope?.object === 'string' && scope.object !== attemptId ? { conceptId: scope.object } : {}),
    ...(typeof row?.savedAt === 'string' ? { savedAt: row.savedAt } : {}),
  };
}

export function takeawayAttemptReader(read: FactReader, current?: { fact: FactSnapshot; attempt: ReturnType<typeof workbookAttempt> }) {
  return memoAsync(async (id: FactId, rev: Revision) => {
    if (current?.fact.ref.id === id && current.fact.ref.rev === rev) return current;
    const fact = await openFactOrNull(read, id, { mode: 'pinned', rev });
    if (fact?.type !== workbookAttemptType) return;
    return tryOr(() => ({ fact, attempt: workbookAttempt(fact.value) }));
  });
}

export function takeawayConceptReader(tx: ReadTransaction, matches?: (id: FactId) => boolean) {
  const read = storageRead(tx);
  const openAttempt = takeawayAttemptReader(read);
  const openConcept = memoAsync((id: FactId) => catchUnavailable(
    () => openKnowledgeEntity(read, id), error => isFactUnavailable(error) || error instanceof AssetBasisError,
  ));
  const firstConcept = async (ids: readonly string[]) => {
    for (const id of ids) {
      const opened = await openConcept(factId(id));
      if (opened?.entity.kind !== 'concept') continue;
      const { ref, accessEpoch } = opened.snapshot;
      if (!matches || matches(ref.id)) return { id: ref.id, rev: ref.rev, accessEpoch };
    }
    return undefined;
  };
  const linked = memoAsync(async (source: WorkbookSourceQuestionRef) =>
    readItemDimensions(tx, read, source, await readLearnerClock(tx), id => openKnowledgeEdge(tx, id, {
      recipient: 'workspace', purpose: 'storage', ownerExternalRead: true, maySend: fact => fact.ref.learner === tx.learner,
    })));
  return async ({ paperId, attemptId, attemptRev, itemId }: ClaimAnchor) => {
    const opened = await openAttempt(attemptId, attemptRev);
    if (opened?.attempt.paperId !== paperId) return;
    const question = questionOf(opened.attempt.paper, itemId);
    if (!question) return;
    // 优先按题面顺序选择；readItemDimensions 对已授权的目标概念去重并按 ID 排序。
    const direct = await firstConcept(question.conceptIds ?? []);
    if (direct || !question.sourceQuestionRef) return direct;
    return firstConcept(await linked(question.sourceQuestionRef));
  };
}

type RankedTakeaway = {
  text: string; savedAt?: string; savedMs: number; createdTick: bigint;
  purposes: readonly string[]; anchor: { id: string; rev: number };
};

function isNewerTakeaway(cand: RankedTakeaway, prev: RankedTakeaway): boolean {
  if (Number.isFinite(cand.savedMs) && Number.isFinite(prev.savedMs) && cand.savedMs !== prev.savedMs) {
    return cand.savedMs > prev.savedMs;
  }
  return cand.createdTick > prev.createdTick;
}

/** 仅供本人只读展示。currentTakeaways 已剔除撤回、失效及被替代项；按保存时间/创建顺序择新，避免授权变更倒退到旧口诀。 */
export async function personalTakeaways(
  tx: ReadTransaction, allowed: ReadonlySet<string>, held: ReadonlySet<string>,
) {
  const latest = new Map<string, RankedTakeaway>();
  if (!allowed.size) return latest;
  // 离线入口已从 allowed 删除暂缓概念；仍应先选中它再过滤，避免口诀转挂到次要概念。
  const resolve = takeawayConceptReader(tx, id => allowed.has(id) || held.has(id));
  for (const row of await currentTakeaways(tx, 'storage')) {
    if (!allowsPersonalTakeaway(row.purpose) || held.has(row.id)) continue;
    const meta = claimAnchorOf(row.data);
    if (!meta?.text || held.has(meta.attemptId)) continue;
    const { savedAt } = meta;
    // 只为未绑定概念的旧口诀回溯，显式绑定到其他概念的口诀不能改挂。
    const conceptId = meta.conceptId ?? (await resolve(meta))?.id;
    if (!conceptId || !allowed.has(conceptId) || held.has(conceptId)) continue;
    const candidate: RankedTakeaway = {
      text: meta.text, savedMs: savedAt ? Date.parse(savedAt) : Number.NaN, createdTick: BigInt(row.createdTick),
      purposes: row.purpose, anchor: { id: row.id, rev: row.currentRev },
      ...(savedAt && { savedAt }),
    };
    const prev = latest.get(conceptId);
    if (!prev || isNewerTakeaway(candidate, prev)) latest.set(conceptId, candidate);
  }
  return latest;
}
