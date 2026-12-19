import { defineCommand, factId, type Revision } from '@mangekyo/kernel';
import { verifiedRevisions } from '../views/pre-submit-revision.ts';
import { frozenWorkbookSubmission } from '../views/question-assessment.ts';
import {
  closedPosttest, issuedPosttestPaper, posttestIssuance, posttestIssuanceType, posttestSubmissionType,
} from '../views/retention-posttest.ts';
import { practiceCustodyId, readPracticeCustody } from '../views/sealed-practice.ts';
import { creation, object } from '../views/study-values.ts';
import { readFrozenWorkbookBank } from '../views/workbook-bank.ts';
import {
  checkWorkbookPacingItems, gradeWorkbook, sameWorkbookJson, submitWorkbookAttemptCommand,
  workbookAttemptRequest, workbookAttemptType, workbookGradingVersion,
  workbookPaper, workbookPaperType, WorkbookRevisionMismatch, workbookRubricGradingVersion,
} from '../views/workbook-values.ts';
import { workbookPurposes } from './workbook/purposes.ts';
import { authorizeWorkbookSubmissionAttachments } from './workbook/submission-attachments.ts';

export default defineCommand({
  type: submitWorkbookAttemptCommand, destructive: false,
  schema: { parse: (input: unknown) => ({ ...creation(workbookAttemptRequest).parse(input), controlled: object(input).condition === closedPosttest }) },
  write: async (ctx, { id, data, controlled }) => {
    const fact = await ctx.read.fact(factId(data.paperId), { mode: 'following' });
    if (fact.type !== (controlled ? posttestIssuanceType : workbookPaperType)) throw new Error('交卷与发放类型不匹配。');
    const issued = controlled ? posttestIssuance(fact.value) : undefined;
    if (issued && (data.submittedAt < issued.startedAt || data.submittedAt > issued.through)) throw new Error('交卷已超出后测窗口。');
    const current = issued ? await issuedPosttestPaper(ctx.read, issued) : workbookPaper(fact.value);
    const release = current.assessmentRelease?.releaseRef;
    if (release && release.id !== fact.ref.id) throw new Error('评估发放与试卷不匹配。');
    const paper = release ? workbookPaper((await ctx.read.fact(release.id, { mode: 'pinned', rev: release.rev })).value) : current;
    const sealed = controlled || Boolean(await readPracticeCustody(ctx.read, await practiceCustodyId(fact.ref.id)));
    if (data.paperRev !== undefined) {
      if (sealed) throw new Error('只有普通试卷接受逐题过程。');
      if (data.paperRev !== fact.ref.rev || !sameWorkbookJson(current, paper)) throw new WorkbookRevisionMismatch('卷版已变化，请刷新后交卷。');
      checkWorkbookPacingItems(paper, data.pacing, data.focusIds);
    }
    if (Array.isArray(data.assessmentConsent) && data.assessmentConsent.some(qid => !paper.questions.some(q => q.id === qid))) {
      throw new WorkbookRevisionMismatch('评阅授权包含当前卷版没有的题位。');
    }
    await readFrozenWorkbookBank(ctx.read, paper);
    const graded = gradeWorkbook(paper, data.answers, data.questionAttachments);
    const purposes = workbookPurposes(paper, controlled);
    const basis = await authorizeWorkbookSubmissionAttachments(ctx, fact.ref.id, data.questionAttachments, purposes.attachments);
    if (paper.assessmentRelease) {
      frozenWorkbookSubmission(paper.assessmentRelease, { id, rev: 1 as Revision }, graded.answers, data.questionAttachments);
    }
    const revised = await verifiedRevisions(ctx.read, {
      paperId: fact.ref.id, paperRev: fact.ref.rev, paper, attemptId: id, data, gradedAnswers: graded.answers, sealed,
    });
    return [{
      kind: 'create', id, factType: controlled ? posttestSubmissionType : workbookAttemptType,
      data: {
        paperId: data.paperId, requestId: data.requestId, submittedAt: data.submittedAt,
        gradingVersion: paper.questions.some(q => q.kind === 'rubric') ? workbookRubricGradingVersion : workbookGradingVersion,
        paper, answers: graded.answers, feedback: graded.feedback,
        ...(data.questionAttachments === undefined ? {} : { questionAttachments: data.questionAttachments }),
        ...(basis === undefined ? {} : { basis }),
        ...(data.effectiveDurationMs === undefined ? {} : { effectiveDurationMs: data.effectiveDurationMs }),
        ...(data.paperRev === undefined ? {} : { paperRev: data.paperRev }),
        ...(data.focusIds && { focusIds: data.focusIds }),
        ...(data.pacing === undefined ? {} : { pacing: data.pacing }),
        ...(data.assessmentDestination && { assessmentDestination: data.assessmentDestination }),
        ...(data.assessmentConsent === undefined ? {} : { assessmentConsent: data.assessmentConsent }),
        ...(revised.length ? { process: revised.map(itemId => ({ kind: 'revision' as const, itemId })) } : {}),
      },
      purpose: purposes.fact,
    }];
  },
});
