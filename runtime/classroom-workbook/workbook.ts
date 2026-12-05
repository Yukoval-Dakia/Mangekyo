import { workbookPartEdges } from '../knowledge/question-projection.ts';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { TeachingDispatch } from '../../executors/teaching/index.ts';
import { dispatchLockedEffect } from '../host-core/http-kit.ts';
import { assessWithAgent } from '../../executors/teaching/skills/assessment-skill.ts';
import { readFactType as factType } from '../../kernel/src/commands/fact-collection.ts';
import { readRecordedCommand } from '../../kernel/src/commands/handle.ts';
import {
  commandId, factId, isFactReadDenied, isFactUnavailable, LifecycleError, parseManifest,
  readLearnerClock, revalidateManifest, storeSettledValue,
  type CommandHooks, type CommandId, type CommandRequest, type Db, type DbTransaction,
  type FactId, type FactSnapshot, type Json, type ReadContext, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned, deletionWatermark as readDeletionWatermark } from '../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { newUlid } from '../../kernel/src/work/identity.ts';
import { runEffect } from '../../kernel/src/work/index.ts';
import { examTimeValueMethod, projectWorkbookExamTimeValue, unknownExamTimeValue, type ExamTimeValueView } from '../../modules/activity/exam-time-value.ts';
import {
  allAssessments, openWorkbookExamTimeValueBundle, verifyWorkbookExamTimeValueBundle,
  type AuthorizedExamTimeValueBundle, type WorkbookExamTimeValueAccess,
} from '../../modules/activity/learning-attempt-read.ts';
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
import { loadPaperHintsAndTakeaways } from './takeaway.ts';
import {
  workbookPaperType, workbookQuestionsView, type WorkbookAttemptView, type WorkbookDetail,
  type WorkbookPaper, type WorkbookSummary,
} from '../../modules/activity/workbook-values.ts';
import { projectWorkbookReview, readWorkbookAttempts, readWorkbookSummaries, type ReviewEntry } from '../../modules/activity/workbook-views.ts';
import { submittedWatermark } from '../../modules/capture/request.ts';
import { captureSourceCommand } from '../../modules/capture/source.ts';
import { formatQuestionPromptWithSharedMaterials } from '../../modules/content/asset.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { routeMatchesInput, sameActiveProvider } from '../host-core/harness.ts';
import { stableId, storageRead, studioHost, studioLearner } from '../host-core/identity.ts';
import { digest, openIntakeObjects } from '../host-core/intake-objects.ts';
import { loadSettings } from '../host-core/settings.ts';
import { readCurrentQuestionVerification } from '../knowledge/iqdb-verification.ts';
import { isPracticeWorkbook, sealedPracticePaper, submitWithPracticeCustody } from './sealed-practice.ts';
import {
  frozenSubmission, openWorkbookAssessment, prepareWorkbookRelease, readWorkbookAssessment,
  type WorkbookAssessmentReadAccess,
} from './workbook-assessment.ts';
import {
  historicalWorkbookMount, openWorkbookContext,
  type WorkbookContextAuthority, type WorkbookQuestionWithContext,
} from './workbook-context.ts';
import {
  readWorkbookPreSubmitPitfalls, verifyWorkbookPreSubmitRevision,
  type WorkbookPreSubmitAuthority, type WorkbookPreSubmitReadOptions,
} from './workbook-pre-submit.ts';

const checks: WorkbookErrorChecks = {
  fail: (status, message) => { throw new RequestError(status, message); },
  isRequestError: error => error instanceof RequestError,
  isReadDenied: isFactReadDenied,
  isLifecycleError: error => error instanceof LifecycleError,
};
const factIdOf = (value: unknown, message: string) => workbookFactIdOf(value, message, checks.fail);
const paperIdOf = (value: unknown) => factIdOf(value, '找不到这份试卷。');
const workbookUnavailable = (error: unknown) =>
  isFactUnavailable(error) || (error instanceof RequestError && [403, 404].includes(error.status));

type FormalAssessmentView = Awaited<ReturnType<typeof readWorkbookAssessment>>;
type WorkbookDetailWithAssessment = Omit<WorkbookDetail, 'attempts'> & {
  assessmentReleaseRef?: FormalAssessmentView['releaseRef'];
  attempts: (WorkbookAttemptView & {
    rev: number;
    formalAssessment?: FormalAssessmentView;
    paperRev?: number;
    examTimeValue?: ExamTimeValueView;
    questions: WorkbookQuestionWithContext[];
  })[];
};

