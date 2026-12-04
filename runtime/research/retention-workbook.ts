import { createCommandReadContext, FactReadDeniedError, isFactUnavailable, type ExternalSourceCheck, type ReadTransaction } from '../../kernel/src/index.ts';
import { reopenControlledHelpBasis } from '../../modules/activity/help-exposure-values.ts';
import { retentionTeachingPurpose } from '../../modules/activity/retention-posttest.ts';
import type { SourceRefV1 } from '../../modules/activity/source-values.ts';
import { workbookEvidenceReader } from '../../modules/activity/workbook-evidence-reader.ts';
import { ExternalSelectionUnavailable, type SelectedExternalAccess } from '../../modules/capture/external-source.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '../../modules/capture/source.ts';
import { assetType } from '../../modules/content/asset.ts';
import { knowledgeEdgeType, workspaceEntryType } from '../../modules/content/knowledge-edge.ts';
import { registerStudioService, requireService, type StudioCrossDomainServices } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { openKnowledgeEdge } from '../knowledge/knowledge-graph.ts';
import { readStudioExternalSource } from '../host-core/external-source-host.ts';
import { resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { readPosttestIssuance, type PosttestFactReader } from './retention-posttest.ts';

export const retentionPurpose = retentionTeachingPurpose;
export { retentionExposure } from '../../modules/activity/evidence-slice.ts';

export const workbookExternalAccess = (tx: ReadTransaction, purpose: string) =>
  purpose === retentionPurpose ? { purpose: 'learning', recipientId: 'studio:learning-reader' } : { purpose, recipientId: tx.learner };

export const isWorkbookExternalSource = (fact: { type: string; value: unknown }) =>
  fact.type === captureSourceType && isExternalSourceData(sourceEnvelope(fact.value));

export function selectedWorkbookRead(
  tx: ReadTransaction, purpose: string, sourceRead: SelectedExternalAccess['sourceRead'], check?: ExternalSourceCheck,
) {
  const access = { ...workbookExternalAccess(tx, purpose), maySend: (fact: { ref: { learner: string } }) => fact.ref.learner === tx.learner };
  return {
    async fact(...args: Parameters<typeof sourceRead.fact>) {
      const fact = await sourceRead.fact(...args);
      if (!isWorkbookExternalSource(fact)) return fact;
      try {
        const authorized = await readStudioExternalSource(tx, ...args, access);
        await check?.(authorized);
        return authorized;
      } catch (error) {
        if ((error instanceof RequestError && error.status === 403) || error instanceof ExternalSelectionUnavailable) {
          throw new FactReadDeniedError('recipient', '本卷未获准读取此外部来源。');
        }
        throw error;
      }
    },
  };
}

async function trackSource(
  tx: ReadTransaction, read: PosttestFactReader, reference: string | SourceRefV1, as: string, maySend: WorkspaceSourceRecipient,
) {
  const opened: Parameters<SourceTrack>[] = [];
  const source = await resolveSource(tx, reference, { recipient: 'workspace', purpose: as, maySend, track: (...w) => opened.push(w) });
  if (!source) throw new FactReadDeniedError('changed', '冻结题项的来源当前不可用。');
  for (const [fact, mode] of opened) {
    await read.fact(fact.ref.id, mode === 'following' ? { mode } : { mode: 'pinned', rev: fact.ref.rev });
  }
  return source;
}

export function studioWorkbookEvidence(
  as: string,
  maySend: WorkspaceSourceRecipient,
  readIssuance: typeof readPosttestIssuance = (...args) => readPosttestIssuance(...args),
  questionType: string | readonly string[] = [workspaceEntryType, assetType],
  services?: StudioCrossDomainServices,
) {
  type FormalReader = NonNullable<Parameters<typeof workbookEvidenceReader<ReadTransaction>>[0]['readFormalAssessment']>;
  return workbookEvidenceReader<ReadTransaction>({
    trackSource: (tx, read, ref) => trackSource(tx, read, ref, as, maySend),
    async reopenCapsule(tx, read, basis) {
      const teaching = selectedWorkbookRead(tx, retentionPurpose, createCommandReadContext(tx, retentionPurpose));
      if (!await reopenControlledHelpBasis(teaching, tx.learner, basis) || !await reopenControlledHelpBasis(read, tx.learner, basis))
        throw new FactReadDeniedError('changed', '受控帮助见证已变化。');
    },
    openEdge: (tx, id) => openKnowledgeEdge(tx, id, { recipient: 'workspace', purpose: as, maySend }),
    readPosttestIssuance: readIssuance,
    readFormalAssessment: ((tx, ...args) =>
      requireService(services, 'readSavedWorkbookAssessment')(tx, ...args)) as FormalReader,
    createRead: tx => createCommandReadContext(tx, as),
    unavailable: isFactUnavailable,
    unavailableRelease: error => error instanceof RequestError || isFactUnavailable(error),
    reject: (status, message) => new RequestError(status, message),
    edgeType: knowledgeEdgeType,
    questionType,
  });
}

registerStudioService('studioWorkbookEvidence', (as, maySend, _check, questionType) =>
  studioWorkbookEvidence(as, maySend, undefined, questionType) as unknown as (tx: ReadTransaction) => Promise<unknown>);

export const {
  openRetentionTarget, openControlledSubmission, readWorkbookObservation, readWorkbookEvidence,
  readComparableWorkbookEvidence, readItemDimensions, readItemConceptLinks,
} = studioWorkbookEvidence(retentionPurpose, () => true);
