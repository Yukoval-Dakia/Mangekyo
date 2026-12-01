import { learningToolError } from '../../executors/teaching/tool-error.ts';
import { openLearningLimit, type WorkspaceWriteReceipt } from '../../executors/teaching/workspace-tools.ts';
import { readCommandProposals, readRecordedCommand } from '../../kernel/src/commands/handle.ts';
import type { CommandHooks, Db, ReadTransaction } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { isSourceFactId, parseLearningReference, type SourceRefV1 } from '../../modules/activity/source-values.ts';
import {
  createKnowledgeEdgeCommand, createVerifiedKnowledgeEdgeCommand, KnowledgeEdgeBasisError,
  knowledgeEdgeEvidenceType, KnowledgeEdgeEvidenceError, knowledgeEdgeType, knowledgeEndpointKind,
  knowledgeUseKey, parseEdgeClaim, parseEdgeWrite, withdrawKnowledgeEdgeCommand, type KnowledgeEdge,
} from '../../modules/content/knowledge-edge.ts';
import { buildSavedEdgeRef, projectConfirmedRelationState, resolveOpenedRelationInputs } from '../../modules/content/workspace-slice.ts';
import { createWorkspaceRelationHost } from '../../modules/plan/knowledge-graph-studio-host.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { purpose, purposeReader, studioHost, studioLearner, studioModule } from './identity.ts';
import { readKnowledgeSources } from './knowledge-graph.ts';
import { RequestError } from './sessions.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';
import type { WorkspaceWitness } from './workspace-agent.ts';

export type OpenedRelationSource = { ref: SourceRefV1; witness: WorkspaceWitness };

const relationHost = createWorkspaceRelationHost<SourceRefV1, WorkspaceWitness, KnowledgeEdge, WorkspaceWriteReceipt>({
  purpose, openLearningLimit, createKnowledgeEdgeCommand, createVerifiedKnowledgeEdgeCommand, withdrawKnowledgeEdgeCommand,
  knowledgeEdgeType, knowledgeEdgeEvidenceType, isSourceFactId, parseLearningReference,
  resolveOpenedRelationInputs: (rawInputs, opened, limit, modelBasis, hasVerification) =>
    resolveOpenedRelationInputs(rawInputs as never, opened, limit, modelBasis, hasVerification) as never,
  knowledgeEndpointKind, knowledgeUseKey, parseEdgeClaim: i => parseEdgeClaim(i), parseEdgeWrite,
  buildSavedEdgeRef, projectConfirmedRelationState,
  readKnowledgeSources: (tx, edge, access) => readKnowledgeSources(tx, edge, access),
  purposeReader,
  learningToolError: (code, field, message, next) => learningToolError(code as never, field, message, next as never),
  isEdgeEvidenceError: (e): e is Error => e instanceof KnowledgeEdgeEvidenceError,
  isEdgeBasisError: e => e instanceof KnowledgeEdgeBasisError,
  makeRequestError: (s, m) => new RequestError(s, m),
  readCommandProposals,
});

export function openWorkspaceRelation(options: {
  db: Db; turn: string; opened: ReadonlyMap<string, OpenedRelationSource>; maySend: WorkspaceSourceRecipient;
  modelBasis?(): readonly WorkspaceWitness[]; authorize(tx: ReadTransaction): Promise<void>;
  saved(key: string, receipt: WorkspaceWriteReceipt): void; afterFactsChanged?: CommandHooks['onFactsChanged'];
}) {
  const host = studioHost(options.db, { actor: 'companion' });
  return relationHost.openRelationTool({
    ...options,
    snapshot: run => host.snapshot(run),
    boundHandler: async ({ afterFactsChanged, beforeProposal }) =>
      host.boundHandler([await studioModule('content')], { ...createStudioCommandHooks({ afterFactsChanged }), beforeProposal }),
  });
}

export function openRelationReview(db: Db, contentModule: LoadedModule, afterFactsChanged?: CommandHooks['onFactsChanged']) {
  const host = studioHost(db);
  const handle = host.commandHandler([contentModule], createStudioCommandHooks(afterFactsChanged ? { afterFactsChanged } : {}));
  return relationHost.openRelationReviewHost({
    snapshot: run => host.snapshot(run),
    decideProposal: (req, validate) => handle.decideProposal({ ...host.scope, ...req }, validate as never),
    expiredAcceptance: async (tx, id) => (await readRecordedCommand(tx, id))?.state === 'rejected',
    runCommand: req => host.runCommand(handle, req as never),
  });
}
