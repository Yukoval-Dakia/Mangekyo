import {
  commandId, createCommandReadContext, factId, FactReadDeniedError, isFactNotFound, stableId,
  type CommandReceipt, type CommandRequest, type DbTransaction, type DerivationId, type ExternalSourceCheck,
  type FactId, type FactRef, type FactSnapshot, type Json, type ReadContext, type ReadTransaction, type Tick,
} from '../../../kernel/src/host-api.ts';
import { readPosttestIssuanceBirth } from '../../../modules/activity/evidence-read.ts';
import { reopenControlledHelpBasis, type HelpRef } from '../../../modules/activity/help-exposure-values.ts';
import type { SourceRefV1 } from '../../../modules/activity/source-values.ts';
import { factIdParser, isStorable, openFactOrNull } from '../../../modules/activity/validation.ts';
import {
  closedPosttest, insideFrozenPosttestWindow, issuePosttestCommand, posttestIssuance, posttestSubmissionType,
  retentionPaper, retentionPaperType, retentionTeachingPurpose, type RetentionWindow,
} from '../../../modules/activity/views/retention-posttest.ts';
import {
  gradeWorkbook, sameWorkbookJson, saveWorkbookPaperCommand, submitWorkbookAttemptCommand, workbookAttempt,
  workbookDraft, workbookQuestionView, workbookRequestId,
  type WorkbookAttempt, type WorkbookPaper, type WorkbookSourceQuestionRef,
} from '../../../modules/activity/views/workbook-values.ts';
import * as wer from '../../../modules/activity/workbook-evidence-reader.ts';
import { ExternalSelectionUnavailable, type SelectedExternalAccess } from '../../../modules/capture/external-source.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '../../../modules/capture/source.ts';
import { assetType } from '../../../modules/content/views/asset-contract.ts';
import { workspaceEntryType } from '../../../modules/content/views/knowledge-edge.ts';
import { readSavedWorkbookAssessment } from '../classroom-workbook/workbook-assessment.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { readStudioExternalSource } from '../core/external-source-host.ts';
import { openKnowledgeEdge, resolveSource, type SourceTrack, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';

export { retentionExposure } from '../../../modules/activity/evidence-slice.ts';
export const retentionPurpose = retentionTeachingPurpose;

type Issuance = ReturnType<typeof posttestIssuance>;
export type PosttestFactReader = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };

export const posttestIdFor = (forecast: string) => factId(stableId('retention-posttest', forecast));
export const posttestAttemptFor = (issuance: string) => factId(stableId('retention-posttest-attempt', issuance));
export const recordId = factIdParser(() => new Error('需要记录标识。'));

export const readPosttestIssuance = (
  tx: ReadTransaction,
  read: PosttestFactReader,
  id: FactId,
  readBirth = readPosttestIssuanceBirth,
) => wer.readWorkbookPosttestIssuance(tx, read, id, readBirth);

