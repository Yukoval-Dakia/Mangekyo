import { propose_revision } from '../core/propose-revision.ts';
import { learningToolError } from '@mangekyo/teaching/tool-error';
import { openLearningLimit, type WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import {
  readCommandProposals, readRecordedCommand, commandId, factId, FactReadDeniedError, isFactUnavailable, listFactsStatus,
  mapKernelError, readFactCommandBirth, stableId, type CommandHooks, type Db, type Json, type LoadedModule, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { isSourceFactId, parseLearningReference, type SourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import {
  createKnowledgeEdgeCommand, createVerifiedKnowledgeEdgeCommand, KnowledgeEdgeBasisError, knowledgeEdgeEvidenceType,
  KnowledgeEdgeEvidenceError, knowledgeEdgeType, knowledgeEndpointKind, knowledgeUseKey, parseEdgeClaim, parseEdgeWrite,
  withdrawKnowledgeEdgeCommand, type KnowledgeEdge,
} from '@mangekyo/module-content/views/knowledge-edge';
import {
  buildSavedEdgeRef, projectConfirmedRelationState, resolveOpenedRelationInputs,
} from '@mangekyo/module-content/views/workspace-slice';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { purpose, purposeReader, studioHost, studioModule } from '../core/identity.ts';
import { readKnowledgeSources, type SourceAccess, type WorkspaceSourceRecipient } from './source-read.ts';

export type OpenedRelationSource = { ref: SourceRefV1; witness: WorkspaceWitness };
const ownerAccess: SourceAccess = { recipient: 'learner' };
const reviewAccess: SourceAccess = { recipient: 'workspace', maySend: () => true };
const reopenRelationAction = (refs: string | string[]) => ({ tool: 'open_learning' as const, args: { refs }, why: '请先重新打开当前获准的来源与核验证明。' });
const retryRelationAction = { tool: 'save_relation' as const, args: {}, why: '按工具声明提供关系类型、起止节点引用和适用边界。' };
const searchRelationAction = { tool: 'search_workspace' as const, args: {}, why: '重新检索当前获准的学习记录。' };

export function openWorkspaceRelation(options: {
  db: Db; turn: string; opened: ReadonlyMap<string, OpenedRelationSource>; maySend: WorkspaceSourceRecipient;
  modelBasis?(): readonly WorkspaceWitness[]; authorize(tx: ReadTransaction): Promise<void>;
  saved(key: string, receipt: WorkspaceWriteReceipt): void; afterFactsChanged?: CommandHooks['onFactsChanged'];
}) {
  const host = studioHost(options.db, { actor: 'companion' });
  const access: SourceAccess = { recipient: 'workspace', maySend: options.maySend };
  const read = (tx: ReadTransaction) => purposeReader(tx, options.maySend);

  return async (args: Record<string, unknown>, step: number) => {
    const { kind, from, to, scope: relationScope, sources = [], verification, variant } = args;
    if (!Array.isArray(sources) || sources.length > openLearningLimit - 2)
      return learningToolError('invalid_args', 'sources', '请传至多 6 个补充来源引用。', retryRelationAction);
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
    if (!resolved.ok)
      return learningToolError(
        resolved.code, resolved.field, resolved.message,
        resolved.retryKind === 'reopen' ? reopenRelationAction(resolved.reopenRefs) : retryRelationAction,
      );
    const { picked, refs, uses, proof } = resolved;
    const id = factId(stableId('knowledge-edge', options.turn, String(step)));
    const key = commandId(stableId('save-relation-command', options.turn, String(step)));
    try {
      const endpoints = await host.snapshot(tx =>
        Promise.all([0, 1].map(async i => ({
          kind: knowledgeEndpointKind(await read(tx).reopen({ ...uses[i]!, mode: 'pinned', type: picked[i]!.witness.type })),
          sourceUse: uses[i]!,
        }))),
      );
      let edge: KnowledgeEdge;
      try {
        edge = parseEdgeClaim({
          kind, from: endpoints[0], to: endpoints[1], scope: relationScope,
          sourceUses: [...new Map(uses.map(use => [knowledgeUseKey(use), use])).values()],
          ...(variant === undefined ? {} : { variant }),
        });
      } catch (error) {
        return learningToolError('invalid_args', 'args', error instanceof Error ? error.message : '知识边参数无效。', retryRelationAction);
      }
      const authorize = async (tx: ReadTransaction) => {
        await readKnowledgeSources(tx, edge, access);
        await readKnowledgeSources(tx, edge, ownerAccess);
        if (proof) await read(tx).reopen({ ...proof, mode: 'pinned', type: knowledgeEdgeEvidenceType });
        await options.authorize(tx);
      };
      await host.snapshot(authorize);
      const handle = host.boundHandler([await studioModule('content')], {
        ...createStudioCommandHooks({
          async afterFactsChanged(tx, tick, changes) {
            await authorize(tx);
            await options.afterFactsChanged?.(tx, tick, changes);
          },
        }),
        beforeProposal: authorize,
      });
      const result = await propose_revision(handle, {
        actor: 'companion', purpose, id: key,
        type: proof ? createVerifiedKnowledgeEdgeCommand : createKnowledgeEdgeCommand,
        input: { id, purpose, edge, ...(proof ? { verification: proof } : {}) } as unknown as Json,
      }, { review: !proof });
      const { receipt } = result;
      if (result.autonomy !== 'green') {
        options.saved(key, { id, rev: 1, title: '知识关系提议', relation: { status: 'proposed', proposalId: key } });
        return { ok: true, status: 'proposed', proposalId: result.proposal_id };
      }
      const written = receipt.wrote[0]!;
      options.saved(key, { id: written.id, rev: written.rev, title: '已核验的知识关系', relation: { status: 'saved', undo_token: key } });
      return {
        ok: true, status: 'saved', ref: buildSavedEdgeRef(written.id, written.rev), rev: written.rev, undo_token: result.undo_token,
      };
    } catch (error) {
      if (error instanceof KnowledgeEdgeEvidenceError) {
        return learningToolError('invalid_args', 'verification', error.message, {
          tool: 'open_learning', args: { refs: proof!.id }, why: '核对证明对应的有向边及来源，再决定是否使用这份证明。',
        });
      }
      if (error instanceof KnowledgeEdgeBasisError || (error instanceof FactReadDeniedError && error.reason === 'changed'))
        return learningToolError('basis_stale', 'sources', '写入依据已变化，请重新打开。', reopenRelationAction(refs));
      if (isFactUnavailable(error))
        return learningToolError('access_revoked', 'sources', '本轮打开的依据当前不可用。', searchRelationAction);
      throw error;
    }
  };
}

export function openRelationReview(db: Db, contentModule: LoadedModule, afterFactsChanged?: CommandHooks['onFactsChanged']) {
  const host = studioHost(db);
  const handle = host.commandHandler([contentModule], createStudioCommandHooks(afterFactsChanged ? { afterFactsChanged } : {}));
  const unavailableBasis = (e: unknown) =>
    isFactUnavailable(e) || e instanceof KnowledgeEdgeBasisError || e instanceof KnowledgeEdgeEvidenceError;
  const acceptKey = (id: string) => commandId(stableId('accept-knowledge-edge', id));

  async function pendingDescription(tx: ReadTransaction, edge: KnowledgeEdge) {
    const current = await listFactsStatus(tx, edge.sourceUses.map(use => use.id));
    if (edge.sourceUses.some(
      u => !current.some(r => r.id === u.id && r.currentRev === u.rev && r.accessEpoch === u.accessEpoch && r.retractedRev === null),
    )) return undefined;
    try {
      await readKnowledgeSources(tx, edge, reviewAccess);
      return await readKnowledgeSources(tx, edge, ownerAccess);
    } catch (error) {
      if (unavailableBasis(error)) return undefined;
      throw error;
    }
  }
  const translate = (error: unknown): never => {
    if (unavailableBasis(error)) throw new RequestError(409, '知识边依据已变化或不可读。');
    throw mapKernelError(error, {
      proposal_not_found: () => new RequestError(404, '找不到知识边提议。'),
      proposal_decided: () => new RequestError(409, '知识边状态已变化。'),
      revision_conflict: () => new RequestError(409, '知识边状态已变化。'),
    });
  };
  return {
    proposal: (id: string) =>
      host.snapshot(async tx => {
        const [proposal] = await readCommandProposals(tx, createKnowledgeEdgeCommand, {}, commandId(id));
        if (!proposal) throw new RequestError(404, '找不到知识边提议。');
        if (proposal.state === 'rejected') {
          const expired = (await readRecordedCommand(tx, acceptKey(id)))?.state === 'rejected';
          return { proposalId: proposal.id, status: expired ? ('expired' as const) : ('rejected' as const) };
        }
        const { edge, id: edgeId } = parseEdgeWrite(proposal.input);
        const status = proposal.state === 'confirmed' ? (await listFactsStatus(tx, [edgeId], knowledgeEdgeType))[0] : undefined;
        const result = proposal.state === 'confirmed'
          ? projectConfirmedRelationState(
              status && { current_rev: status.currentRev, retracted_rev: status.retractedRev },
              edgeId, stableId('accept-knowledge-edge', id),
            )
          : undefined;
        const decision = { proposalId: proposal.id, status: proposal.state, ...(result ? { result } : {}) };
        const description = proposal.state === 'pending'
          ? await pendingDescription(tx, edge)
          : await readKnowledgeSources(tx, edge, ownerAccess).catch((e: unknown) =>
              proposal.state === 'confirmed' && unavailableBasis(e) ? undefined : Promise.reject(e),
            );
        if (!description) return proposal.state === 'pending' ? { proposalId: proposal.id, status: 'expired' as const } : decision;
        return {
          ...decision, kind: edge.kind, scope: edge.scope, from: description.from.sourceRef, to: description.to.sourceRef,
          fromTitle: description.from.title, toTitle: description.to.title, sources: description.sources,
          ...(edge.variant ? { variant: edge.variant } : {}),
        };
      }).catch(translate),
    async accept(id: string) {
      const [proposalId, key] = [commandId(id), acceptKey(id)];
      const receipt = await handle.decideProposal(
        { ...host.scope, id: key, type: createKnowledgeEdgeCommand, purpose, proposalId, selection: 'accept' },
        async (tx, input) => ((await pendingDescription(tx, parseEdgeWrite(input).edge)) ? (input as Json) : null),
      ).catch(translate);
      const written = receipt.wrote[0];
      return written
        ? {
            status: 'saved', proposalId, commandId: key, ref: buildSavedEdgeRef(written.id, written.rev),
            rev: written.rev, undo_token: key,
          }
        : { status: 'expired' as const, proposalId };
    },
    async reject(id: string) {
      const proposalId = commandId(id);
      await handle.decideProposal(
        {
          ...host.scope, id: commandId(stableId('reject-knowledge-edge', id)), type: createKnowledgeEdgeCommand,
          purpose, proposalId, selection: 'reject',
        },
        async () => null,
      ).catch(translate);
      return { status: 'rejected' as const, proposalId };
    },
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
      if (!born || !(born.commandType === createVerifiedKnowledgeEdgeCommand
        ? born.author === 'companion' : Boolean(cmdInput?.input && 'proposalId' in cmdInput.input))) {
        throw new RequestError(404, '找不到可撤回的知识边。');
      }
      const written = (await host.runCommand(handle, {
        id: commandId(stableId('withdraw-knowledge-edge', token)),
        type: withdrawKnowledgeEdgeCommand, purpose: 'storage', input: { id, expectedRev: born.rev },
      }).catch(translate)).wrote[0]!;
      return { status: 'withdrawn', ref: { id: written.id, rev: written.rev } };
    },
  };
}
