import { AsyncLocalStorage } from 'node:async_hooks';
import { createAuthorizedFactReader, type FactSnapshot, type ReadTransaction } from '../../kernel/src/index.ts';
import { materialType, storagePurpose } from '../../modules/activity/library-values.ts';
import { isSourceFactId, sourceReference, sourceRefV1, type SourceAnchorV1, type SourceRefV1 } from '../../modules/activity/source-values.ts';
import { memoWorkbookRead } from '../../modules/activity/workbook-context-read.ts';
import { readFrozenWorkbookRecord } from '../../modules/activity/workbook-bank.ts';
import { workbookAttemptType, WorkbookSourceMismatch } from '../../modules/activity/workbook-values.ts';
import { projectSource as project } from '../../modules/activity/workspace-source-projection.ts';
import { verifyWorkspaceEntryBasis, workspaceEntry, workspaceEntryType, WorkspaceInputError, workspaceShareableTypes } from '../../modules/activity/workspace-values.ts';
import { intakeFactType } from '../../modules/capture/intake-values.ts';
import { captureSourceType, sourceEnvelope } from '../../modules/capture/source.ts';
import { openArithmeticPractice } from '../../modules/content/arithmetic-practice.ts';
import { assetBodyReference, assetType, parseAsset, questionPrompt } from '../../modules/content/asset.ts';
import { KnowledgeEdgeBasisError, knowledgeEdgeEvidenceType, knowledgeEdgeType, knowledgeUseKey, matchingKnowledgeEdgeEvidence, parseEdgeEvidence, parseKnowledgeEdge, type KnowledgeEdge } from '../../modules/content/knowledge-edge.ts';
import { traverseKnowledgeGraph } from '../../modules/plan/knowledge-traversal.ts';
import { openTextbookReference, textbookPageFrom, textbookPageType } from '../../modules/content/textbook-page.ts';
import { applyWidenedBasisEpochs, resolveWithWidenedBasis } from '../../modules/content/textbook-view.ts';
import { createKnowledgeGraphStudioEngine, type SourceAccess, type SourceReadMode, type SourceTrack } from '../../modules/plan/knowledge-graph-studio-host.ts';
import { purpose, purposeReader, syntheticStudyRecords } from './identity.ts';
import { checkStudioNotionFact, verifyNotionFact, type NotionRecipient } from './notion.ts';
import { intakeTextOf, isMaterialIntakePair, materialIntakeReference, readOwnStudyTurn, relatedIntakeId, relatedMaterialId, textSlice } from './reading.ts';
import { openWorkbookQuestionSources } from './workbook-diagnosis.ts';

export { sourceQuestions, sourceSearchExcerpt, textbookText } from '../../modules/activity/workspace-source-projection.ts';
export type { SourceAccess, SourceReadMode, SourceTrack };
export type WorkspaceSourceRecipient = NotionRecipient;
const widenedBasis = new AsyncLocalStorage<ReadonlyMap<string, string>>();

export const graphStudioEngine = createKnowledgeGraphStudioEngine<SourceRefV1, KnowledgeEdge>({
  storagePurpose, teachingPurpose: purpose, materialType, intakeFactType, assetType, textbookPageType,
  workspaceEntryType, workbookAttemptType, captureSourceType, knowledgeEdgeType, knowledgeEdgeEvidenceType,
  workspaceShareableTypes, syntheticStudyRecords, purposeReader, isSourceFactId,
  parseSourceRef: sourceRefV1,
  sourceReference: (fact, anchor) => sourceReference(fact, anchor as SourceAnchorV1),
  materialIntakeReference: (m, d, anchor) => materialIntakeReference(m, d, anchor as SourceAnchorV1),
  relatedIntakeId: id => relatedIntakeId(id),
  relatedMaterialId: fact => relatedMaterialId(fact),
  isMaterialIntakePair: (id, fact) => isMaterialIntakePair(id, fact), intakeTextOf, textSlice,
  readOwnStudyTurn: (tx, id, options) => readOwnStudyTurn(tx, id, options),
  checkStudioNotionFact: async (tx, fact, use, recipient, readWitness) => { await checkStudioNotionFact(tx, fact, use, recipient, readWitness); },
  readFrozenWorkbookRecord, workspaceEntry: v => workspaceEntry(v),
  openWorkbookQuestionSources: (tx, source, access) => openWorkbookQuestionSources(tx, source, access as never),
  parsePageOrAsset: (fact: FactSnapshot) => applyWidenedBasisEpochs(fact.type === textbookPageType ? textbookPageFrom(fact) : parseAsset(fact.value), widenedBasis.getStore() ?? new Map()) as never,
  assetBodyReference: body => assetBodyReference(body as never),
  openTextbookReference: (reader, ref) => openTextbookReference(reader, ref as never),
  openArithmeticPractice, questionPrompt: asset => questionPrompt(asset as never),
  projectSource: (fact, anchor, recipient) => project(fact, anchor as SourceAnchorV1, recipient) as Record<string, unknown> | undefined,
  isSwallowedSourceError: e => e instanceof WorkspaceInputError || e instanceof WorkbookSourceMismatch,
  isNotionEnvelope: value => sourceEnvelope(value).kind === 'notion',
  makeEdgeBasisError: message => new KnowledgeEdgeBasisError(message),
  isEdgeBasisError: e => e instanceof KnowledgeEdgeBasisError,
  knowledgeUseKey, parseKnowledgeEdge, parseEdgeEvidence,
  matchingKnowledgeEdgeEvidence: (proof, claim) => matchingKnowledgeEdgeEvidence(proof, claim as never),
  memoRead: memoWorkbookRead,
  traverseKnowledgeGraph: (q, c, r, d) => traverseKnowledgeGraph(q as never, c, r, d as never),
  verifyWorkspaceEntryBasis: (read, id, basis) => verifyWorkspaceEntryBasis(read, id, basis as never),
  verifyNotionFact: (tx, fact, use, check, remoteOnly) => verifyNotionFact(tx, fact, use, check as never, remoteOnly),
});

export const { sourcePurpose, sourceMaySend, createKnowledgeGraphAccess, scopedKnowledgeEdges, readKnowledgeSources, openKnowledgeEdgeEvidence, openKnowledgeEdge } = graphStudioEngine;

export function resolveSource(
  tx: ReadTransaction, input: unknown, access: SourceAccess, mode: SourceReadMode = 'pinned',
  bound?: ReturnType<typeof createAuthorizedFactReader>,
) {
  const pinned = access.track
    ? { ...access, track: (fact: FactSnapshot, m?: SourceReadMode) => access.track!(fact, fact.type === textbookPageType ? 'pinned' : m) }
    : access;
  const run = () => graphStudioEngine.resolveSource(tx, input, pinned, mode, bound);
  const ref = sourceRefV1(input);
  return resolveWithWidenedBasis(run, epochs => widenedBasis.run(epochs, run), {
    id: ref?.fact.id ?? (isSourceFactId(input) ? input : undefined),
    rev: mode === 'pinned' ? ref?.fact.rev : undefined,
    read: bound ?? createAuthorizedFactReader(tx, sourcePurpose(access), fact => sourceMaySend(access, fact)),
    ...(access.recipient === 'learner' ? { readOwnTurn: (fid, opts) => readOwnStudyTurn(tx, fid, opts) } : {}),
  });
}
