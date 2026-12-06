import { TeachingError } from '@mangekyo/executor-llm-transport';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import type { TeachingDispatch } from '../../../executors/teaching/index.ts';
import { assessWithAgent } from '../../../executors/teaching/skills/assessment-skill.ts';
import { readFactType as factType } from '../../../kernel/src/commands/fact-collection.ts';
import { readRecordedCommand } from '../../../kernel/src/commands/handle.ts';
import * as k from '../../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned, deletionWatermark as readDeletionWatermark } from '../../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { newUlid } from '../../../kernel/src/work/identity.ts';
import { runEffect } from '../../../kernel/src/work/index.ts';
import { examTimeValueMethod, projectWorkbookExamTimeValue, unknownExamTimeValue, type ExamTimeValueView } from '../../../modules/activity/exam-time-value.ts';
import { allAssessments, openWorkbookExamTimeValueBundle, verifyWorkbookExamTimeValueBundle, type AuthorizedExamTimeValueBundle, type WorkbookExamTimeValueAccess } from '../../../modules/activity/learning-attempt-read.ts';
import { storagePurpose } from '../../../modules/activity/library-values.ts';
import { bindPreSubmitRevisionWitness } from '../../../modules/activity/pre-submit-revision.ts';
import { posttestIssuanceType } from '../../../modules/activity/views/retention-posttest.ts';
import { includesBankReferences } from '../../../modules/activity/workbook-bank.ts';
import { recordWorkbookCorrection } from '../../../modules/activity/workbook-correction.ts';
import * as ops from '../../../modules/activity/workbook-operations.ts';
import { recordWorkbookPresentationCommand } from '../../../modules/activity/workbook-presentation.ts';
import { workbookPaperType, workbookQuestionsView, type WorkbookAttemptView, type WorkbookDetail, type WorkbookPaper, type WorkbookSummary } from '../../../modules/activity/views/workbook-values.ts';
import { projectWorkbookReview, readWorkbookAttempts, readWorkbookSummaries, type ReviewEntry } from '../../../modules/activity/workbook-views.ts';
import { captureSourceCommand } from '../../../modules/capture/source.ts';
import { formatQuestionPromptWithSharedMaterials } from '../../../modules/content/views/asset-contract.ts';
import * as hc from '../core/index.ts';
import { readCurrentQuestionVerification } from '../knowledge/iqdb-verification.ts';
import { workbookPartEdges } from '../knowledge/question-projection.ts';
import { isPracticeWorkbook, sealedPracticePaper, submitWithPracticeCustody } from './sealed-practice.ts';
import { manifestValid } from './shared.ts';
import { loadPaperHintsAndTakeaways } from './takeaway.ts';
import { frozenSubmission, openWorkbookAssessment, prepareWorkbookRelease, readWorkbookAssessment, type WorkbookAssessmentReadAccess } from './workbook-assessment.ts';
import { historicalWorkbookMount, openWorkbookContext, type WorkbookContextAuthority, type WorkbookQuestionWithContext } from './workbook-context.ts';
import { readWorkbookPreSubmitPitfalls, verifyWorkbookPreSubmitRevision, type WorkbookPreSubmitAuthority, type WorkbookPreSubmitReadOptions } from './workbook-pre-submit.ts';

const checks: ops.WorkbookErrorChecks = {
  fail: (status, message) => { throw new hc.RequestError(status, message); },
  isRequestError: error => error instanceof hc.RequestError, isReadDenied: k.isFactReadDenied, isLifecycleError: error => error instanceof k.LifecycleError,
};
const factIdOf = (value: unknown, message: string) => ops.workbookFactIdOf(value, message, checks.fail);
const paperIdOf = (value: unknown) => factIdOf(value, '找不到这份试卷。');
const workbookUnavailable = (error: unknown) => k.isFactUnavailable(error) || (error instanceof hc.RequestError && [403, 404].includes(error.status));
type FormalAssessmentView = Awaited<ReturnType<typeof readWorkbookAssessment>>;
type WorkbookDetailWithAssessment = Omit<WorkbookDetail, 'attempts'> & {
  assessmentReleaseRef?: FormalAssessmentView['releaseRef'];
  attempts: (WorkbookAttemptView & { rev: number; formalAssessment?: FormalAssessmentView; paperRev?: number; examTimeValue?: ExamTimeValueView; questions: WorkbookQuestionWithContext[] })[];
};
let sharedPacingHost: PythonDeriverHost | undefined;