let sharedPacingHost: PythonDeriverHost | undefined;

export function openWorkbook(db: Db, activity: LoadedModule, {
  capture, assessment = openWorkbookAssessment(db), onResearchFactsChanged, context = {}, preSubmit, pythonHost,
}: {
  capture?: LoadedModule;
  context?: WorkbookContextAuthority;
  preSubmit?: WorkbookPreSubmitAuthority;
  pythonHost?: PythonDeriverHost;
  assessment?: ReturnType<typeof openWorkbookAssessment>;
  onResearchFactsChanged?: CommandHooks['onFactsChanged'];
} = {}) {
  const host = studioHost(db), objects = openIntakeObjects(db);
  const hooks = createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      await assessment.afterFactsChanged(tx, tick, changes);
      await onResearchFactsChanged?.(tx, tick, changes);
    },
  });
  const handle = host.boundHandler([activity], hooks);
  const capsules = openWorkbookContext(db, activity, hooks, context);
  const boundActivity = (tx: DbTransaction, withQuestionSlot = false) =>
    host.boundHandler([activity], hooks, tx,
      withQuestionSlot ? { bindCommandRead: (inner, _, base) => ({ ...base, slot: readCurrentQuestionVerification(inner) }) } : undefined);

  const readPaperSnapshot = (tx: ReadTransaction, id: FactId) => readWorkbookPaperSnapshot({
    id,
    factType: target => factType(tx, target),
    assertUnburnedFact: ids => assertUnburned(tx, 'fact', ids),
    sealedPracticePaper: target => sealedPracticePaper(tx, target),
    read: () => storageRead(tx),
    checks,
  });
  const readPaper = async (tx: ReadTransaction, id: FactId) => (await readPaperSnapshot(tx, id)).paper;
  const readPaperOrNull = async (tx: ReadTransaction, id: FactId): Promise<WorkbookPaper | null> =>
    (await factType(tx, id)) === workbookPaperType ? readPaper(tx, id) : null;
  const readAttemptOrNull = (tx: ReadTransaction, id: FactId) =>
    readWorkbookAttemptOrNull({ id, factType: target => factType(tx, target), read: () => storageRead(tx), checks });
  const sourceView = (read: ReadContext, id: string) => readWorkbookSourceView(read, id, isFactUnavailable);

  const saveBank = (tx: DbTransaction, input: unknown) => {
    const bound = boundActivity(tx, true);
    return runWorkbookBankSave({
      partEdges: ids => workbookPartEdges(tx, ids),
      input,
      deletionWatermark: submittedWatermark(input),
      now: new Date().toISOString(),
      stableId,
      assertUnburnedFact: ids => assertUnburned(tx, 'fact', ids),
      readRecordedCommand: id => readRecordedCommand(tx, id),
      saveCommand: request => bound({ purpose: storagePurpose, ...request }),
      readPaper: id => readPaper(tx, id),
      checks,
    });
  };

  const formalAssessment = async (tx: ReadTransaction, paper: WorkbookPaper, ref: { id: FactId; rev: Revision }) => {
    if (!paper.assessmentRelease) return;
    const view = await readWorkbookAssessment(tx, paper.assessmentRelease, ref);
    return { view, result: 'result' in view ? view.result : undefined };
  };

  async function deriveExamTimeValue(bundle: AuthorizedExamTimeValueBundle, maySend?: (fact: FactSnapshot) => boolean): Promise<ExamTimeValueView> {
    const fallback = unknownExamTimeValue(bundle.paperRef, bundle.attemptRef);
    const derived = await (pythonHost ?? (sharedPacingHost ??= createPythonDeriverHost())).derive(examTimeValueMethod, bundle.request);
    if (derived.kind !== 'ok' || derived.outcome.kind !== 'value') return fallback;
    const valid = await host.snapshot(tx =>
      verifyWorkbookExamTimeValueBundle(
        tx,
        bundle,
        (release, attemptRef, epochs) => readWorkbookAssessment(tx, release, attemptRef, {
          ...epochs,
          purpose: bundle.purpose,
          ...(maySend ? { maySend } : {}),
        }),
        maySend,
      ),
    );
    return valid
      ? projectWorkbookExamTimeValue({
          paperRef: bundle.paperRef,
          attemptRef: bundle.attemptRef,
          attempt: bundle.attempt,
          rawResult: derived.outcome.value,
        })
      : fallback;
  }

  async function get(id: string): Promise<WorkbookDetailWithAssessment> {
    const paperId = paperIdOf(id);
    const gathered = await host.snapshot(async tx => {
      if ((await factType(tx, paperId)) === posttestIssuanceType) {
        try {
          return { issued: (await capsules.issued(tx, paperId)) as WorkbookDetailWithAssessment };
        } catch (error) {
          mapWorkbookReadFailure(error, '找不到已发放的后测。', '后测当前不可读取。', checks);
        }
      }
      const snapshot = await readPaperSnapshot(tx, paperId);
      const read = storageRead(tx);
      const detail = await loadWorkbookDetail({
        paperId,
        snapshot,
        sealedPractice: await isPracticeWorkbook(tx, paperId),
        read,
        unavailable: isFactUnavailable,
        sourceView: materialId => sourceView(read, materialId),
        assessments: await allAssessments(tx, paperId),
        attempts: await readWorkbookAttempts(tx, read, isFactUnavailable, paperId),
        correctionIds: () => listWorkbookCorrectionIds(tx, paperId),
        historicalMount: fact => historicalWorkbookMount(tx, paperId, fact, read),
        projectQuestions: capsules.questions(tx),
        formalAssessment: (frozen, ref) => formalAssessment(tx, frozen, ref),
      }) as WorkbookDetailWithAssessment;
      const extraHints = await loadPaperHintsAndTakeaways(tx, paperId, detail.questions);
      const detailWithHints = {
        ...detail,
        ...(Object.keys(extraHints.l0Sources).length ? { l0Sources: extraHints.l0Sources } : {}),
        ...(Object.keys(extraHints.hintLadders).length ? { hintLadders: extraHints.hintLadders } : {}),
        ...(!detail.sealedPractice && detail.attempts.length > 0 && Object.keys(extraHints.masterFirst30s).length ? { masterFirst30s: extraHints.masterFirst30s } : {}),
      } as WorkbookDetailWithAssessment;
      const bundles = new Map<string, AuthorizedExamTimeValueBundle>();
      if (!detailWithHints.sealedPractice) {
        for (const attempt of detailWithHints.attempts) {
          if (attempt.paperRev !== undefined) {
            const bundle = await openWorkbookExamTimeValueBundle(tx, paperId, factId(attempt.id), (release, attemptRef, epochs) =>
              readWorkbookAssessment(tx, release, attemptRef, epochs),
            );
            if (bundle) bundles.set(attempt.id, bundle);
          }
        }
      }
      return { detail: detailWithHints, bundles };
    });
    if ('issued' in gathered) return gathered.issued;
    if (gathered.detail.sealedPractice) return gathered.detail;
    const resolved = new Map<string, ExamTimeValueView>();
    for (const [attemptId, bundle] of gathered.bundles) {
      resolved.set(attemptId, await deriveExamTimeValue(bundle));
    }
    return {
      ...gathered.detail,
      attempts: gathered.detail.attempts.map(attempt =>
        attempt.paperRev === undefined
          ? attempt
          : {
              ...attempt,
              examTimeValue:
                resolved.get(attempt.id) ??
                unknownExamTimeValue(
                  { id: paperId, rev: attempt.paperRev as Revision },
                  { id: factId(attempt.id), rev: attempt.rev as Revision },
                ),
            },
      ),
    };
  }

  return {
    get,
    readPaperSnapshot,
    correct: (paperId: string, attemptId: string, input: Record<string, unknown>, deletionWatermark: string) =>
      host.lockedTx(tx =>
        runWorkbookCorrection({
          paperId,
          attemptId,
          input,
          deletionWatermark,
          stableId,
          unavailable: isFactUnavailable,
          locked: run => run(),
          assertDeletionWatermark: wm => assertDeletionWatermark(tx, wm),
          read: () => storageRead(tx),
          hasHistoricalMount: async (pid, orig, read) => Boolean(await historicalWorkbookMount(tx, pid, orig, read)),
          formalResult: async (paper, ref) => (await formalAssessment(tx, paper, ref))?.result,
          gradesForAttempt: async (pid, aid) => (await allAssessments(tx, pid)).get(aid) ?? [],
          correctionIds: (pid, aid) => listWorkbookCorrectionIds(tx, pid, aid),
          recordCorrection: (id, data) =>
            boundActivity(tx)({
              purpose: storagePurpose,
              deletionWatermark,
              id: commandId(id),
              type: recordWorkbookCorrection,
              input: { id, data },
            }),
          checks,
        }),
      ),
    issueBank: (
      tx: DbTransaction,
      input: { requestId: string; questionRefs: readonly { id: FactId; rev: Revision }[]; deletionWatermark?: string },
    ) =>
      saveBank(tx, {
        requestId: input.requestId,
        title: '题库练习',
        deletionWatermark: input.deletionWatermark ?? '0',
        questions: input.questionRefs.map(sourceQuestionRef => ({ sourceQuestionRef })),
      } satisfies Json),
    list: (): Promise<WorkbookSummary[]> =>
      host.snapshot(async tx => {
        const read = storageRead(tx);
        return readWorkbookSummaries(
          await listWorkbookPaperIds(tx),
          await readWorkbookAttempts(tx, read, isFactUnavailable),
          id => readPaper(tx, id),
          id => sourceView(read, id),
          workbookUnavailable,
        );
      }),
    preSubmitPitfalls: (id: string, options: WorkbookPreSubmitReadOptions = {}) =>
      host.snapshot(tx => readWorkbookPreSubmitPitfalls(tx, paperIdOf(id), { ...preSubmit, ...options })),
    async examTimeValue(paperValue: string, attemptValue: string, access: WorkbookExamTimeValueAccess = {}): Promise<ExamTimeValueView> {
      const paperId = paperIdOf(paperValue);
      const attemptId = factIdOf(attemptValue, '找不到这次作答。');
      const opened = await host.snapshot(async tx => {
        const bundle = await openWorkbookExamTimeValueBundle(
          tx,
          paperId,
          attemptId,
          (release, attemptRef, epochs) => readWorkbookAssessment(tx, release, attemptRef, {
            ...epochs,
            ...(access.purpose ? { purpose: access.purpose } : {}),
            ...(access.maySend ? { maySend: access.maySend } : {}),
          } satisfies WorkbookAssessmentReadAccess),
          access,
        );
        if (bundle) return { bundle };
        const read = storageRead(tx);
        const paper = await read.fact(paperId, { mode: 'following' }).catch(() => undefined);
        const attempt = await read.fact(attemptId, { mode: 'following' }).catch(() => undefined);
        return {
          paperRef: { id: paperId, rev: (paper?.ref.rev ?? 1) as Revision },
          attemptRef: { id: attemptId, rev: (attempt?.ref.rev ?? 1) as Revision },
        };
      });
      return 'bundle' in opened
        ? deriveExamTimeValue(opened.bundle!, access.maySend)
        : unknownExamTimeValue(opened.paperRef, opened.attemptRef);
    },
    readingLabels: (id: string, query: URLSearchParams, signal: AbortSignal) => capsules.labels(paperIdOf(id), query, signal),
    readingContext: (id: string, input: Record<string, unknown>, signal: AbortSignal) => capsules.event(paperIdOf(id), input, signal),
    sheet: (id: string) =>
      host.snapshot(async tx => {
        const { paper, revision } = await readPaperSnapshot(tx, paperIdOf(id));
        return { revision, title: paper.title, questions: workbookQuestionsView(paper) };
      }),
    recordPresentation: (id: string, input: unknown) =>
      host.lockedTx(tx =>
        runWorkbookPresentation({
          id,
          input,
          stableId,
          locked: run => run(),
          read: () => storageRead(tx),
          record: async (key: CommandId, data: Json) => {
            await boundActivity(tx)({
              purpose: storagePurpose,
              id: key,
              type: recordWorkbookPresentationCommand,
              input: { id: key, data },
            });
          },
          checks,
        }),
      ),
    review: (): Promise<ReviewEntry[]> =>
      host.snapshot(async tx =>
        projectWorkbookReview(
          await readWorkbookAttempts(tx, storageRead(tx), isFactUnavailable),
          await allAssessments(tx),
          async pid => {
            try {
              return Boolean(await readPaperOrNull(tx, factId(pid)));
            } catch (error) {
              if (workbookUnavailable(error)) return false;
              throw error;
            }
          },
          (paper, ref) => formalAssessment(tx, paper, ref).then(found => found?.result),
        ),
      ),
    async save(input: unknown): Promise<WorkbookDetailWithAssessment> {
      if (includesBankReferences(input)) return get((await host.lockedTx(tx => saveBank(tx, input))).id);
      return get(
        await runWorkbookSavePaper({
          input,
          now: new Date().toISOString(),
          stableId,
          prepareRelease: prepareWorkbookRelease,
          readPaperOrNull: pid => host.snapshot(tx => readPaperOrNull(tx, pid)),
          sourceAvailable: mid => host.snapshot(async tx => (await sourceView(storageRead(tx), mid)).available),
          saveCommand: async request => { await handle({ purpose: storagePurpose, ...request }); },
          checks,
        }),
      );
    },
    uploadAttachment(paperValue: string, input: Parameters<typeof runWorkbookAttachmentUpload<Buffer>>[0]['input']) {
      if (!capture) checks.fail(500, '原件存储模块未启用。');
      return host.lockedTx(tx =>
        runWorkbookAttachmentUpload({
          paperValue,
          input,
          captureCommandType: captureSourceCommand,
          generatedRequestId: newUlid(),
          stableId,
          sha256: b => digest(b),
          parseWatermark: submittedWatermark,
          locked: run => run(),
          withOriginal: (originalId, bytes, original, run) =>
            objects.withOriginal(originalId, bytes, original, (_, install) => run(install)),
          assertUnburned: (kind, ids) => assertUnburned(tx, kind, ids),
          assertDeletionWatermark: wm => assertDeletionWatermark(tx, wm),
          readDeletionWatermark: () => readDeletionWatermark(tx),
          readPaperSnapshot: pid => readPaperSnapshot(tx, pid),
          readRecordedCommand: cid => readRecordedCommand(tx, cid),
          read: () => storageRead(tx),
          captureSource: req => host.boundHandler([capture!], createStudioCommandHooks(), tx)({ purpose: storagePurpose, type: captureSourceCommand, ...req }),
          checks,
        }),
      );
    },
    async submit(id: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const prepared = prepareWorkbookSubmit(id, input, new Date().toISOString(), stableId, checks);
      const deletionWatermark = submittedWatermark(input);
      await host.lockedTx(tx =>
        runWorkbookSubmitTransaction({
          prepared,
          deletionWatermark,
          assertUnburned: (kind, ids) => assertUnburned(tx, kind, ids),
          assertDeletionWatermark: wm => assertDeletionWatermark(tx, wm),
          readPaperSnapshot: pid => readPaperSnapshot(tx, pid),
          isPracticeWorkbook: pid => isPracticeWorkbook(tx, pid),
          readAttemptOrNull: aid => readAttemptOrNull(tx, aid),
          readRecordedCommand: cid => readRecordedCommand(tx, cid),
          read: () => storageRead(tx),
          hasOnceAttachmentReuse: (attemptId, onceIds) => hasWorkbookOnceAttachmentReuse(tx, attemptId, onceIds),
          checkFrozenSubmission: frozenSubmission,
          submitCommand: async (pending, request) => {
            if (pending) await submitWithPracticeCustody(host.boundDb(tx), activity, hooks, prepared.paperId, { ...request, input: request.input as Json, learner: studioLearner });
            else await host.boundHandler([activity], hooks, tx, {
              bindCommandRead: (inner, _, base) => bindPreSubmitRevisionWitness(base, { verify: check => verifyWorkbookPreSubmitRevision(inner, check, preSubmit) }),
            })({ ...request, input: request.input as Json });
          },
          checks,
        }),
      );
      return get(prepared.paperId);
    },
    async assess(paperValue: string, attemptValue: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const { paperId, attemptId, request } = parseWorkbookAssessmentParams(paperValue, attemptValue, input, checks);
      const selected = await host.snapshot(async tx => {
        const chosen = await selectWorkbookRubricAssessment({
          paperId,
          attemptId,
          questionId: request.questionId,
          stableId,
          fail: checks.fail,
          readPaper: pid => readPaper(tx, pid),
          readAttemptOrNull: aid => readAttemptOrNull(tx, aid),
          read: () => storageRead(tx),
          unavailable: isFactUnavailable,
          allAssessments: (pid, aid) => allAssessments(tx, pid, aid),
        });
        return {
          ...chosen,
          manifest: parseManifest({
            version: 1,
            learner: tx.learner,
            purpose: storagePurpose,
            gatherTick: await readLearnerClock(tx),
            inputs: chosen.manifestInputs,
          }),
        };
      });
      const settings = await loadSettings('assessment');
      validateWorkbookRubricRoute({
        request,
        inputRoute: (input as Record<string, unknown>).route,
        settings,
        routeMatches: route => routeMatchesInput(route, settings),
        fail: checks.fail,
      });
      const prior = selected.existing;
      if (prior && (prior.verdict !== 'pending' || prior.requestId === request.requestId)) return get(paperId);
      const generation =
        prior?.id ??
        stableId('rubric-input', JSON.stringify(selected.manifest.inputs), request.providerBaseUrl, request.publicSearchQuery ?? '');
      const runAssessmentEffect: NonNullable<Parameters<typeof assessWithAgent>[1]['runEffect']> = async (step, invoke) => {
        const desc = buildWorkbookRubricEffectInput({
          attemptId,
          paperId,
          question: selected.question,
          request,
          baseUrl: settings.baseUrl,
          step,
          generation,
        });
        const authorize = async (tx: DbTransaction) => {
          const current = await loadSettings('assessment');
          validateWorkbookRubricPreSend({
            sameProvider: sameActiveProvider(settings, current),
            sameApiKey: current.apiKey === settings.apiKey,
            isSearchStep: step.provider === 'tool:exa_search',
            allowSearch: current.allowSearch,
            sameExaKey: current.exaApiKey === settings.exaApiKey,
            manifestValid: (await revalidateManifest(tx, selected.manifest)).kind === 'valid',
            fail: checks.fail,
          });
        };
        const effect = await runEffect(
          db,
          { learner: studioLearner, ownerKind: 'session', ownerId: attemptId, ...desc },
          (id, checkDispatch) => {
            const dispatch: TeachingDispatch = send => dispatchLockedEffect(db, studioLearner, checkDispatch, authorize, send, started => started);
            return step.provider.startsWith('tool:') ? dispatch(() => invoke(id)) : invoke(id, dispatch);
          },
          authorize,
          selected.independent && !request.publicSearchQuery ? { manifest: selected.manifest } : undefined,
        );
        return unwrapWorkbookRubricEffect(effect) as Awaited<ReturnType<typeof invoke>>;
      };
      let result;
      try {
        const raw = await assessWithAgent({
          question: formatQuestionPromptWithSharedMaterials(selected.question),
          answer: selected.answer,
          rubric: String(selected.question.rubric),
        }, {
          provider: settings,
          runEffect: runAssessmentEffect, requireDispatch: true,
          allowSearch: settings.allowSearch,
          exaApiKey: settings.exaApiKey,
          ...(request.publicSearchQuery ? { publicSearchQuery: request.publicSearchQuery } : {}),
        });
        result = resolveWorkbookRubricResult(raw);
      } catch (error) {
        result = classifyWorkbookRubricError(error, { ...checks, isTeachingError: err => err instanceof TeachingError });
      }
      const publication = buildWorkbookRubricPublication({
        attemptId,
        paperId,
        assessmentId: selected.assessmentId,
        generation,
        question: selected.question,
        request,
        result,
        assessedAt: new Date().toISOString(),
        priorId: prior?.id,
        stableId,
        route: {
          providerBaseUrl: settings.baseUrl,
          requestedModel: settings.model,
          providerProtocol: settings.protocol,
          providerId: settings.activeProviderId,
        },
      });
      await host.lockedTx(async tx => {
        if ((await revalidateManifest(tx, selected.manifest)).kind !== 'valid') checks.fail(409, '本次批改依据已经变化。');
        if ((await allAssessments(tx, paperId, selected.assessmentId)).get(attemptId)?.[0]?.id !== prior?.id) return;
        await tx.withLearnerWrite(tick => storeSettledValue(tx, tick, { ...publication, manifest: selected.manifest }, hooks));
      });
      return get(paperId);
    },
  };
}