export function createPosttestWriter(writeCommand: (tx: DbTransaction, request: CommandRequest) => Promise<CommandReceipt>) {
  const reader = (tx: ReadTransaction) => createCommandReadContext(tx, retentionTeachingPurpose);
  async function write(tx: DbTransaction, type: string, id: FactId, data: Json) {
    const receipt = await writeCommand(tx, {
      learner: tx.learner,
      actor: 'learner',
      purpose: retentionTeachingPurpose,
      type,
      id: commandId(stableId(type, id)),
      input: { id, data, condition: closedPosttest },
    });
    if (receipt.state !== 'done') throw new RequestError(409, '这次后测操作已失效。');
  }
  return {
    async save(tx: DbTransaction, input: Record<string, unknown>) {
      let id: FactId;
      let paper: WorkbookPaper;
      try {
        id = factId(stableId('retention-paper', workbookRequestId(input.requestId)));
        if (input.assessmentRelease !== undefined) throw new Error('受控后测使用确定性卷面判分。');
        paper = retentionPaper({ ...workbookDraft(input), savedAt: new Date().toISOString() });
      } catch (error) {
        throw new RequestError(400, error instanceof Error ? error.message : '冻结卷格式无效。');
      }
      const existing = await openFactOrNull(reader(tx), id, { mode: 'following' }, isFactNotFound);
      if (existing) {
        const previous = retentionPaper(existing.value);
        if (existing.type !== retentionPaperType || !sameWorkbookJson(previous, { ...paper, savedAt: previous.savedAt })) {
          throw new RequestError(409, '冻结卷请求标识已使用。');
        }
      } else {
        await write(tx, saveWorkbookPaperCommand, id, paper);
      }
      return { id, itemId: paper.questions[0]!.id };
    },
    async start(tx: DbTransaction, data: Omit<Issuance, 'startedAt' | 'condition'>, paper: WorkbookPaper, notBefore: string) {
      const id = posttestIdFor(data.forecastId);
      const read = reader(tx);
      if (!(await openFactOrNull(read, id, { mode: 'following' }, isFactNotFound))) {
        const startedAt = new Date().toISOString();
        if (startedAt < notBefore || startedAt >= data.through) throw new RequestError(409, '当前时间不在保持预测的观察窗口内。');
        await write(tx, issuePosttestCommand, id, { ...data, startedAt, condition: closedPosttest });
      }
      const {
        fact: { ref },
        issuance,
        tick,
      } = await readPosttestIssuance(tx, read, id);
      return {
        id: ref.id,
        rev: ref.rev,
        issuedAtTick: tick,
        forecastId: data.forecastId,
        startedAt: issuance.startedAt,
        through: issuance.through,
        item: workbookQuestionView(paper.questions[0]!),
        observationScope: closedPosttest,
      };
    },
    async submit(tx: DbTransaction, id: FactId, issuance: Issuance, paper: WorkbookPaper, input: Record<string, unknown>) {
      const { answer } = input;
      if (Object.keys(input).length !== 1 || typeof answer !== 'string' || !answer.trim() || answer.length > 4000 || !isStorable(answer))
        throw new RequestError(400, '后测只接受一份非空作答。');
      let graded: ReturnType<typeof gradeWorkbook>;
      try {
        graded = gradeWorkbook(paper, { [issuance.itemId]: answer });
      } catch (error) {
        throw new RequestError(400, error instanceof Error ? error.message : '后测作答无效。');
      }
      const attemptId = posttestAttemptFor(id);
      const existing = await openFactOrNull(reader(tx), attemptId, { mode: 'following' }, isFactNotFound);
      if (existing) {
        if (existing.type !== posttestSubmissionType || !sameWorkbookJson(workbookAttempt(existing.value).answers, graded.answers)) {
          throw new RequestError(409, '此次后测已经交卷。');
        }
      } else {
        const submittedAt = new Date().toISOString();
        if (submittedAt < issuance.startedAt || submittedAt > issuance.through) throw new RequestError(409, '交卷超出后测窗口。');
        await write(tx, submitWorkbookAttemptCommand, attemptId, {
          paperId: id,
          requestId: attemptId,
          submittedAt,
          answers: { [issuance.itemId]: answer },
        });
      }
      return attemptId;
    },
  };
}

export function requestInput<T>(parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new RequestError(400, '保持预测请求格式无效。');
  }
}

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
) {
  const opened: Parameters<SourceTrack>[] = [];
  const source = await resolveSource(tx, reference, { recipient: 'workspace', purpose: as, maySend, track: (...w) => opened.push(w) });
  if (!source) throw new FactReadDeniedError('changed', '冻结题项的来源当前不可用。');
  for (const [fact, mode] of opened) await read.fact(fact.ref.id, mode === 'following' ? { mode } : { mode: 'pinned', rev: fact.ref.rev });
  return source;
}

