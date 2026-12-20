import {
  createCommandReadContext, factId, FactReadDeniedError, stableId,
  type DerivationId, type ExternalSourceCheck, type FactId, type FactRef, type ReadTransaction, type Tick,
} from '@mangekyo/kernel';
import type { ActivityFactReader } from '@mangekyo/module-activity/views/evidence-read';
import type { HelpRef } from '@mangekyo/module-activity/views/help-exposure-values';
import { reopenControlledHelpBasis } from '@mangekyo/module-activity/views/help-exposure-basis';
import type { SourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import {
  insideFrozenPosttestWindow, retentionTeachingPurpose, type RetentionWindow,
} from '@mangekyo/module-activity/views/retention-posttest';
import type { WorkbookAttempt, WorkbookSourceQuestionRef } from '@mangekyo/module-activity/views/workbook-values';
import * as wer from '@mangekyo/module-activity/views/workbook-evidence-reader';
import { ExternalSelectionUnavailable, type SelectedExternalAccess } from '@mangekyo/module-capture/views/external-source';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { workspaceEntryType } from '@mangekyo/module-content/views/knowledge-edge';
import { RequestError } from '../core/endpoint-kit.ts';
import { readStudioExternalSource } from '../core/external-source-host.ts';
import { parseRequest } from '../core/identity.ts';
import { openKnowledgeEdge, resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from './source-read.ts';
import { workbookReadFailure } from '../core/activity-requests.ts';
import { readSavedWorkbookAssessment } from '../core/workbook-assessment-read.ts';

export const retentionPurpose = retentionTeachingPurpose;

export type PosttestFactReader = ActivityFactReader;

export const posttestIdFor = (forecast: string) => factId(stableId('retention-posttest', forecast));
export const posttestAttemptFor = (issuance: string) => factId(stableId('retention-posttest-attempt', issuance));

export const readPosttestIssuance = (...args: Parameters<typeof wer.readWorkbookPosttestIssuance<ReadTransaction>>) =>
  wer.readWorkbookPosttestIssuance(...args).catch(workbookReadFailure);

export const requestInput = <T>(parse: () => T): T => parseRequest(parse, '保持预测请求格式无效。');

export function afterFreeze(observation: Parameters<typeof insideFrozenPosttestWindow>[0], window: RetentionWindow, effectiveTick: Tick) {
  if (!insideFrozenPosttestWindow(observation, window, effectiveTick)) throw new RequestError(409, '这次交卷不在预测冻结后的观察窗口内。');
}

export function requireIndependentPosttest(observation: { exposure: { kind: string }; result: string }) {
  if (observation.exposure.kind !== 'independent' || observation.result === 'unknown') {
    throw new RequestError(422, '需要有判分结果的独立受控后测，才能安排下一次后测。');
  }
}

export const workbookExternalAccess = (tx: ReadTransaction, purpose: string) =>
  purpose === retentionPurpose ? { purpose: 'learning', recipientId: 'studio:learning-reader' } : { purpose, recipientId: tx.learner };

export const isWorkbookExternalSource = (fact: { type: string; value: unknown }) =>
  fact.type === captureSourceType && isExternalSourceData(sourceEnvelope(fact.value));

export function selectedWorkbookRead(
  tx: ReadTransaction,
  purpose: string,
  sourceRead: SelectedExternalAccess['sourceRead'],
  check?: ExternalSourceCheck,
) {
  const access = {
    ...workbookExternalAccess(tx, purpose),
    maySend: (fact: { ref: { learner: string } }) => fact.ref.learner === tx.learner,
  };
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
  tx: ReadTransaction,
  read: PosttestFactReader,
  reference: string | SourceRefV1,
  as: string,
  maySend: WorkspaceSourceRecipient,
  held?: ReadonlySet<string>,
) {
  const opened: Parameters<SourceTrack>[] = [];
  const source = await resolveSource(tx, reference, {
    recipient: 'workspace', purpose: as, maySend, ...(held ? { held } : {}), track: (...w) => opened.push(w),
  });
  if (!source) throw new FactReadDeniedError('recipient', '冻结题项的来源当前不可用。');
  for (const [fact, mode] of opened) {
    await read.fact(fact.ref.id, mode === 'following' ? { mode } : { mode: 'pinned', rev: fact.ref.rev });
  }
  return source;
}

export function studioWorkbookSourceResolver(
  as: string, maySend: WorkspaceSourceRecipient, held?: ReadonlySet<string>,
): wer.WorkbookSourceResolver<ReadTransaction> {
  return async (tx, read, target) => {
    if (target.kind === 'capsule') {
      const teaching = selectedWorkbookRead(tx, retentionPurpose, createCommandReadContext(tx, retentionPurpose));
      const ok = await reopenControlledHelpBasis(teaching, tx.learner, target.basis)
        && await reopenControlledHelpBasis(read, tx.learner, target.basis);
      if (!ok) {
        throw new FactReadDeniedError('recipient', '受控帮助见证当前不可用。');
      }
      return {};
    }
    return trackSource(tx, read, target.ref, as, maySend, held);
  };
}

// Batch C: retention observations still speak the V1 three-value verdict until their type widens.
const legacyObservation = <T extends { readonly result: 'correct' | 'incorrect' | 'partial' | 'unknown' }>(value: T) => {
  const result = value.result === 'partial' ? 'incorrect' : value.result;
  return { ...value, result };
};

export function studioWorkbookEvidence(
  as: string,
  maySend: WorkspaceSourceRecipient,
  questionType: string | readonly string[] = [workspaceEntryType, assetType],
  held?: ReadonlySet<string>,
) {
  const resolveTarget = studioWorkbookSourceResolver(as, maySend, held);
  const openEdge = (tx: ReadTransaction, id: FactId) => openKnowledgeEdge(
    tx, id, { recipient: 'workspace', purpose: as, maySend, ...(held ? { held } : {}) },
  );
  const readSavedAssessment: typeof readSavedWorkbookAssessment = held
    ? (tx, releaseRef, submission, paper, cutoff, requiredPurpose, send) =>
        readSavedWorkbookAssessment(tx, releaseRef, submission, paper, cutoff, requiredPurpose, send, held)
    : readSavedWorkbookAssessment;
  const readEvidence = (
    tx: ReadTransaction, read: PosttestFactReader, opened: wer.OpenedRetentionTarget, id: FactId,
    expectedForecast?: DerivationId, cutoff?: Tick,
  ) => wer.readWorkbookEvidence(
    tx, read, as, opened, id, resolveTarget, questionType, readSavedAssessment, expectedForecast, cutoff,
  ).catch(workbookReadFailure);
  return {
    openRetentionTarget: (tx: ReadTransaction, read: PosttestFactReader, paperId: FactId, itemId: string) =>
      wer.openRetentionTarget(tx, read, paperId, itemId, resolveTarget, questionType).catch(workbookReadFailure),
    openControlledSubmission: (
      tx: ReadTransaction, read: PosttestFactReader, attempt: WorkbookAttempt, admittedAt: Tick,
      opened?: wer.OpenedRetentionTarget, expectedForecast?: DerivationId,
    ) => wer.openControlledSubmission(tx, read, attempt, admittedAt, resolveTarget, questionType, opened, expectedForecast)
      .catch(workbookReadFailure),
    readWorkbookObservation: async (
      tx: ReadTransaction, read: PosttestFactReader, opened: wer.OpenedRetentionTarget, id: FactId, expectedForecast?: DerivationId,
    ) => legacyObservation((await readEvidence(tx, read, opened, id, expectedForecast)).observation),
    readWorkbookEvidence: readEvidence,
    readComparableWorkbookEvidence: async (
      tx: ReadTransaction, read: PosttestFactReader, target: wer.OpenedRetentionTarget, id: FactId, cutoff: Tick,
    ) => {
      const evidence = await wer.readComparableWorkbookEvidence(
        tx, read, as, target, id, cutoff, resolveTarget, eid => openEdge(tx, eid), questionType, readSavedAssessment,
      ).catch(workbookReadFailure);
      return { ...evidence, evidence: { ...evidence.evidence, observation: legacyObservation(evidence.evidence.observation) } };
    },
    readItemDimensions: (
      tx: ReadTransaction, read: PosttestFactReader, source: WorkbookSourceQuestionRef | undefined, cutoff: Tick,
      open?: (id: FactId) => Promise<wer.OpenedWorkbookEdge | undefined>,
    ) => wer.readItemDimensions(tx, read, source, cutoff, open ?? (id => openEdge(tx, id))),
    readItemConceptLinks: wer.readItemConceptLinks<ReadTransaction>,
    readPreSubmitIndependence: (tx: ReadTransaction, paper: HelpRef, itemId: string, submission: FactRef, cutoff: Tick) =>
      wer.readPreSubmitIndependence(tx, as, paper, itemId, submission, cutoff),
  };
}

export const {
  openRetentionTarget,
  openControlledSubmission,
  readWorkbookObservation,
  readWorkbookEvidence,
  readComparableWorkbookEvidence,
  readItemDimensions,
  readItemConceptLinks,
  readPreSubmitIndependence,
} = studioWorkbookEvidence(retentionPurpose, () => true);