export function openWorkbook(db: k.Db, activity: LoadedModule, {
  capture, assessment = openWorkbookAssessment(db), onResearchFactsChanged, context = {}, preSubmit, pythonHost,
}: {
  capture?: LoadedModule; context?: WorkbookContextAuthority; preSubmit?: WorkbookPreSubmitAuthority;
  pythonHost?: PythonDeriverHost; assessment?: ReturnType<typeof openWorkbookAssessment>; onResearchFactsChanged?: k.CommandHooks['onFactsChanged'];
} = {}) {
  const host = hc.studioHost(db);
  const objects = hc.openIntakeObjects(db);
  const hooks = hc.createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      await assessment.afterFactsChanged(tx, tick, changes);
      await onResearchFactsChanged?.(tx, tick, changes);
    },
  });
  const handle = host.boundHandler([activity], hooks);
  const capsules = openWorkbookContext(db, activity, hooks, context);
  const boundActivity = (tx: k.DbTransaction, withQuestionSlot = false) =>
    host.boundHandler([activity], hooks, tx, withQuestionSlot ? { bindCommandRead: (inner, _, base) => ({ ...base, slot: readCurrentQuestionVerification(inner) }) } : undefined);
  const readPaperSnapshot = (tx: k.ReadTransaction, id: k.FactId) =>
    ops.readWorkbookPaperSnapshot({ id, factType: target => factType(tx, target), assertUnburnedFact: ids => assertUnburned(tx, 'fact', ids), sealedPracticePaper: target => sealedPracticePaper(tx, target), read: () => hc.storageRead(tx), checks });
  const readPaper = async (tx: k.ReadTransaction, id: k.FactId) => (await readPaperSnapshot(tx, id)).paper;
  const readPaperOrNull = async (tx: k.ReadTransaction, id: k.FactId): Promise<WorkbookPaper | null> => (await factType(tx, id)) === workbookPaperType ? readPaper(tx, id) : null;
  const readAttemptOrNull = (tx: k.ReadTransaction, id: k.FactId) => ops.readWorkbookAttemptOrNull({ id, factType: target => factType(tx, target), read: () => hc.storageRead(tx), checks });
  const sourceView = (read: k.ReadContext, id: string) => ops.readWorkbookSourceView(read, id, k.isFactUnavailable);
  const txBase = (tx: k.DbTransaction) => ({
    stableId: hc.stableId, checks, unavailable: k.isFactUnavailable, locked: <T>(run: () => Promise<T>) => run(), read: () => hc.storageRead(tx),
    assertUnburned: (kind: 'fact' | 'command', ids: readonly string[]) => assertUnburned(tx, kind, ids), assertUnburnedFact: (ids: readonly string[]) => assertUnburned(tx, 'fact', ids),
    assertDeletionWatermark: (wm: string) => assertDeletionWatermark(tx, wm), readRecordedCommand: (cid: k.CommandId) => readRecordedCommand(tx, cid),
    readPaperSnapshot: (pid: k.FactId) => readPaperSnapshot(tx, pid), readPaper: (pid: k.FactId) => readPaper(tx, pid), readAttemptOrNull: (aid: k.FactId) => readAttemptOrNull(tx, aid),
  });
  const saveBank = (tx: k.DbTransaction, input: unknown) => ops.runWorkbookBankSave({
    ...txBase(tx), partEdges: ids => workbookPartEdges(tx, ids), input, deletionWatermark: hc.submittedWatermark(input),
    now: new Date().toISOString(), saveCommand: request => boundActivity(tx, true)({ purpose: storagePurpose, ...request }),
  });
  const formalAssessment = async (tx: k.ReadTransaction, paper: WorkbookPaper, ref: { id: k.FactId; rev: k.Revision }) => {
    if (!paper.assessmentRelease) return;
    const view = await readWorkbookAssessment(tx, paper.assessmentRelease, ref);
    return { view, result: 'result' in view ? view.result : undefined };
  };
  const readAssessmentFor = (tx: k.ReadTransaction, access?: Pick<WorkbookAssessmentReadAccess, 'purpose' | 'maySend'>) =>
    (release: Parameters<typeof readWorkbookAssessment>[1], attemptRef: Parameters<typeof readWorkbookAssessment>[2], epochs?: { releaseEpoch?: string; submissionEpoch?: string }) =>
      readWorkbookAssessment(tx, release, attemptRef, { ...epochs, ...(access?.purpose ? { purpose: access.purpose } : {}), ...(access?.maySend ? { maySend: access.maySend } : {}) });
  async function deriveExamTimeValue(bundle: AuthorizedExamTimeValueBundle, maySend?: (fact: k.FactSnapshot) => boolean): Promise<ExamTimeValueView> {
    const fallback = unknownExamTimeValue(bundle.paperRef, bundle.attemptRef);
    const derived = await (pythonHost ?? (sharedPacingHost ??= createPythonDeriverHost())).derive(examTimeValueMethod, bundle.request);
    if (derived.kind !== 'ok' || derived.outcome.kind !== 'value') return fallback;
    const valid = await host.snapshot(tx => verifyWorkbookExamTimeValueBundle(tx, bundle, readAssessmentFor(tx, { purpose: bundle.purpose, ...(maySend ? { maySend } : {}) }), maySend));
    return valid ? projectWorkbookExamTimeValue({ paperRef: bundle.paperRef, attemptRef: bundle.attemptRef, attempt: bundle.attempt, rawResult: derived.outcome.value }) : fallback;
  }
  async function get(id: string): Promise<WorkbookDetailWithAssessment> {
    const paperId = paperIdOf(id);
    const gathered = await host.snapshot(async tx => {
      if ((await factType(tx, paperId)) === posttestIssuanceType) {
        try { return { issued: (await capsules.issued(tx, paperId)) as WorkbookDetailWithAssessment }; }
        catch (error) { ops.mapWorkbookReadFailure(error, '找不到已发放的后测。', '后测当前不可读取。', checks); }
      }
      const read = hc.storageRead(tx);
      const base = await ops.loadWorkbookDetail({
        paperId, snapshot: await readPaperSnapshot(tx, paperId), sealedPractice: await isPracticeWorkbook(tx, paperId), read, unavailable: k.isFactUnavailable,
        sourceView: mid => sourceView(read, mid), assessments: await allAssessments(tx, paperId), attempts: await readWorkbookAttempts(tx, read, k.isFactUnavailable, paperId),
        correctionIds: () => ops.listWorkbookCorrectionIds(tx, paperId), historicalMount: fact => historicalWorkbookMount(tx, paperId, fact, read),
        projectQuestions: capsules.questions(tx), formalAssessment: (frozen, ref) => formalAssessment(tx, frozen, ref),
      }) as WorkbookDetailWithAssessment;
      const hints = await loadPaperHintsAndTakeaways(tx, paperId, base.questions);
      const detail = {
        ...base, ...(Object.keys(hints.l0Sources).length ? { l0Sources: hints.l0Sources } : {}), ...(Object.keys(hints.hintLadders).length ? { hintLadders: hints.hintLadders } : {}),
        ...(!base.sealedPractice && base.attempts.length > 0 && Object.keys(hints.masterFirst30s).length ? { masterFirst30s: hints.masterFirst30s } : {}),
      } as WorkbookDetailWithAssessment;
      const bundles = new Map<string, AuthorizedExamTimeValueBundle>();
      if (!detail.sealedPractice) {
        const readAssess = readAssessmentFor(tx);
        for (const attempt of detail.attempts) {
          const bundle = attempt.paperRev === undefined ? null : await openWorkbookExamTimeValueBundle(tx, paperId, k.factId(attempt.id), readAssess);
          if (bundle) bundles.set(attempt.id, bundle);
        }
      }
      return { detail, bundles };
    });
    if ('issued' in gathered) return gathered.issued;
    if (gathered.detail.sealedPractice) return gathered.detail;
    const resolved = new Map<string, ExamTimeValueView>();
    for (const [attemptId, bundle] of gathered.bundles) resolved.set(attemptId, await deriveExamTimeValue(bundle));
    return {
      ...gathered.detail,
      attempts: gathered.detail.attempts.map(attempt => attempt.paperRev === undefined ? attempt : { ...attempt, examTimeValue: resolved.get(attempt.id) ?? unknownExamTimeValue({ id: paperId, rev: attempt.paperRev as k.Revision }, { id: k.factId(attempt.id), rev: attempt.rev as k.Revision }) }),
    };
  }
  return {
    get, readPaperSnapshot,
    correct: (paperId: string, attemptId: string, input: Record<string, unknown>, deletionWatermark: string) =>
      host.lockedTx(tx => ops.runWorkbookCorrection({
        ...txBase(tx), paperId, attemptId, input, deletionWatermark,
        hasHistoricalMount: async (pid, orig, read) => Boolean(await historicalWorkbookMount(tx, pid, orig, read)),
        formalResult: async (paper, ref) => (await formalAssessment(tx, paper, ref))?.result,
        gradesForAttempt: async (pid, aid) => (await allAssessments(tx, pid)).get(aid) ?? [],
        correctionIds: (pid, aid) => ops.listWorkbookCorrectionIds(tx, pid, aid),
        recordCorrection: (id, data) => boundActivity(tx)({ purpose: storagePurpose, deletionWatermark, id: k.commandId(id), type: recordWorkbookCorrection, input: { id, data } }),
      })),
    issueBank: (tx: k.DbTransaction, input: { requestId: string; questionRefs: readonly { id: k.FactId; rev: k.Revision }[]; deletionWatermark?: string }) =>
      saveBank(tx, { requestId: input.requestId, title: '题库练习', deletionWatermark: input.deletionWatermark ?? '0', questions: input.questionRefs.map(sourceQuestionRef => ({ sourceQuestionRef })) } satisfies k.Json),
    list: (): Promise<WorkbookSummary[]> => host.snapshot(async tx => {
      const read = hc.storageRead(tx);
      return readWorkbookSummaries(await ops.listWorkbookPaperIds(tx), await readWorkbookAttempts(tx, read, k.isFactUnavailable), id => readPaper(tx, id), id => sourceView(read, id), workbookUnavailable);
    }),
    preSubmitPitfalls: (id: string, options: WorkbookPreSubmitReadOptions = {}) => host.snapshot(tx => readWorkbookPreSubmitPitfalls(tx, paperIdOf(id), { ...preSubmit, ...options })),
    async examTimeValue(paperValue: string, attemptValue: string, access: WorkbookExamTimeValueAccess = {}): Promise<ExamTimeValueView> {
      const paperId = paperIdOf(paperValue);
      const attemptId = factIdOf(attemptValue, '找不到这次作答。');
      const opened = await host.snapshot(async tx => {
        const bundle = await openWorkbookExamTimeValueBundle(tx, paperId, attemptId, readAssessmentFor(tx, access), access);
        if (bundle) return { bundle };
        const read = hc.storageRead(tx);
        const [paper, attempt] = await Promise.all([read.fact(paperId, { mode: 'following' }).catch(() => undefined), read.fact(attemptId, { mode: 'following' }).catch(() => undefined)]);
        return { paperRef: { id: paperId, rev: (paper?.ref.rev ?? 1) as k.Revision }, attemptRef: { id: attemptId, rev: (attempt?.ref.rev ?? 1) as k.Revision } };
      });
      return 'bundle' in opened ? deriveExamTimeValue(opened.bundle!, access.maySend) : unknownExamTimeValue(opened.paperRef, opened.attemptRef);
    },
    readingLabels: (id: string, query: URLSearchParams, signal: AbortSignal) => capsules.labels(paperIdOf(id), query, signal),
    readingContext: (id: string, input: Record<string, unknown>, signal: AbortSignal) => capsules.event(paperIdOf(id), input, signal),
    sheet: (id: string) => host.snapshot(async tx => {
      const { paper, revision } = await readPaperSnapshot(tx, paperIdOf(id));
      return { revision, title: paper.title, questions: workbookQuestionsView(paper) };
    }),
    recordPresentation: (id: string, input: unknown) => host.lockedTx(tx => ops.runWorkbookPresentation({
      ...txBase(tx), id, input, record: async (key: k.CommandId, data: k.Json) => { await boundActivity(tx)({ purpose: storagePurpose, id: key, type: recordWorkbookPresentationCommand, input: { id: key, data } }); },
    })),
    review: (): Promise<ReviewEntry[]> => host.snapshot(async tx => projectWorkbookReview(
      await readWorkbookAttempts(tx, hc.storageRead(tx), k.isFactUnavailable), await allAssessments(tx),
      pid => readPaperOrNull(tx, k.factId(pid)).then(Boolean, error => workbookUnavailable(error) ? false : Promise.reject(error)),
      (paper, ref) => formalAssessment(tx, paper, ref).then(found => found?.result),
    )),
    async save(input: unknown): Promise<WorkbookDetailWithAssessment> {
      if (includesBankReferences(input)) return get((await host.lockedTx(tx => saveBank(tx, input))).id);
      return get(await ops.runWorkbookSavePaper({
        input, now: new Date().toISOString(), stableId: hc.stableId, prepareRelease: prepareWorkbookRelease, checks,
        readPaperOrNull: pid => host.snapshot(tx => readPaperOrNull(tx, pid)), sourceAvailable: mid => host.snapshot(async tx => (await sourceView(hc.storageRead(tx), mid)).available),
        saveCommand: async request => { await handle({ purpose: storagePurpose, ...request }); },
      }));
    },
    uploadAttachment(paperValue: string, input: Parameters<typeof ops.runWorkbookAttachmentUpload<Buffer>>[0]['input']) {
      if (!capture) checks.fail(500, '原件存储模块未启用。');
      return host.lockedTx(tx => ops.runWorkbookAttachmentUpload({
        ...txBase(tx), paperValue, input, captureCommandType: captureSourceCommand, generatedRequestId: newUlid(), sha256: b => hc.digest(b),
        parseWatermark: hc.submittedWatermark, readDeletionWatermark: () => readDeletionWatermark(tx),
        withOriginal: (originalId, bytes, original, run) => objects.withOriginal(originalId, bytes, original, (_, install) => run(install)),
        captureSource: req => host.boundHandler([capture!], hc.createStudioCommandHooks(), tx)({ purpose: storagePurpose, type: captureSourceCommand, ...req }),
      }));
    },
    async submit(id: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const prepared = ops.prepareWorkbookSubmit(id, input, new Date().toISOString(), hc.stableId, checks);
      await host.lockedTx(tx => ops.runWorkbookSubmitTransaction({
        ...txBase(tx), prepared, deletionWatermark: hc.submittedWatermark(input), isPracticeWorkbook: pid => isPracticeWorkbook(tx, pid),
        hasOnceAttachmentReuse: (attemptId, onceIds) => ops.hasWorkbookOnceAttachmentReuse(tx, attemptId, onceIds), checkFrozenSubmission: frozenSubmission,
        submitCommand: async (pending, request) => {
          if (pending) await submitWithPracticeCustody(host.boundDb(tx), activity, hooks, prepared.paperId, { ...request, input: request.input as k.Json, learner: hc.studioLearner });
          else await host.boundHandler([activity], hooks, tx, { bindCommandRead: (inner, _, base) => bindPreSubmitRevisionWitness(base, { verify: check => verifyWorkbookPreSubmitRevision(inner, check, preSubmit) }) })({ ...request, input: request.input as k.Json });
        },
      }));
      return get(prepared.paperId);
    },
    async assess(paperValue: string, attemptValue: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const { paperId, attemptId, request } = ops.parseWorkbookAssessmentParams(paperValue, attemptValue, input, checks);
      const selected = await host.snapshot(async tx => {
        const chosen = await ops.selectWorkbookRubricAssessment({
          paperId, attemptId, questionId: request.questionId, stableId: hc.stableId, fail: checks.fail, readPaper: pid => readPaper(tx, pid),
          readAttemptOrNull: aid => readAttemptOrNull(tx, aid), read: () => hc.storageRead(tx), unavailable: k.isFactUnavailable, allAssessments: (pid, aid) => allAssessments(tx, pid, aid),
        });
        return { ...chosen, manifest: k.parseManifest({ version: 1, learner: tx.learner, purpose: storagePurpose, gatherTick: await k.readLearnerClock(tx), inputs: chosen.manifestInputs }) };
      });
      const settings = await hc.loadSettings('assessment');
      ops.validateWorkbookRubricRoute({ request, inputRoute: (input as Record<string, unknown>).route, settings, routeMatches: route => hc.routeMatchesInput(route, settings), fail: checks.fail });
      const prior = selected.existing;
      if (prior && (prior.verdict !== 'pending' || prior.requestId === request.requestId)) return get(paperId);
      const generation = prior?.id ?? hc.stableId('rubric-input', JSON.stringify(selected.manifest.inputs), request.providerBaseUrl, request.publicSearchQuery ?? '');
      const runAssessmentEffect: NonNullable<Parameters<typeof assessWithAgent>[1]['runEffect']> = async (step, invoke) => {
        const desc = ops.buildWorkbookRubricEffectInput({ attemptId, paperId, question: selected.question, request, baseUrl: settings.baseUrl, step, generation });
        const authorize = async (tx: k.DbTransaction) => {
          const current = await hc.loadSettings('assessment');
          ops.validateWorkbookRubricPreSend({ sameProvider: hc.sameActiveProvider(settings, current), sameApiKey: current.apiKey === settings.apiKey, isSearchStep: step.provider === 'tool:exa_search', allowSearch: current.allowSearch, sameExaKey: current.exaApiKey === settings.exaApiKey, manifestValid: await manifestValid(tx, selected.manifest), fail: checks.fail });
        };
        const effect = await runEffect(
          db, { learner: hc.studioLearner, ownerKind: 'session', ownerId: attemptId, ...desc },
          (id, checkDispatch) => {
            const dispatch: TeachingDispatch = send => hc.dispatchLockedEffect(db, hc.studioLearner, checkDispatch, authorize, send, started => started);
            return step.provider.startsWith('tool:') ? dispatch(() => invoke(id)) : invoke(id, dispatch);
          }, authorize, selected.independent && !request.publicSearchQuery ? { manifest: selected.manifest } : undefined,
        );
        return ops.unwrapWorkbookRubricEffect(effect) as Awaited<ReturnType<typeof invoke>>;
      };
      const result = await assessWithAgent(
        { question: formatQuestionPromptWithSharedMaterials(selected.question), answer: selected.answer, rubric: String(selected.question.rubric) },
        { provider: settings, runEffect: runAssessmentEffect, requireDispatch: true, allowSearch: settings.allowSearch, exaApiKey: settings.exaApiKey, ...(request.publicSearchQuery ? { publicSearchQuery: request.publicSearchQuery } : {}) },
      ).then(ops.resolveWorkbookRubricResult, error => ops.classifyWorkbookRubricError(error, { ...checks, isTeachingError: err => err instanceof TeachingError }));
      const publication = ops.buildWorkbookRubricPublication({ attemptId, paperId, assessmentId: selected.assessmentId, generation, question: selected.question, request, result, assessedAt: new Date().toISOString(), priorId: prior?.id, stableId: hc.stableId, route: { providerBaseUrl: settings.baseUrl, requestedModel: settings.model, providerProtocol: settings.protocol, providerId: settings.activeProviderId } });
      await host.lockedTx(async tx => {
        if (!(await manifestValid(tx, selected.manifest))) checks.fail(409, '本次批改依据已经变化。');
        if ((await allAssessments(tx, paperId, selected.assessmentId)).get(attemptId)?.[0]?.id !== prior?.id) return;
        await tx.withLearnerWrite(tick => k.storeSettledValue(tx, tick, { ...publication, manifest: selected.manifest }, hooks));
      });
      return get(paperId);
    },
  };
}
