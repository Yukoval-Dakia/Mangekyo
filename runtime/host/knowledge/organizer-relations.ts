import {
  assertHostPrerequisiteDag, decideStoredProposal, isGraphTargetsRefused, proposalDecisionId,
  readReviewProposal, translateProposalError, verifyGraphProposalAdmission,
} from '../core/decisions.ts';
import { propose_revision } from '../core/propose-revision.ts';
import { learningToolError } from '@mangekyo/teaching/tool-error';
import { openLearningLimit, type WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import {
  commandId, factId, FactReadDeniedError, isFactUnavailable, isRecord, LifecycleError, listFactsStatus,
  readAvailable, readEdgeDirectory, readFactCommandBirth,
  readRecordedCommand, stableId, type CommandHooks, type Db, type FactId, type FactSnapshot, type Json,
  type LoadedModule, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { isSourceFactId, parseLearningReference, type SourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import {
  assertNoCanonicalSelfLoop, createKnowledgeEdgeCommand, createVerifiedKnowledgeEdgeCommand,
  isPrerequisiteDagEdgeKind, KnowledgeEdgeBasisError, KnowledgeEdgeCycleError, knowledgeEdgeEvidenceType,
  KnowledgeEdgeEvidenceError, knowledgeEdgeType, knowledgeEndpointKind, knowledgeUseKey, parseEdgeClaim,
  parseEdgeWrite, parseKnowledgeEdge, withdrawKnowledgeEdgeCommand, type KnowledgeEdge,
} from '@mangekyo/module-content/views/knowledge-edge';
import { key as parseBlockKey, opt, revision as parseRevision, text, tick } from '@mangekyo/module-content/views/parse';
import {
  buildSavedEdgeRef, projectConfirmedRelationState, resolveOpenedRelationInputs,
} from '@mangekyo/module-content/views/workspace-slice';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { purpose, purposeReader, storageRead, studioHost, studioLearner, studioModule } from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import { listMemoryHolds } from './memory-holds.ts';
import {
  readKnowledgeSources, readPendingKnowledgeSources, type SourceAccess, type WorkspaceSourceRecipient,
} from './source-read.ts';

export type OpenedRelationSource = { ref: SourceRefV1; witness: WorkspaceWitness };
export const L1_REVERSIBLE_EDGE_KINDS: ReadonlySet<string> = new Set([
  'explains', 'targets_concept', 'related_to', 'contrasts_with', 'maps_to_chapter', 'references',
]);
const ownerAccess: SourceAccess = { recipient: 'learner' };
const reopenRelationAction = (refs: string | string[]) => ({
  tool: 'open_learning' as const, args: { refs }, why: '请先重新打开当前获准的来源与核验证明。',
});
const retryRelationAction = {
  tool: 'save_relation' as const, args: {}, why: '按工具声明提供关系类型、起止节点引用和适用边界。',
};
const searchRelationAction = { tool: 'search_workspace' as const, args: {}, why: '重新检索当前获准的学习记录。' };

const isTurnOnlyFact = (fact: { readonly value: unknown; readonly purpose: readonly string[] }) =>
  (isRecord(fact.value) && fact.value.turnOnly === true) ||
  fact.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'));

async function assertRelationTurnWritable(tx: ReadTransaction, turn: string) {
  const carePauseId = factId(stableId('care-pause', studioLearner));
  if ((await readCarePause(storageRead(tx), carePauseId)).active) {
    throw new RequestError(403, '关怀暂停期间暂不写入或撤回知识边。', 'access_revoked');
  }
  if (isSourceFactId(turn)) {
    const turnFact = await readAvailable(() => readOwnStudyTurn(tx, turn));
    if (turnFact && isTurnOnlyFact(turnFact)) {
      throw new RequestError(403, '仅本轮对话不支持持久化知识边。', 'access_revoked');
    }
  }
}

const MATCHING_EDGE_SCAN_LIMIT = 65;

async function hasMatchingActiveEdge(tx: ReadTransaction, edge: KnowledgeEdge) {
  const rows = await readEdgeDirectory(tx, {
    anchors: [edge.from.sourceUse.id],
    direction: 'out',
    relations: [edge.kind],
    state: 'explicit',
    order: 'id',
    limit: MATCHING_EDGE_SCAN_LIMIT + 1,
  });
  for (const row of rows) {
    try {
      const existing = parseKnowledgeEdge(row.data);
      if (
        existing.kind === edge.kind &&
        existing.from.sourceUse.id === edge.from.sourceUse.id &&
        existing.to.sourceUse.id === edge.to.sourceUse.id &&
        existing.from.blockId === edge.from.blockId &&
        existing.to.blockId === edge.to.blockId
      ) {
        return true;
      }
    } catch {
      /* ignore malformed historical rows */
    }
  }
  return rows.length > MATCHING_EDGE_SCAN_LIMIT;
}

function mergeBlockId(
  resolved: string | undefined, explicit: unknown, field: 'fromBlockId' | 'toBlockId',
): { ok: true; value: string | undefined } | { ok: false; error: ReturnType<typeof learningToolError> } {
  if (explicit === undefined) return { ok: true, value: resolved };
  let parsed: string;
  try {
    parsed = parseBlockKey(explicit);
  } catch {
    return {
      ok: false,
      error: learningToolError('invalid_args', field, '块级锚点标识无效。', retryRelationAction),
    };
  }
  if (resolved !== undefined && resolved !== parsed) {
    return {
      ok: false,
      error: learningToolError('invalid_args', field, '块级锚点与引用中的块标识不一致。', retryRelationAction),
    };
  }
  return { ok: true, value: parsed };
}

export function openWorkspaceRelation(options: {
  db: Db; turn: string; opened: ReadonlyMap<string, OpenedRelationSource>; maySend: WorkspaceSourceRecipient;
  modelBasis?(): readonly WorkspaceWitness[]; authorize(tx: ReadTransaction): Promise<void>;
  saved(key: string, receipt: WorkspaceWriteReceipt): void; afterFactsChanged?: CommandHooks['onFactsChanged'];
  allowDirectReversibleCreate?: boolean;
}) {
  const host = studioHost(options.db, { actor: 'companion' });
  const access: SourceAccess = { recipient: 'workspace', maySend: options.maySend };
  const read = (tx: ReadTransaction) => purposeReader(tx, options.maySend);

  async function authorizeSources(tx: ReadTransaction, edge: KnowledgeEdge, held: ReadonlySet<string>, edgeId?: FactId) {
    const uses = edge.verification ? [...edge.sourceUses, edge.verification] : edge.sourceUses;
    const ids = uses.map(use => use.id);
    if (edgeId) ids.push(edgeId);
    if (ids.some(id => held.has(id))) throw new KnowledgeEdgeBasisError('关系端点或来源已暂缓。');
    if (await isGraphTargetsRefused(tx, ids)) {
      throw new RequestError(403, '学习者已拒绝该图谱范围的变更。', 'access_revoked');
    }
    for (const use of uses) {
      const live = await read(tx).fact(use.id, { mode: 'following' });
      if (live.ref.rev !== use.rev || live.accessEpoch !== use.accessEpoch || isTurnOnlyFact(live) || isCuriosityIsolated(live)) {
        throw new KnowledgeEdgeBasisError('关系依据已变化或受隔离。');
      }
    }
    await readKnowledgeSources(tx, edge, access);
    await readKnowledgeSources(tx, edge, ownerAccess);
  }

  async function executeWithdraw(args: Record<string, unknown>, step: number) {
    const rawId = args.edgeId ?? args.id;
    if (!isSourceFactId(rawId)) {
      return learningToolError('invalid_args', 'edgeId', '撤回知识边需要有效的 edgeId。', retryRelationAction);
    }
    let expectedRev: Revision;
    let expectedAccessEpoch: ReturnType<typeof tick> | undefined;
    let reason: string | undefined;
    try {
      expectedRev = parseRevision(args.expectedRev);
      expectedAccessEpoch = opt(args.expectedAccessEpoch, tick);
      reason = opt(args.reason, raw => {
        const cleaned = text(raw, '撤回理由').trim();
        if (cleaned.length > 500) throw new Error('撤回理由过长。');
        return cleaned;
      });
    } catch (error) {
      return learningToolError(
        'invalid_args', 'expectedRev', error instanceof Error ? error.message : '撤回参数无效。', retryRelationAction,
      );
    }
    const edgeId = factId(rawId);
    const key = commandId(stableId('withdraw-relation-command', options.turn, String(step), edgeId));
    try {
      const authorizeWithdraw = async (tx: ReadTransaction) => {
        await options.authorize(tx);
        await assertRelationTurnWritable(tx, options.turn);
        const held = await listMemoryHolds(tx);
        if (held.has(edgeId)) throw new KnowledgeEdgeBasisError('待撤回的知识边已暂缓。');
        const current = await read(tx).fact(edgeId, { mode: 'following' });
        if (
          current.type !== knowledgeEdgeType ||
          current.ref.rev !== expectedRev ||
          (expectedAccessEpoch !== undefined && current.accessEpoch !== expectedAccessEpoch)
        ) {
          throw new RequestError(409, '知识边版本或授权代次已变化，请重新打开。', 'version_conflict');
        }
        if (isTurnOnlyFact(current) || isCuriosityIsolated(current)) {
          throw new KnowledgeEdgeBasisError('隔离内容不可通过图谱工具撤回。');
        }
        expectedAccessEpoch ??= current.accessEpoch;
        await authorizeSources(tx, parseKnowledgeEdge(current.value), held, edgeId);
      };
      await host.snapshot(authorizeWithdraw);
      const handle = host.boundHandler([await studioModule('content')], {
        ...createStudioCommandHooks({
          async afterFactsChanged(tx, writeTick, changes) {
            await options.authorize(tx);
            await options.afterFactsChanged?.(tx, writeTick, changes);
          },
        }),
        beforeProposal: authorizeWithdraw,
      });
      const result = await propose_revision(handle, {
        actor: 'companion',
        purpose,
        id: key,
        type: withdrawKnowledgeEdgeCommand,
        input: {
          id: edgeId,
          expectedRev,
          expectedAccessEpoch,
          ...(reason !== undefined ? { reason } : {}),
        } as unknown as Json,
      }, { review: true });
      if (result.autonomy === 'green') {
        throw new RequestError(409, '撤边必须经黄灯待审确认。', 'proposal_required');
      }
      options.saved(key, {
        id: edgeId, rev: expectedRev, title: '撤回知识关系提议',
        relation: { status: 'proposed', proposalId: result.proposal_id },
      });
      return {
        ok: true,
        status: 'proposed',
        autonomy: 'yellow' as const,
        action: 'withdraw' as const,
        edgeId,
        expectedRev,
        proposalId: result.proposal_id,
      };
    } catch (error) {
      if (error instanceof RequestError && error.responseCode === 'version_conflict') {
        return learningToolError('version_conflict', 'expectedRev', error.message, reopenRelationAction(edgeId));
      }
      if (error instanceof RequestError && error.responseCode === 'access_revoked') {
        return learningToolError('access_revoked', 'edgeId', error.message, searchRelationAction);
      }
      if (error instanceof KnowledgeEdgeBasisError ||
          (error instanceof FactReadDeniedError && error.reason === 'changed')) {
        return learningToolError('basis_stale', 'edgeId', error.message, reopenRelationAction(edgeId));
      }
      if (isFactUnavailable(error)) {
        return learningToolError('access_revoked', 'edgeId', '待撤回的知识边或其依据当前不可用。', searchRelationAction);
      }
      throw error;
    }
  }

  return async (args: Record<string, unknown>, step: number) => {
    const action = args.action === undefined ? 'create' : args.action;
    if (action === 'withdraw') return executeWithdraw(args, step);
    if (action !== 'create') {
      return learningToolError('invalid_args', 'action', 'action 仅支持 create 或 withdraw。', retryRelationAction);
    }
    const {
      kind, from, to, fromBlockId, toBlockId, scope: relationScope, sources = [], verification, variant, motifBridge,
    } = args;
    if (!Array.isArray(sources) || sources.length > openLearningLimit - 2) {
      return learningToolError('invalid_args', 'sources', '请传至多 6 个补充来源引用。', retryRelationAction);
    }
    const rawInputs: [string, unknown][] = [
      ['from', from], ['to', to], ...sources.map((ref): [string, unknown] => ['sources', ref]),
      ...(verification === undefined ? [] : [['verification', verification] as [string, unknown]]),
    ];
    const resolved = resolveOpenedRelationInputs(
      rawInputs.map(([field, raw]) => ({
        field, ref: typeof raw === 'string' && raw.length <= 4096 ? parseLearningReference(raw) : undefined,
      })),
      options.opened, openLearningLimit, options.modelBasis?.() ?? [], verification !== undefined,
    );
    if (!resolved.ok) {
      return learningToolError(
        resolved.code, resolved.field, resolved.message,
        resolved.retryKind === 'reopen' ? reopenRelationAction(resolved.reopenRefs) : retryRelationAction,
      );
    }
    const fromBlock = mergeBlockId(resolved.blockIds[0], fromBlockId, 'fromBlockId');
    if (!fromBlock.ok) return fromBlock.error;
    const toBlock = mergeBlockId(resolved.blockIds[1], toBlockId, 'toBlockId');
    if (!toBlock.ok) return toBlock.error;

    const { picked, refs, uses, proof } = resolved;
    const id = factId(stableId('knowledge-edge', options.turn, String(step)));
    const key = commandId(stableId('save-relation-command', options.turn, String(step)));
    try {
      const endpoints = await host.snapshot(tx =>
        Promise.all([0, 1].map(async i => {
          const snap = await read(tx).reopen({ ...uses[i]!, mode: 'pinned', type: picked[i]!.witness.type });
          const block = i === 0 ? fromBlock.value : toBlock.value;
          return {
            kind: knowledgeEndpointKind(snap),
            sourceUse: uses[i]!,
            ...(block !== undefined ? { blockId: block } : {}),
          };
        })),
      );
      let edge: KnowledgeEdge;
      try {
        edge = parseEdgeClaim({
          kind, from: endpoints[0], to: endpoints[1], scope: relationScope,
          sourceUses: [...new Map(uses.map(use => [knowledgeUseKey(use), use])).values()],
          ...(variant === undefined ? {} : { variant }),
          ...(motifBridge === undefined ? {} : { motifBridge }),
        });
      } catch (error) {
        return learningToolError(
          'invalid_args', error instanceof KnowledgeEdgeCycleError ? 'to' : 'args',
          error instanceof Error ? error.message : '知识边参数无效。', retryRelationAction,
        );
      }
      const authorize = async (tx: ReadTransaction) => {
        await assertRelationTurnWritable(tx, options.turn);
        const held = await listMemoryHolds(tx);
        if (proof && held.has(proof.id)) throw new KnowledgeEdgeBasisError('核验证明已暂缓。');
        await authorizeSources(tx, edge, held);
        await assertNoCanonicalSelfLoop({ learner: tx.learner, read: read(tx) }, edge);
        const prereqIds = isPrerequisiteDagEdgeKind(edge.kind)
          ? await assertHostPrerequisiteDag(tx, {
              kind: edge.kind, fromId: edge.from.sourceUse.id, toId: edge.to.sourceUse.id, excludeEdgeId: id,
            })
          : [];
        if (proof) await read(tx).reopen({ ...proof, mode: 'pinned', type: knowledgeEdgeEvidenceType });
        await options.authorize(tx);
        return prereqIds;
      };
      const { overwrite, existingPrereqs } = await host.snapshot(async tx => {
        const prereqIds = await authorize(tx);
        return { overwrite: await hasMatchingActiveEdge(tx, edge), existingPrereqs: prereqIds };
      });
      const canDirectGreen =
        !overwrite &&
        edge.kind !== 'shares_motif' &&
        (Boolean(proof) || (options.allowDirectReversibleCreate === true && L1_REVERSIBLE_EDGE_KINDS.has(edge.kind)));
      const useDirectCommand = canDirectGreen && Boolean(proof);
      const handle = host.boundHandler([await studioModule('content')], {
        ...createStudioCommandHooks({
          async afterFactsChanged(tx, writeTick, changes) {
            await authorize(tx);
            await options.afterFactsChanged?.(tx, writeTick, changes);
          },
        }),
        beforeProposal: async tx => { await authorize(tx); },
      });
      const directL1 = canDirectGreen && !proof;
      const result = await propose_revision(handle, {
        actor: directL1 ? 'learner' : 'companion',
        purpose,
        id: key,
        type: useDirectCommand ? createVerifiedKnowledgeEdgeCommand : createKnowledgeEdgeCommand,
        input: {
          id,
          purpose,
          edge,
          ...(useDirectCommand && proof ? { verification: proof } : {}),
          ...(existingPrereqs.length ? { existingPrerequisiteEdgeIds: existingPrereqs } : {}),
        } as unknown as Json,
      }, { review: !canDirectGreen });
      const { receipt } = result;
      if (result.autonomy !== 'green') {
        options.saved(key, {
          id, rev: 1, title: '知识关系提议', relation: { status: 'proposed', proposalId: result.proposal_id },
        });
        return {
          ok: true,
          status: 'proposed',
          autonomy: 'yellow' as const,
          proposalId: result.proposal_id,
        };
      }
      const written = receipt.wrote[0]!;
      options.saved(key, {
        id: written.id, rev: written.rev, title: '已核验的知识关系',
        relation: { status: 'saved', undo_token: result.undo_token },
      });
      return {
        ok: true,
        status: 'saved',
        autonomy: 'green' as const,
        ref: buildSavedEdgeRef(written.id, written.rev),
        rev: written.rev,
        undo_token: result.undo_token,
      };
    } catch (error) {
      if (error instanceof RequestError && error.responseCode === 'access_revoked') {
        return learningToolError('access_revoked', 'sources', error.message, searchRelationAction);
      }
      if (error instanceof KnowledgeEdgeCycleError) {
        return learningToolError('invalid_args', 'to', error.message, retryRelationAction);
      }
      if (error instanceof KnowledgeEdgeEvidenceError) {
        return learningToolError('invalid_args', 'verification', error.message, {
          tool: 'open_learning', args: { refs: proof!.id }, why: '核对证明对应的有向边及来源，再决定是否使用这份证明。',
        });
      }
      if (error instanceof KnowledgeEdgeBasisError ||
          (error instanceof FactReadDeniedError && error.reason === 'changed')) {
        return learningToolError('basis_stale', 'sources', '写入依据已变化，请重新打开。', reopenRelationAction(refs));
      }
      if (isFactUnavailable(error)) {
        return learningToolError('access_revoked', 'sources', '本轮打开的依据当前不可用。', searchRelationAction);
      }
      throw error;
    }
  };
}

export async function pendingDescription(tx: ReadTransaction, input: unknown, accepting = false) {
  if (!isRecord(input)) return;
  try {
    const edge = await verifyGraphProposalAdmission(tx, createKnowledgeEdgeCommand, input, purpose);
    return edge && await readPendingKnowledgeSources(tx, edge);
  } catch (error) {
    if (error instanceof RequestError && error.status === 409 && (!accepting || error.responseCode !== 'care_paused')) return;
    if (isFactUnavailable(error) || error instanceof KnowledgeEdgeBasisError || error instanceof KnowledgeEdgeEvidenceError ||
        error instanceof KnowledgeEdgeCycleError || (error instanceof LifecycleError && error.status === 410)) return;
    throw error;
  }
}

export function openRelationReview(
  db: Db, contentModule: LoadedModule, afterFactsChanged?: CommandHooks['onFactsChanged'],
) {
  const host = studioHost(db);
  const hooks = createStudioCommandHooks(afterFactsChanged ? { afterFactsChanged } : {});
  const type = createKnowledgeEdgeCommand;
  const review = async (tx: ReadTransaction, id: string) => {
    const proposal = await readReviewProposal(tx, id, { type });
    const proposalId = proposal.id;
    const key = proposalDecisionId(type, id);
    if (proposal.state === 'rejected') {
      const expired = (await readRecordedCommand(tx, key))?.state === 'rejected';
      return { proposalId, status: expired ? 'expired' as const : 'rejected' as const };
    }
    const description = await pendingDescription(tx, proposal.input);
    if (!description) return { proposalId, status: proposal.state === 'pending' ? 'expired' as const : proposal.state };
    const { edge, id: edgeId, purpose: use } = parseEdgeWrite(proposal.input);
    const status = proposal.state === 'confirmed' ? (await listFactsStatus(tx, [edgeId], knowledgeEdgeType))[0] : undefined;
    if (proposal.state === 'confirmed' && (!status || (!status.retractedRev &&
        !await readAvailable(() => host.read(tx, use).fact(edgeId, { mode: 'following' }))))) {
      return { proposalId, status: proposal.state };
    }
    const result = status && projectConfirmedRelationState(
      { current_rev: status.currentRev, retracted_rev: status.retractedRev }, edgeId, key,
    );
    const decision = { proposalId, status: proposal.state, ...(result && { result }) };
    return {
      ...decision, kind: edge.kind, scope: edge.scope, from: description.from.sourceRef, to: description.to.sourceRef,
      fromTitle: description.from.title, toTitle: description.to.title, sources: description.sources,
      ...(edge.from.blockId !== undefined ? { fromBlockId: edge.from.blockId } : {}),
      ...(edge.to.blockId !== undefined ? { toBlockId: edge.to.blockId } : {}),
      ...(edge.variant ? { variant: edge.variant } : {}),
      ...(edge.motifBridge ? { motifBridge: edge.motifBridge } : {}),
    };
  };
  const decide = (id: string, action: 'accept' | 'reject') =>
    host.lockedTx(async tx => {
      const handle = host.commandHandler([contentModule], hooks, tx);
      const proposalId = commandId(id);
      const receipt = await decideStoredProposal(handle, tx.learner, { type, id: proposalId, purpose }, action,
        async (inner, input) => await pendingDescription(inner, input, true) ? input : null);
      if (action === 'reject') return { status: 'rejected' as const, proposalId };
      // 内核幂等命中时不再执行选择回调。重读当前权限和边版本，不能重放已失效的引用或令牌。
      const current = receipt.wrote.length ? await review(tx, id) : undefined;
      return current && 'result' in current && current.result?.status === 'saved'
        ? { ...current.result, proposalId, commandId: receipt.commandId }
        : { status: 'expired' as const, proposalId };
    }).catch(translateProposalError);
  return {
    proposal: (id: string) => host.snapshot(tx => review(tx, id)).catch(translateProposalError),
    accept: (id: string) => decide(id, 'accept'),
    reject: (id: string) => decide(id, 'reject'),
    async undo(id: string, input: Record<string, unknown>) {
      const token = input.undo_token;
      if (!isSourceFactId(token)) throw new RequestError(400, '没能确认要撤回的改动，请刷新后重试。');
      const born = isSourceFactId(id)
        ? await host.snapshot(tx => readFactCommandBirth(tx, factId(id), {
            rev: 1, commandId: commandId(token), factType: knowledgeEdgeType,
            commandTypes: [createVerifiedKnowledgeEdgeCommand, createKnowledgeEdgeCommand],
          }))
        : undefined;
      const cmdInput = born?.commandInput as { input?: Record<string, unknown> } | undefined;
      const allowDirect = born?.commandType === createKnowledgeEdgeCommand &&
        (Boolean(cmdInput?.input && 'proposalId' in cmdInput.input) || born.author === 'learner');
      if (!born || !(born.commandType === createVerifiedKnowledgeEdgeCommand
        ? born.author === 'companion' : allowDirect)) {
        throw new RequestError(404, '找不到可撤回的知识边。');
      }
      const written = (await host.runCommand(host.commandHandler([contentModule], hooks), {
        id: commandId(stableId('withdraw-knowledge-edge', token)),
        type: withdrawKnowledgeEdgeCommand, purpose: 'storage', input: { id, expectedRev: born.rev },
      }).catch(translateProposalError)).wrote[0]!;
      return { status: 'withdrawn', ref: { id: written.id, rev: written.rev } };
    },
  };
}
