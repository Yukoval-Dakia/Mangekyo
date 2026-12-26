import {
  commandId, createCommandReadContext, factId, isFactNotFound, stableId,
  type CommandReceipt, type CommandRequest, type DbTransaction, type FactId, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { factIdParser, isStorable, openFactOrNull } from '@mangekyo/module-activity/views/validation';
import {
  closedPosttest, issuePosttestCommand, posttestIssuance, posttestSubmissionType, retentionPaper, retentionPaperType,
  retentionTeachingPurpose,
} from '@mangekyo/module-activity/views/retention-posttest';
import {
  gradeWorkbook, sameWorkbookJson, saveWorkbookPaperCommand, submitWorkbookAttemptCommand, workbookAttempt,
  workbookDraft, workbookQuestionView, workbookRequestId,
  type WorkbookPaper,
} from '@mangekyo/module-activity/views/workbook-values';
import { RequestError } from '../core/endpoint-kit.ts';
import { posttestAttemptFor, posttestIdFor, readPosttestIssuance } from '../knowledge/posttest-reads.ts';

export {
  afterFreeze, isWorkbookExternalSource, openControlledSubmission, openRetentionTarget, posttestAttemptFor, posttestIdFor,
  readComparableWorkbookEvidence, readItemConceptLinks, readItemDimensions, readPosttestIssuance, readWorkbookObservation,
  requestInput, requireIndependentPosttest, retentionPurpose, selectedWorkbookRead, studioWorkbookEvidence,
  studioWorkbookSourceResolver, workbookExternalAccess,
} from '../knowledge/posttest-reads.ts';

export { retentionExposure } from '@mangekyo/module-activity/views/evidence';

type Issuance = ReturnType<typeof posttestIssuance>;
export const recordId = factIdParser(() => new Error('需要记录标识。'));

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
          throw new RequestError(409, '试卷和上次提交的不同，请刷新后重试。');
        }
      } else {
        await write(tx, saveWorkbookPaperCommand, id, paper);
      }
      return { id, itemId: paper.questions[0]!.id };
    },
    async start(tx: DbTransaction, data: Omit<Issuance, 'startedAt' | 'condition'>, paper: WorkbookPaper, notBefore: string) {
      const id = posttestIdFor(data.forecastId);
      const read = reader(tx);
      const startedAt = new Date().toISOString();
      if (startedAt < notBefore || startedAt >= data.through) throw new RequestError(409, '当前时间不在保持预测的观察窗口内。');
      if (!(await openFactOrNull(read, id, { mode: 'following' }, isFactNotFound))) {
        await write(tx, issuePosttestCommand, id, { ...data, startedAt, condition: closedPosttest });
      } else if (await openFactOrNull(read, posttestAttemptFor(id), { mode: 'following' }, isFactNotFound)) {
        throw new RequestError(409, '此次后测已经交卷。');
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
        if (submittedAt < issuance.startedAt || submittedAt >= issuance.through) throw new RequestError(409, '交卷超出后测窗口。');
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