export function studioWorkbookSourceResolver(as: string, maySend: WorkspaceSourceRecipient): wer.WorkbookSourceResolver<ReadTransaction> {
  return async (tx, read, target) => {
    if (target.kind === 'capsule') {
      const teaching = selectedWorkbookRead(tx, retentionPurpose, createCommandReadContext(tx, retentionPurpose));
      if (!(await reopenControlledHelpBasis(teaching, tx.learner, target.basis)) || !(await reopenControlledHelpBasis(read, tx.learner, target.basis))) {
        throw new FactReadDeniedError('changed', '受控帮助见证已变化。');
      }
      return {};
    }
    return trackSource(tx, read, target.ref, as, maySend);
  };
}

export function studioWorkbookEvidence(
  as: string,
  maySend: WorkspaceSourceRecipient,
  readIssuance: typeof readPosttestIssuance = (...args) => readPosttestIssuance(...args),
  questionType: string | readonly string[] = [workspaceEntryType, assetType],
) {
  const resolveTarget = studioWorkbookSourceResolver(as, maySend);
  const openEdge = (tx: ReadTransaction, id: FactId) => openKnowledgeEdge(tx, id, { recipient: 'workspace', purpose: as, maySend });
  const readFormal: wer.WorkbookFormalAssessmentReader<ReadTransaction> = (tx, release, submission, source, cutoff) =>
    readSavedWorkbookAssessment(tx, release, submission, source, cutoff);
  const readEvidence = (
    tx: ReadTransaction, read: PosttestFactReader, opened: wer.OpenedRetentionTarget, id: FactId,
    expectedForecast?: DerivationId, cutoff?: Tick,
  ) => wer.readWorkbookEvidence(tx, read, as, opened, id, resolveTarget, questionType, readFormal, expectedForecast, cutoff, readIssuance);
  return {
    openRetentionTarget: (tx: ReadTransaction, read: PosttestFactReader, paperId: FactId, itemId: string) =>
      wer.openRetentionTarget(tx, read, paperId, itemId, resolveTarget, questionType),
    openControlledSubmission: (
      tx: ReadTransaction, read: PosttestFactReader, attempt: WorkbookAttempt, admittedAt: Tick,
      opened?: wer.OpenedRetentionTarget, expectedForecast?: DerivationId,
    ) => wer.openControlledSubmission(tx, read, attempt, admittedAt, resolveTarget, questionType, opened, expectedForecast, readIssuance),
    readWorkbookObservation: async (
      tx: ReadTransaction, read: PosttestFactReader, opened: wer.OpenedRetentionTarget, id: FactId, expectedForecast?: DerivationId,
    ) => (await readEvidence(tx, read, opened, id, expectedForecast)).observation,
    readWorkbookEvidence: readEvidence,
    readComparableWorkbookEvidence: (
      tx: ReadTransaction, read: PosttestFactReader, target: wer.OpenedRetentionTarget, id: FactId, cutoff: Tick,
    ) => wer.readComparableWorkbookEvidence(
      tx, read, as, target, id, cutoff, resolveTarget, eid => openEdge(tx, eid), questionType, readFormal, readIssuance,
    ),
    readItemDimensions: (
      tx: ReadTransaction, read: PosttestFactReader, source: WorkbookSourceQuestionRef | undefined, cutoff: Tick,
      open?: (id: FactId) => Promise<wer.OpenedWorkbookEdge | undefined>,
    ) => wer.readItemDimensions(tx, read, source, cutoff, open ?? (id => openEdge(tx, id))),
    readItemConceptLinks: (
      tx: ReadTransaction, source: WorkbookSourceQuestionRef | undefined, cutoff: Tick,
      open: (id: FactId) => Promise<wer.OpenedWorkbookEdge | undefined>,
    ) => wer.readItemConceptLinks(tx, source, cutoff, open),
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
} = studioWorkbookEvidence(retentionPurpose, () => true);
