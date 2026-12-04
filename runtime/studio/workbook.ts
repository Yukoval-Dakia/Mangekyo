import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { assessWithAgent } from '../../executors/teaching/skills/assessment-skill.ts';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { readFactType as factType } from '../../kernel/src/commands/fact-collection.ts';
import { readRecordedCommand } from '../../kernel/src/commands/handle.ts';
import {
  isFactReadDenied, isFactUnavailable, LifecycleError, storeSettledValue,
  type CommandHooks, type Db, type FactId, type ReadContext, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned, deletionWatermark as readDeletionWatermark } from '../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { newUlid } from '../../kernel/src/work/identity.ts';
import { runEffect } from '../../kernel/src/work/index.ts';
import { examTimeValueMethod, projectWorkbookExamTimeValue, unknownExamTimeValue, type ExamTimeValueView } from '../../modules/activity/exam-time-value.ts';
import { allAssessments, openWorkbookExamTimeValueBundle, verifyWorkbookExamTimeValueBundle, type AuthorizedExamTimeValueBundle, type WorkbookExamTimeValueAccess } from '../../modules/activity/learning-attempt-read.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { bindPreSubmitRevisionWitness } from '../../modules/activity/pre-submit-revision.ts';
import { posttestIssuanceType } from '../../modules/activity/retention-posttest.ts';
import { includesBankReferences } from '../../modules/activity/workbook-bank.ts';
import { recordWorkbookCorrection } from '../../modules/activity/workbook-correction.ts';
import {
  buildWorkbookRubricEffectInput, buildWorkbookRubricPublication, classifyWorkbookRubricError,
  hasWorkbookOnceAttachmentReuse, listWorkbookCorrectionIds, listWorkbookPaperIds, loadWorkbookDetail,
  mapWorkbookReadFailure, parseWorkbookAssessmentParams, prepareWorkbookSubmit, readWorkbookAttemptOrNull,
  readWorkbookPaperSnapshot, readWorkbookSourceView, resolveWorkbookRubricResult, runWorkbookAttachmentUpload,
  runWorkbookBankSave, runWorkbookCorrection, runWorkbookPresentation, runWorkbookSavePaper,
  runWorkbookSubmitTransaction, selectWorkbookRubricAssessment, unwrapWorkbookRubricEffect,
  validateWorkbookRubricPreSend, validateWorkbookRubricRoute, workbookFactIdOf, type WorkbookErrorChecks,
} from '../../modules/activity/workbook-operations.ts';
import { recordWorkbookPresentationCommand } from '../../modules/activity/workbook-presentation.ts';
import { workbookPaperType, workbookQuestionsView, type WorkbookAttemptView, type WorkbookDetail, type WorkbookPaper, type WorkbookSummary } from '../../modules/activity/workbook-values.ts';
import { projectWorkbookReview, readWorkbookAttempts, readWorkbookSummaries, type ReviewEntry } from '../../modules/activity/workbook-views.ts';
import { submittedWatermark } from '../../modules/capture/request.ts';
import { captureSourceCommand } from '../../modules/capture/source.ts';
import { formatQuestionPromptWithSharedMaterials } from '../../modules/content/asset.ts';
import { createWorkbookStudioHost } from '../../modules/plan/workbook-studio-host.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { routeMatchesInput, sameActiveProvider } from './harness.ts';
import { stableId, storageRead, studioHost, studioLearner } from './identity.ts';
import { digest, openIntakeObjects } from './intake-objects.ts';
import { readCurrentQuestionVerification } from './iqdb-verification.ts';
import { isPracticeWorkbook, sealedPracticePaper, submitWithPracticeCustody } from './sealed-practice.ts';
import { RequestError } from './sessions.ts';
import { loadSettings } from './settings.ts';
import { frozenSubmission, openWorkbookAssessment, prepareWorkbookRelease, readWorkbookAssessment } from './workbook-assessment.ts';
import { historicalWorkbookMount, openWorkbookContext, type WorkbookContextAuthority, type WorkbookQuestionWithContext } from './workbook-context.ts';
import { readWorkbookPreSubmitPitfalls, verifyWorkbookPreSubmitRevision, type WorkbookPreSubmitAuthority, type WorkbookPreSubmitReadOptions } from './workbook-pre-submit.ts';

const checks: WorkbookErrorChecks = {
  fail: (status, message) => { throw new RequestError(status, message); },
  isRequestError: error => error instanceof RequestError,
  isReadDenied: isFactReadDenied,
  isLifecycleError: error => error instanceof LifecycleError,
};
const factIdOf = (value: unknown, message: string) => workbookFactIdOf(value, message, checks.fail);
const paperIdOf = (value: unknown) => factIdOf(value, '找不到这份试卷。');

type FormalAssessmentView = Awaited<ReturnType<typeof readWorkbookAssessment>>;
type WorkbookDetailWithAssessment = Omit<WorkbookDetail, 'attempts'> & {
  assessmentReleaseRef?: FormalAssessmentView['releaseRef'];
  attempts: (WorkbookAttemptView & {
    rev: number; formalAssessment?: FormalAssessmentView; paperRev?: number;
    examTimeValue?: ExamTimeValueView; questions: WorkbookQuestionWithContext[];
  })[];
};
let sharedPacingHost: PythonDeriverHost | undefined;

export function openWorkbook(db: Db, activity: LoadedModule, {
  capture, assessment = openWorkbookAssessment(db), onResearchFactsChanged, context = {}, preSubmit, pythonHost,
}: {
  capture?: LoadedModule; context?: WorkbookContextAuthority; preSubmit?: WorkbookPreSubmitAuthority;
  pythonHost?: PythonDeriverHost; assessment?: ReturnType<typeof openWorkbookAssessment>; onResearchFactsChanged?: CommandHooks['onFactsChanged'];
} = {}) {
  const host = studioHost(db), objects = openIntakeObjects(db);
  const hooks = createStudioCommandHooks({ async afterFactsChanged(tx, tick, changes) {
    await assessment.afterFactsChanged(tx, tick, changes);
    await onResearchFactsChanged?.(tx, tick, changes);
  } });
  const handle = host.boundHandler([activity], hooks), capsules = openWorkbookContext(db, activity, hooks, context);
  const readPaperSnapshot = (tx: ReadTransaction, id: FactId) => readWorkbookPaperSnapshot({
    id, factType: target => factType(tx, target), assertUnburnedFact: ids => assertUnburned(tx, 'fact', ids),
    sealedPracticePaper: target => sealedPracticePaper(tx, target), read: () => storageRead(tx), checks,
  });

  const engine = createWorkbookStudioHost<
    WorkbookPaper, NonNullable<WorkbookPaper['assessmentRelease']>, WorkbookDetailWithAssessment,
    WorkbookSummary, ReviewEntry, AuthorizedExamTimeValueBundle, ExamTimeValueView,
    WorkbookExamTimeValueAccess, FormalAssessmentView, Buffer, Awaited<ReturnType<typeof loadSettings>>
  >({
    learner: studioLearner, storagePurpose, posttestIssuanceType, workbookPaperType,
    recordWorkbookCorrection, recordWorkbookPresentationCommand, captureSourceCommand,
    hasCaptureModule: Boolean(capture), newRequestId: () => newUlid(), sha256: b => digest(b as Buffer),
    submittedWatermark, fail: checks.fail, isRequestError: checks.isRequestError,
    snapshot: run => host.snapshot(run), lockedTx: run => host.lockedTx(run), storageRead, factType,
    assertUnburned: (tx, kind, ids) => assertUnburned(tx, kind, ids),
    assertDeletionWatermark: (tx, wm) => assertDeletionWatermark(tx, wm),
    readDeletionWatermark: tx => readDeletionWatermark(tx),
    readRecordedCommand: (tx, id) => readRecordedCommand(tx, id),
    publishAssessment: (tx, selection) => tx.withLearnerWrite(tick => storeSettledValue(tx, tick, selection, hooks)),
    handleActivity: req => handle(req),
    boundActivity: (tx, withSlot) => host.boundHandler([activity], hooks, tx,
      withSlot ? { bindCommandRead: (inner, _, base) => ({ ...base, slot: readCurrentQuestionVerification(inner) }) } : undefined),
    async submitBoundCommand(tx, pending, paperId, request) {
      if (pending) await submitWithPracticeCustody(host.boundDb(tx), activity, hooks, paperId, { ...request, learner: studioLearner });
      else await host.boundHandler([activity], hooks, tx, {
        bindCommandRead: (inner, _, base) => bindPreSubmitRevisionWitness(base, { verify: check => verifyWorkbookPreSubmitRevision(inner, check, preSubmit) }),
      })(request);
    },
    captureSourceInTx: (tx, req) => host.boundHandler([capture!], createStudioCommandHooks(), tx)({ purpose: storagePurpose, type: captureSourceCommand, ...req }),
    withOriginal: (originalId, bytes, original, run) => objects.withOriginal(originalId, bytes, original as never, (_, install) => run(install)),
    paperIdOf, factIdOf, readPaperSnapshot,
    readAttemptOrNull: (tx, id) => readWorkbookAttemptOrNull({ id, factType: target => factType(tx, target), read: () => storageRead(tx), checks }),
    readAttempts: (tx, read: ReadContext, paperId) => readWorkbookAttempts(tx, read, isFactUnavailable, paperId),
    sourceView: (read, id) => readWorkbookSourceView(read, id, isFactUnavailable),
    isPracticeWorkbook, allAssessments: (tx, pid, aid) => allAssessments(tx, pid, aid),
    listWorkbookPaperIds, listWorkbookCorrectionIds, historicalWorkbookMount,
    capsules: {
      issued: (tx, pid) => capsules.issued(tx, pid) as Promise<WorkbookDetailWithAssessment>,
      questions: tx => capsules.questions(tx), labels: (pid, q, s) => capsules.labels(pid, q, s),
      event: (pid, i, s) => capsules.event(pid, i, s),
    },
    readFormalAssessment: (tx, release, ref, access) => readWorkbookAssessment(tx, release, ref, access as never),
    loadWorkbookDetail: args => loadWorkbookDetail(args as never) as Promise<WorkbookDetailWithAssessment>,
    mapWorkbookReadFailure: (e, nf, d) => mapWorkbookReadFailure(e, nf, d, checks),
    openExamTimeBundle: (tx, pid, aid, rf, access) => openWorkbookExamTimeValueBundle(tx, pid, aid, rf as never, access),
    verifyExamTimeBundle: (tx, b, rf, maySend) => verifyWorkbookExamTimeValueBundle(tx, b, rf as never, maySend),
    derivePythonExamTime: req => (pythonHost ?? (sharedPacingHost ??= createPythonDeriverHost())).derive(examTimeValueMethod, req as never) as never,
    projectExamTimeValue: args => projectWorkbookExamTimeValue(args as never),
    unknownExamTimeValue,
    runWorkbookBankSave: args => runWorkbookBankSave({ ...args, checks } as Parameters<typeof runWorkbookBankSave>[0]),
    runWorkbookCorrection: args => runWorkbookCorrection({ ...(args as Omit<Parameters<typeof runWorkbookCorrection>[0], "checks">), checks }),
    readWorkbookSummaries: (ids, attempts, rp, rs, unavail) => readWorkbookSummaries(ids, attempts as never, rp, rs as never, unavail),
    readPreSubmitPitfalls: (tx, pid, options: WorkbookPreSubmitReadOptions) => readWorkbookPreSubmitPitfalls(tx, pid, { ...preSubmit, ...options }),
    workbookQuestionsView,
    runWorkbookPresentation: args => runWorkbookPresentation({ ...(args as Omit<Parameters<typeof runWorkbookPresentation>[0], "checks">), checks }),
    projectWorkbookReview: (attempts, assessments, exists, ff) => projectWorkbookReview(attempts as never, assessments as never, exists, ff as never),
    includesBankReferences, prepareWorkbookRelease,
    runWorkbookSavePaper: args => runWorkbookSavePaper({ ...(args as Omit<Parameters<typeof runWorkbookSavePaper>[0], "checks">), checks }),
    runWorkbookAttachmentUpload: args => runWorkbookAttachmentUpload({ ...(args as Omit<Parameters<typeof runWorkbookAttachmentUpload>[0], "checks">), checks }) as never,
    prepareWorkbookSubmit: (id, input, now) => prepareWorkbookSubmit(id, input, now, stableId, checks),
    hasWorkbookOnceAttachmentReuse, checkFrozenSubmission: frozenSubmission,
    runWorkbookSubmitTransaction: args => runWorkbookSubmitTransaction({ ...(args as Omit<Parameters<typeof runWorkbookSubmitTransaction>[0], "checks">), checks }),
    parseAssessmentParams: (pv, av, i) => parseWorkbookAssessmentParams(pv, av, i, checks),
    selectRubricAssessment: args => selectWorkbookRubricAssessment(args as never) as never,
    loadAssessmentSettings: () => loadSettings('assessment'),
    validateRubricRoute: ({ request, inputRoute, settings }) => validateWorkbookRubricRoute({
      request: request as never, inputRoute, settings, routeMatches: route => routeMatchesInput(route, settings), fail: checks.fail,
    }),
    sameActiveProvider,
    buildRubricEffectInput: args => buildWorkbookRubricEffectInput(args as never),
    async runRubricEffect(attemptId, desc, invoke, authorize, manifest) {
      const effect = await runEffect(db, { learner: studioLearner, ownerKind: 'session', ownerId: attemptId, ...desc },
        id => invoke(id), authorize, manifest ? { manifest } : undefined);
      return unwrapWorkbookRubricEffect(effect);
    },
    validateRubricPreSend: args => validateWorkbookRubricPreSend(args as never),
    async invokeAssessAgent(question, answer, settings, runAssessmentEffect, publicSearchQuery) {
      const raw = await assessWithAgent({
        question: formatQuestionPromptWithSharedMaterials(question as never), answer, rubric: String(question.rubric),
      }, {
        provider: settings, runEffect: runAssessmentEffect as never, allowSearch: settings.allowSearch, exaApiKey: settings.exaApiKey,
        ...(publicSearchQuery ? { publicSearchQuery } : {}),
      });
      return resolveWorkbookRubricResult(raw);
    },
    classifyRubricError: error => classifyWorkbookRubricError(error, { ...checks, isTeachingError: err => err instanceof TeachingError }),
    buildRubricPublication: args => buildWorkbookRubricPublication(args as never),
  });
  return {
    ...engine,
    readPaperSnapshot,
    uploadAttachment: engine.uploadAttachment as (paperValue: string, input: Parameters<typeof runWorkbookAttachmentUpload<Buffer>>[0]['input']) => Promise<{ receipt: ReturnType<typeof Object>; watermark: string } & Awaited<ReturnType<typeof runWorkbookAttachmentUpload<Buffer>>>>,
    preSubmitPitfalls: (id: string, options: WorkbookPreSubmitReadOptions = {}) =>
      engine.preSubmitPitfalls(id, options as Record<string, unknown>) as ReturnType<typeof readWorkbookPreSubmitPitfalls>,
    readingLabels: engine.readingLabels,
    readingContext: engine.readingContext,
  };
}
