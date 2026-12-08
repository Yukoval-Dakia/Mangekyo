import { randomBytes } from 'node:crypto';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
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
import { readActivitySubmissionBirth } from '../../../modules/activity/evidence-read.ts';
import {
  examTimeValueMethod, projectWorkbookExamTimeValue, unknownExamTimeValue, type ExamTimeValueView,
} from '../../../modules/activity/exam-time-value.ts';
import {
  helpExposureRequest, helpExposureType, type HelpPresentation, type HelpRef,
} from '../../../modules/activity/help-exposure-values.ts';
import {
  allAssessments, openWorkbookExamTimeValueBundle, verifyWorkbookExamTimeValueBundle,
  type AuthorizedExamTimeValueBundle, type WorkbookExamTimeValueAccess,
} from '../../../modules/activity/learning-attempt-read.ts';
import { storagePurpose } from '../../../modules/activity/library-values.ts';
import {
  bindPreSubmitRevisionWitness, busWitnessOf, collectPreSubmitRuleBasis, openFrozenPreSubmitPaper, type PreSubmitRevisionCheck,
} from '../../../modules/activity/pre-submit-revision.ts';
import { formalItemErrorStage } from '../../../modules/activity/views/assessment-values.ts';
import { posttestIssuanceType } from '../../../modules/activity/views/retention-posttest.ts';
import { scoredFormalOutcome } from '../../../modules/activity/views/workbook.ts';
import type { WorkbookTraceProof } from '../../../modules/activity/workbook-backtrace-values.ts';
import { includesBankReferences, readFrozenWorkbookBank } from '../../../modules/activity/workbook-bank.ts';
import { discoverWorkbookCapsules, type CapsuleHandle } from '../../../modules/activity/workbook-capsules.ts';
import { workbookCapsuleHandles } from '../../../modules/activity/workbook-context-handles.ts';
import * as cr from '../../../modules/activity/workbook-context-read.ts';
import { recordWorkbookCorrection } from '../../../modules/activity/workbook-correction.ts';
import * as ops from '../../../modules/activity/workbook-operations.ts';
import {
  recordWorkbookPresentationCommand, workbookReadingContext, workbookReadingMount,
} from '../../../modules/activity/workbook-presentation.ts';
import * as wb from '../../../modules/activity/views/workbook-values.ts';
import {
  workbookPaperType, workbookQuestionsView, type WorkbookAttemptView, type WorkbookDetail, type WorkbookPaper, type WorkbookSummary,
} from '../../../modules/activity/views/workbook-values.ts';
import {
  projectWorkbookReview, readWorkbookAttempts, readWorkbookSummaries, type ReviewEntry,
} from '../../../modules/activity/workbook-views.ts';
import { workspaceEntryType } from '../../../modules/activity/workspace-values.ts';
import { captureSourceCommand } from '../../../modules/capture/source.ts';
import { formatQuestionPromptWithSharedMaterials } from '../../../modules/content/views/asset-contract.ts';
import { assemblePreSubmitRule, selectAuthorizedPreSubmitItems } from '../../../modules/learner/diagnosis-slice.ts';
import {
  projectPreSubmitPitfalls, type PreSubmitPitfall, type PreSubmitPitfallInput, type PreSubmitPitfallRead,
} from '../../../modules/learner/pre-submit-pitfalls.ts';
import {
  recurringErrorCluster, type RecurringErrorEvidence, type RecurringErrorItemRef, type RecurringErrorRead,
} from '../../../modules/learner/recurring-error-cluster.ts';
import * as hc from '../core/index.ts';
import { readCurrentQuestionVerification, workbookPartEdges } from '../knowledge/iqdb.ts';
import { openKnowledgeEdge, resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import {
  isWorkbookExternalSource, retentionPurpose, selectedWorkbookRead, studioWorkbookEvidence,
} from '../research/retention-posttest.ts';
import type { openRetention } from '../research/retention.ts';
import { isPracticeWorkbook, sealedPracticePaper, submitWithPracticeCustody } from './sealed-practice.ts';
import { externalScope, manifestValid, openFact, verdictFromScore } from './shared.ts';
import { loadPaperHintsAndTakeaways } from './takeaway.ts';
import {
  frozenSubmission, openWorkbookAssessment, prepareWorkbookRelease, readWorkbookAssessment, type WorkbookAssessmentReadAccess,
} from './workbook-assessment.ts';

type FactReader = Pick<k.ReadContext, 'fact'>;
export type WorkbookQuestionWithContext = wb.WorkbookQuestionView & { readingContext?: CapsuleHandle[] };
export type WorkbookContextAuthority = {
  activePosttest?: ReturnType<typeof openRetention>['activePosttest'];
  backtrace?: (
    tx: k.ReadTransaction, local: FactReader, facts: ReturnType<typeof k.snapshotFactReaders>,
  ) => (
    target: { paper: HelpRef; itemId: string; question: HelpRef; attemptRef?: HelpRef },
  ) => Promise<readonly WorkbookTraceProof[] | null>;
};
const isContextUnavailable = (error: unknown) => k.isFactUnavailable(error) || error instanceof wb.WorkbookSourceMismatch;

export const historicalWorkbookMount = (tx: k.ReadTransaction, id: k.FactId, fact: k.FactSnapshot, read: k.ReadContext) =>
  cr.historicalWorkbookMount(tx, id, fact, read, isContextUnavailable);

export function openWorkbookContext(db: k.Db, activity: LoadedModule, hooks: k.CommandHooks, authority: WorkbookContextAuthority) {
  const key = randomBytes(32);
  const host = hc.studioHost(db);
  const sign = (...scope: unknown[]) => k.createHmac('sha256', key).update(k.canonicalJsonString(scope)).digest('base64url');
  const denied = (): never => { throw new hc.RequestError(403, '本题帮助的发放、授权或呈现许可已失效。'); };
  const capsuleHandles = workbookCapsuleHandles(sign, k.timingSafeEqual);

  const capsuleReads = (tx: k.ReadTransaction) => {
    const facts = k.snapshotFactReaders(tx);
    const sourceFor = (use: string) => cr.memoWorkbookFacts(facts(use, () => true).fact);
    const backtraceFor = cr.memoWorkbookRead(async (use: string) => {
      const local = cr.memoWorkbookFacts(selectedWorkbookRead(tx, use, sourceFor(use)).fact);
      return { local, project: authority.backtrace?.(tx, local, facts) };
    });
    return {
      sourceFor, backtraceFor,
      edgesFor: cr.memoWorkbookRead(
        (question: HelpRef, use: string) => cr.workbookCapsuleLinkCandidates(tx, question, knowledgeEdgeType, use),
      ),
    };
  };

  const discover = (
    tx: k.ReadTransaction, { sourceFor, backtraceFor, edgesFor }: ReturnType<typeof capsuleReads>,
    mount: cr.BoundWorkbookMount, item: wb.WorkbookQuestion,
    check?: k.ExternalSourceCheck, requested?: string, collectPages?: k.ExternalSourceCheck,
  ) => {
    const use = mount.issuance ? retentionPurpose : storagePurpose;
    return discoverWorkbookCapsules(tx.learner, use, capsuleHandles, {
      read: (confirm?: k.ExternalSourceCheck) => cr.memoWorkbookFacts(selectedWorkbookRead(tx, use, sourceFor(use), confirm).fact),
      edges: (question: HelpRef) => edgesFor(question, use),
      backtrace: () => backtraceFor(use),
      isRemote: isWorkbookExternalSource,
      unavailable: isContextUnavailable,
      unchecked: error => error instanceof k.ExternalSourceUncheckedError,
      async reopenQuestion(reader: FactReader, ref: HelpRef) {
        const sources: [k.FactSnapshot, 'pinned' | 'following' | undefined][] = [];
        const value = await resolveSource(
          tx, { v: 1, fact: { ...ref, type: workspaceEntryType }, anchor: { kind: 'whole' } },
          { recipient: 'learner', track: (fact: k.FactSnapshot, mode?: 'pinned' | 'following') => sources.push([fact, mode]) },
        );
        if (value?.kind !== 'question') return;
        let root: k.FactSnapshot | undefined;
        for (const [fact, mode] of sources) {
          const checked = await reader.fact(fact.ref.id, mode === 'following' ? { mode } : { mode: 'pinned', rev: fact.ref.rev });
          if (checked.ref.id === ref.id && checked.ref.rev === ref.rev) root = checked;
        }
        return root && { ...ref, accessEpoch: root.accessEpoch };
      },
    }, mount, item, check, requested, collectPages);
  };
  const issuedMount = async (tx: k.ReadTransaction, id: k.FactId) => (await authority.activePosttest?.(tx, id)) ?? denied();

  async function resolveMount(
    tx: k.ReadTransaction, read: k.ReadContext, id: k.FactId, paperRev: number, attemptRef?: HelpRef,
  ): Promise<{ mount: cr.BoundWorkbookMount; paper: wb.WorkbookPaper }> {
    const surface = await read.fact(id, { mode: 'following' });
    if (surface.type === posttestIssuanceType && !attemptRef) {
      const bound = await issuedMount(tx, id);
      if (bound.mount.paper.rev === paperRev) return bound;
    }
    if (surface.type === workbookPaperType) {
      if (!attemptRef && surface.ref.rev === paperRev) {
        const paper = wb.workbookPaper(surface.value);
        await readFrozenWorkbookBank(read, paper);
        return { mount: { paper: { id, rev: surface.ref.rev }, epoch: surface.accessEpoch }, paper };
      }
      if (attemptRef) {
        const submitted = await read.fact(attemptRef.id, { mode: 'pinned', rev: attemptRef.rev });
        if (submitted.type !== wb.workbookAttemptType) return denied();
        const mount = await cr.historicalWorkbookMount(tx, id, submitted, read, isContextUnavailable);
        if (mount?.paper.rev === paperRev) {
          const paper = wb.workbookAttempt(submitted.value).paper;
          await readFrozenWorkbookBank(read, paper);
          return { mount, paper };
        }
      }
    }
    return denied();
  }

  const questions = (tx: k.ReadTransaction) => {
    const reads = capsuleReads(tx);
    return (paper: wb.WorkbookPaper, mount: cr.BoundWorkbookMount) => Promise.all(
      paper.questions.map(async (item): Promise<WorkbookQuestionWithContext> => {
        const { handles } = await discover(tx, reads, mount, item);
        return {
          ...wb.workbookQuestionView(item, paper.assessmentRelease, mount.paper),
          ...(handles.length ? { readingContext: handles } : {}),
        };
      }),
    );
  };
  const guardContext = <T>(work: () => Promise<T>) =>
    work().catch(error => (isContextUnavailable(error) ? denied() : Promise.reject(error)));
  return {
    questions,
    issued: async (tx: k.ReadTransaction, id: k.FactId) => {
      const { mount, paper } = await issuedMount(tx, id);
      return {
        id, revision: mount.paper.rev, title: paper.title, savedAt: paper.savedAt,
        source: null, attempts: [], questions: await questions(tx)(paper, mount),
      };
    },
    labels: (id: k.FactId, query: URLSearchParams, signal: AbortSignal) => {
      const target = hc.parseRequest(() => workbookReadingMount(query), '帮助挂载格式无效。');
      return guardContext(() => externalScope(db, { signal }).read(async (tx, check) => {
        const { mount, paper } = await resolveMount(tx, hc.storageRead(tx), id, target.paperRev, target.attemptRef);
        const reads = capsuleReads(tx);
        const items = await Promise.all(
          paper.questions.map(async item => ({ itemId: item.id, readingContext: (await discover(tx, reads, mount, item, check)).handles })),
        );
        return { ...target, items: items.filter(item => item.readingContext.length) };
      }));
    },
    event: (id: k.FactId, input: Record<string, unknown>, signal: AbortSignal) => {
      const event = hc.parseRequest(() => workbookReadingContext(input), '帮助请求格式无效。');
      const prepare = async (tx: k.ReadTransaction, check: k.ExternalSourceCheck, collect: boolean) => {
        const read = hc.storageRead(tx);
        const { mount, paper } = await resolveMount(tx, read, id, event.paperRev, event.attemptRef);
        const item = paper.questions.find(question => question.id === event.itemId);
        if (!item || (event.phase === 'opened' && !(await cr.verifyWorkbookQuestionPermit(tx, read, event.permit, mount, item.id))))
          return denied();
        const { card } = await discover(
          tx, capsuleReads(tx), mount, item, collect ? undefined : check, event.ref, collect ? check : undefined,
        );
        if (!card) return null;
        const openingId = k.factId(hc.stableId('paper-capsule-open', event.ref, mount.issuance ? k.canonicalJsonString(card.basis) : ''));
        const displayRef = sign('display', event.ref, openingId);
        const presentation: HelpPresentation = {
          mount: { activityId: id, issuance: mount.issuance ?? mount.paper, item: { itemId: item.id } },
          content: card.content, alsoAppliesTo: [], step: { kind: 'hint', order: 1 },
          ...(mount.issuance ? { controlledBasis: card.basis } : {}),
        };
        if (event.phase === 'displayed') {
          if (event.displayRef !== displayRef) return denied();
          const opened = await read.fact(openingId, { mode: 'pinned', rev: 1 as k.Revision });
          if (opened.type !== helpExposureType || !wb.sameWorkbookJson(opened.value, { ...presentation, kind: 'opened' })) return denied();
        }
        return { openingId, displayRef, presentation, card, purpose: mount.issuance ? retentionPurpose : storagePurpose };
      };
      return guardContext(() => externalScope(db, { signal }).publishAfterChecks(prepare, async (tx, prepared) => {
        if (!prepared) return denied();
        const { openingId, displayRef, presentation, card } = prepared;
        const eventId = event.phase === 'opened' ? openingId : k.factId(hc.stableId('paper-capsule-display', openingId));
        signal.throwIfAborted();
        const receipt = await host.boundHandler([activity], hooks, tx)({
          ...helpExposureRequest(eventId, { ...presentation, kind: event.phase }), purpose: prepared.purpose,
        });
        if (receipt.state !== 'done' || receipt.wrote[0]?.id !== eventId) return denied();
        return event.phase === 'opened' ? { kind: card.kind, text: card.text, displayRef } : { recorded: true };
      }));
    },
  };
}

type PitfallRule = PreSubmitPitfallInput['rules'][number];
export type PreSubmitPitfallRuleCandidate = (
  | Omit<Extract<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'>
  | Omit<Exclude<PitfallRule, { readonly kind: 'sticky' }>, 'ref' | 'basis'>
) & { readonly id: k.FactId; readonly extraBasis?: readonly k.BusWitness[] };
export type WorkbookPreSubmitAuthority = {
  readonly purpose?: string; readonly recipient?: string; readonly maySend?: WorkspaceSourceRecipient;
  readonly loadRules?: (
    tx: k.ReadTransaction, scope: PreSubmitPitfallRead['scope'], paperId: k.FactId,
  ) => Promise<readonly PreSubmitPitfallRuleCandidate[]>;
  readonly loadHistory?: (
    tx: k.ReadTransaction, scope: PreSubmitPitfallRead['scope'], paperId: k.FactId,
  ) => Promise<readonly RecurringErrorItemRef[]>;
  readonly openItem?: PreSubmitPitfallRead['openItem']; readonly observeDiscipline?: PreSubmitPitfallRead['observeDiscipline'];
};
export type WorkbookPreSubmitReadOptions = WorkbookPreSubmitAuthority & {
  readonly asOfAt?: string; readonly rules?: readonly PreSubmitPitfallRuleCandidate[]; readonly history?: readonly RecurringErrorItemRef[];
};

export async function buildPreSubmitPitfallRule(
  tx: k.ReadTransaction, scope: PreSubmitPitfallRead['scope'], maySend: WorkspaceSourceRecipient, candidate: PreSubmitPitfallRuleCandidate,
): Promise<PitfallRule | undefined> {
  const collected = await collectPreSubmitRuleBasis({
    read: k.createAuthorizedFactReader(tx, scope.purpose, maySend), isDenied: k.isFactReadDenied,
    kind: candidate.kind, id: candidate.id, ...(candidate.extraBasis ? { extraBasis: candidate.extraBasis } : {}),
  });
  return collected ? assemblePreSubmitRule(candidate, collected.ref, collected.basis) : undefined;
}

export async function readWorkbookPreSubmitPitfalls(
  tx: k.ReadTransaction, paperId: k.FactId, options: WorkbookPreSubmitReadOptions = {},
): Promise<PreSubmitPitfall[]> {
  const use = options.purpose ?? hc.purpose;
  const maySend: WorkspaceSourceRecipient = options.maySend ?? (() => true);
  const scope: PreSubmitPitfallRead['scope'] = { learner: tx.learner, purpose: use, recipient: options.recipient ?? 'learner' };
  const authorized = k.createAuthorizedFactReader(tx, use, maySend);
  const paperFact = await openFact(authorized, paperId);
  if (paperFact?.type !== workbookPaperType) return [];
  const observedThrough = await k.readLearnerClock(tx);
  const candidates = options.rules ?? (await options.loadRules?.(tx, scope, paperId)) ?? [];
  if (!candidates.length) return [];
  const rules = (await Promise.all(candidates.map(c => buildPreSubmitPitfallRule(tx, scope, maySend, c))))
    .filter((r): r is PitfallRule => r !== undefined);
  if (!rules.length) return [];
  const history = options.history ?? (await options.loadHistory?.(tx, scope, paperId)) ?? [];
  const evidence = studioWorkbookEvidence(use, maySend);
  return projectPreSubmitPitfalls({
    scope,
    reopen: (_scope, ref) =>
      openFact(authorized, ref.id, ref.mode === 'following' ? { mode: 'following' } : { mode: 'pinned', rev: ref.rev }),
    openItem: options.openItem ?? (async () => undefined),
    ...(options.observeDiscipline ? { observeDiscipline: options.observeDiscipline } : {}),
    openPaper: (_scope, witness) => openFrozenPreSubmitPaper({
      tx, read: authorized, purpose: use, observedThrough, witness, isDenied: k.isFactReadDenied,
      readConceptLinks: source => evidence.readItemConceptLinks(tx, source, observedThrough, edgeId =>
        openKnowledgeEdge(tx, edgeId, { recipient: 'workspace', purpose: use, maySend }),
      ),
    }),
  }, { asOfAt: options.asOfAt ?? new Date().toISOString(), observedThrough, paper: busWitnessOf(paperFact, 'following'), history, rules });
}

export async function verifyWorkbookPreSubmitRevision(
  tx: k.ReadTransaction, check: PreSubmitRevisionCheck, authority: WorkbookPreSubmitAuthority = {},
): Promise<boolean> {
  const eligible = selectAuthorizedPreSubmitItems(
    await readWorkbookPreSubmitPitfalls(tx, check.paperId, { ...authority, asOfAt: check.submittedAt }), check.candidateItemIds,
  );
  if (!eligible.length) return false;
  const cutoff = (BigInt(await k.readLearnerClock(tx)) + 1n).toString() as k.Tick;
  const evidence = studioWorkbookEvidence(storagePurpose, () => true);
  for (const itemId of eligible) {
    const res = await evidence.readPreSubmitIndependence(
      tx, { id: check.paperId, rev: check.paperRev }, itemId,
      { learner: tx.learner, id: check.attemptId, rev: 1 as k.Revision }, cutoff,
    );
    if (res.independent) return true;
  }
  return false;
}

const checks: ops.WorkbookErrorChecks = {
  fail: (status, message) => { throw new hc.RequestError(status, message); },
  isRequestError: error => error instanceof hc.RequestError,
  isReadDenied: k.isFactReadDenied,
  isLifecycleError: error => error instanceof k.LifecycleError,
};
const factIdOf = (value: unknown, message: string) => ops.workbookFactIdOf(value, message, checks.fail);
const paperIdOf = (value: unknown) => factIdOf(value, '找不到这份试卷。');
const workbookUnavailable = (error: unknown) =>
  k.isFactUnavailable(error) || (error instanceof hc.RequestError && [403, 404].includes(error.status));
export type ReviewErrorCluster = {
  readonly ref: string; readonly count: number;
  readonly anchors: readonly {
    readonly ref: string; readonly occurredAt: string; readonly sourceLabel: string;
    readonly errorStage?: string; readonly divergenceSummary?: string;
  }[];
};
export type WorkbookReviewEntry = ReviewEntry & { readonly recurringErrorCluster?: ReviewErrorCluster };
type FormalAssessmentView = Awaited<ReturnType<typeof readWorkbookAssessment>>;
type WorkbookDetailWithAssessment = Omit<WorkbookDetail, 'attempts'> & {
  assessmentReleaseRef?: FormalAssessmentView['releaseRef'];
  attempts: (WorkbookAttemptView & {
    rev: number; formalAssessment?: FormalAssessmentView; paperRev?: number;
    examTimeValue?: ExamTimeValueView; questions: WorkbookQuestionWithContext[];
  })[];
};
let sharedPacingHost: PythonDeriverHost | undefined;

export function openWorkbook(
  db: k.Db, activity: LoadedModule,
  { capture, assessment = openWorkbookAssessment(db), onResearchFactsChanged, context = {}, preSubmit, pythonHost }: {
    capture?: LoadedModule; context?: WorkbookContextAuthority; preSubmit?: WorkbookPreSubmitAuthority;
    pythonHost?: PythonDeriverHost; assessment?: ReturnType<typeof openWorkbookAssessment>;
    onResearchFactsChanged?: k.CommandHooks['onFactsChanged'];
  } = {},
) {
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
  const boundActivity = (tx: k.DbTransaction, withQuestionSlot = false) => host.boundHandler(
    [activity], hooks, tx,
    withQuestionSlot ? { bindCommandRead: (inner, _, base) => ({ ...base, slot: readCurrentQuestionVerification(inner) }) } : undefined,
  );
  const readPaperSnapshot = (tx: k.ReadTransaction, id: k.FactId) => ops.readWorkbookPaperSnapshot({
    id, factType: target => factType(tx, target), assertUnburnedFact: ids => assertUnburned(tx, 'fact', ids),
    sealedPracticePaper: target => sealedPracticePaper(tx, target), read: () => hc.storageRead(tx), checks,
  });
  const readPaper = async (tx: k.ReadTransaction, id: k.FactId) => (await readPaperSnapshot(tx, id)).paper;
  const readPaperOrNull = async (tx: k.ReadTransaction, id: k.FactId): Promise<WorkbookPaper | null> =>
    (await factType(tx, id)) === workbookPaperType ? readPaper(tx, id) : null;
  const readAttemptOrNull = (tx: k.ReadTransaction, id: k.FactId) =>
    ops.readWorkbookAttemptOrNull({ id, factType: target => factType(tx, target), read: () => hc.storageRead(tx), checks });
  const sourceView = (read: k.ReadContext, id: string) => ops.readWorkbookSourceView(read, id, k.isFactUnavailable);

  const txBase = (tx: k.DbTransaction) => ({
    stableId: hc.stableId, checks, unavailable: k.isFactUnavailable, locked: <T>(run: () => Promise<T>) => run(),
    read: () => hc.storageRead(tx),
    assertUnburned: (kind: 'fact' | 'command', ids: readonly string[]) => assertUnburned(tx, kind, ids),
    assertUnburnedFact: (ids: readonly string[]) => assertUnburned(tx, 'fact', ids),
    assertDeletionWatermark: (wm: string) => assertDeletionWatermark(tx, wm),
    readRecordedCommand: (cid: k.CommandId) => readRecordedCommand(tx, cid),
    readPaperSnapshot: (pid: k.FactId) => readPaperSnapshot(tx, pid),
    readPaper: (pid: k.FactId) => readPaper(tx, pid),
    readAttemptOrNull: (aid: k.FactId) => readAttemptOrNull(tx, aid),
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
    (
      release: Parameters<typeof readWorkbookAssessment>[1],
      attemptRef: Parameters<typeof readWorkbookAssessment>[2],
      epochs?: { releaseEpoch?: string; submissionEpoch?: string },
    ) =>
      readWorkbookAssessment(tx, release, attemptRef, {
        ...epochs, ...(access?.purpose ? { purpose: access.purpose } : {}), ...(access?.maySend ? { maySend: access.maySend } : {}),
      });

  async function deriveExamTimeValue(
    bundle: AuthorizedExamTimeValueBundle, maySend?: (fact: k.FactSnapshot) => boolean,
  ): Promise<ExamTimeValueView> {
    const fallback = unknownExamTimeValue(bundle.paperRef, bundle.attemptRef);
    const derived = await (pythonHost ?? (sharedPacingHost ??= createPythonDeriverHost())).derive(examTimeValueMethod, bundle.request);
    if (derived.kind !== 'ok' || derived.outcome.kind !== 'value') return fallback;
    const valid = await host.snapshot(tx => verifyWorkbookExamTimeValueBundle(
      tx, bundle, readAssessmentFor(tx, { purpose: bundle.purpose, ...(maySend ? { maySend } : {}) }), maySend,
    ));
    return valid
      ? projectWorkbookExamTimeValue({
          paperRef: bundle.paperRef, attemptRef: bundle.attemptRef, attempt: bundle.attempt, rawResult: derived.outcome.value,
        })
      : fallback;
  }

  async function get(id: string): Promise<WorkbookDetailWithAssessment> {
    const paperId = paperIdOf(id);
    const gathered = await host.snapshot(async tx => {
      if ((await factType(tx, paperId)) === posttestIssuanceType) {
        try { return { issued: (await capsules.issued(tx, paperId)) as WorkbookDetailWithAssessment }; }
        catch (error) { ops.mapWorkbookReadFailure(error, '找不到已发放的后测。', '后测当前不可读取。', checks); }
      }
      const read = hc.storageRead(tx);
      const base = (await ops.loadWorkbookDetail({
        paperId, snapshot: await readPaperSnapshot(tx, paperId), sealedPractice: await isPracticeWorkbook(tx, paperId),
        read, unavailable: k.isFactUnavailable, sourceView: mid => sourceView(read, mid),
        assessments: await allAssessments(tx, paperId), attempts: await readWorkbookAttempts(tx, read, k.isFactUnavailable, paperId),
        correctionIds: () => ops.listWorkbookCorrectionIds(tx, paperId),
        historicalMount: fact => historicalWorkbookMount(tx, paperId, fact, read),
        projectQuestions: capsules.questions(tx), formalAssessment: (frozen, ref) => formalAssessment(tx, frozen, ref),
      })) as WorkbookDetailWithAssessment;
      const hints = await loadPaperHintsAndTakeaways(tx, paperId, base.questions);
      const detail = {
        ...base,
        ...(Object.keys(hints.l0Sources).length ? { l0Sources: hints.l0Sources } : {}),
        ...(Object.keys(hints.hintLadders).length ? { hintLadders: hints.hintLadders } : {}),
        ...(!base.sealedPractice && base.attempts.length > 0 && Object.keys(hints.masterFirst30s).length
          ? { masterFirst30s: hints.masterFirst30s } : {}),
      } as WorkbookDetailWithAssessment;
      const bundles = new Map<string, AuthorizedExamTimeValueBundle>();
      if (!detail.sealedPractice) {
        const readAssess = readAssessmentFor(tx);
        for (const attempt of detail.attempts) {
          const bundle = attempt.paperRev === undefined
            ? null : await openWorkbookExamTimeValueBundle(tx, paperId, k.factId(attempt.id), readAssess);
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
      attempts: gathered.detail.attempts.map(attempt => attempt.paperRev === undefined ? attempt : {
        ...attempt,
        examTimeValue: resolved.get(attempt.id) ?? unknownExamTimeValue(
          { id: paperId, rev: attempt.paperRev as k.Revision }, { id: k.factId(attempt.id), rev: attempt.rev as k.Revision },
        ),
      }),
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
        recordCorrection: (id, data) => boundActivity(tx)({
          purpose: storagePurpose, deletionWatermark, id: k.commandId(id), type: recordWorkbookCorrection, input: { id, data },
        }),
      })),
    issueBank: (
      tx: k.DbTransaction,
      input: { requestId: string; questionRefs: readonly { id: k.FactId; rev: k.Revision }[]; deletionWatermark?: string },
    ) =>
      saveBank(tx, {
        requestId: input.requestId, title: '题库练习', deletionWatermark: input.deletionWatermark ?? '0',
        questions: input.questionRefs.map(sourceQuestionRef => ({ sourceQuestionRef })),
      } satisfies k.Json),
    list: (): Promise<WorkbookSummary[]> => host.snapshot(async tx => {
      const read = hc.storageRead(tx);
      return readWorkbookSummaries(
        await ops.listWorkbookPaperIds(tx), await readWorkbookAttempts(tx, read, k.isFactUnavailable),
        id => readPaper(tx, id), id => sourceView(read, id), workbookUnavailable,
      );
    }),
    preSubmitPitfalls: (id: string, options: WorkbookPreSubmitReadOptions = {}) =>
      host.snapshot(tx => readWorkbookPreSubmitPitfalls(tx, paperIdOf(id), { ...preSubmit, ...options })),
    async examTimeValue(paperValue: string, attemptValue: string, access: WorkbookExamTimeValueAccess = {}): Promise<ExamTimeValueView> {
      const [paperId, attemptId] = [paperIdOf(paperValue), factIdOf(attemptValue, '找不到这次作答。')];
      const opened = await host.snapshot(async tx => {
        const bundle = await openWorkbookExamTimeValueBundle(tx, paperId, attemptId, readAssessmentFor(tx, access), access);
        if (bundle) return { bundle };
        const read = hc.storageRead(tx);
        const [paper, attempt] = await Promise.all([
          read.fact(paperId, { mode: 'following' }).catch(() => undefined),
          read.fact(attemptId, { mode: 'following' }).catch(() => undefined),
        ]);
        return {
          paperRef: { id: paperId, rev: (paper?.ref.rev ?? 1) as k.Revision },
          attemptRef: { id: attemptId, rev: (attempt?.ref.rev ?? 1) as k.Revision },
        };
      });
      return 'bundle' in opened
        ? deriveExamTimeValue(opened.bundle!, access.maySend) : unknownExamTimeValue(opened.paperRef, opened.attemptRef);
    },
    readingLabels: (id: string, query: URLSearchParams, signal: AbortSignal) => capsules.labels(paperIdOf(id), query, signal),
    readingContext: (id: string, input: Record<string, unknown>, signal: AbortSignal) => capsules.event(paperIdOf(id), input, signal),
    sheet: (id: string) => host.snapshot(async tx => {
      const { paper, revision } = await readPaperSnapshot(tx, paperIdOf(id));
      return { revision, title: paper.title, questions: workbookQuestionsView(paper) };
    }),
    recordPresentation: (id: string, input: unknown) => host.lockedTx(tx => ops.runWorkbookPresentation({
      ...txBase(tx), id, input,
      record: async (key: k.CommandId, data: k.Json) => {
        await boundActivity(tx)({ purpose: storagePurpose, id: key, type: recordWorkbookPresentationCommand, input: { id: key, data } });
      },
    })),
    review: (): Promise<WorkbookReviewEntry[]> => host.snapshot(async tx => {
      const read = hc.storageRead(tx);
      const [attempts, assessments] = await Promise.all([readWorkbookAttempts(tx, read, k.isFactUnavailable), allAssessments(tx)]);
      const entries = await projectWorkbookReview(
        attempts, assessments,
        pid => readPaperOrNull(tx, k.factId(pid)).then(Boolean, error => (workbookUnavailable(error) ? false : Promise.reject(error))),
        (paper, ref) => formalAssessment(tx, paper, ref).then(found => found?.result),
      );
      if (!entries.length) return [];
      const use = preSubmit?.purpose ?? storagePurpose;
      const maySend: WorkspaceSourceRecipient = preSubmit?.maySend ?? (() => true);
      const scope: RecurringErrorRead['scope'] = { learner: tx.learner, purpose: use, recipient: preSubmit?.recipient ?? 'learner' };
      const authorized = k.createAuthorizedFactReader(tx, use, maySend);
      const observedThrough = await k.readLearnerClock(tx);
      const asOfAt = new Date().toISOString();
      const evidence = studioWorkbookEvidence(use, maySend);
      const attemptById = new Map(attempts.map(a => [a.id, a]));
      const paperTitles = new Map(attempts.map(a => [a.attempt.paperId, a.attempt.paper.title]));
      const latestByKey = new Map<string, (typeof attempts)[number]>();
      for (const a of attempts) for (const f of a.attempt.feedback) {
        const key = `${a.attempt.paperId}/${f.questionId}`;
        if (!latestByKey.has(key)) latestByKey.set(key, a);
      }
      const defaultHistory: RecurringErrorItemRef[] = attempts.flatMap(a =>
        a.attempt.feedback.map(f => ({ submission: busWitnessOf(a.fact, 'pinned'), itemId: f.questionId })),
      );
      const misconceptionFacts = preSubmit?.openItem ? [] : (await Promise.all(
        (await k.listActiveFactsByTypes(tx, { types: ['companion.memoryAssertion'], purpose: use, limit: 40 }))
          .rows.map(r => openFact(authorized, r.id)),
      )).filter((f): f is k.FactSnapshot => Boolean(f && (f.value as { kind?: unknown })?.kind === 'misconception'));
      const openItem: RecurringErrorRead['openItem'] =
        preSubmit?.openItem ?? (async (_scope, item, cutoff): Promise<RecurringErrorEvidence | undefined> => {
        const row = attemptById.get(item.submission.id);
        const q = row?.attempt.paper.questions.find(x => x.id === item.itemId);
        const fb = row?.attempt.feedback.find(x => x.questionId === item.itemId);
        if (!row || !q || !fb) return undefined;
        const paperFact = await openFact(authorized, k.factId(row.attempt.paperId));
        const birth = paperFact ? await readActivitySubmissionBirth(tx, row.fact.ref, wb.workbookAttemptType) : undefined;
        if (!paperFact || !birth) return undefined;
        const indep = await evidence.readPreSubmitIndependence(
          tx, { id: paperFact.ref.id, rev: (row.attempt.paperRev ?? paperFact.ref.rev) as k.Revision },
          item.itemId, row.fact.ref, birth.tick,
        );
        if (!indep.independent) return undefined;
        const rubric = assessments.get(row.id)?.find(v => v.questionId === item.itemId);
        const formal = await formalAssessment(tx, row.attempt.paper, { id: row.id, rev: row.rev });
        const scored = !rubric && fb.result === 'pending' && formal?.result
          ? scoredFormalOutcome(row.attempt.paper, item.itemId, formal.result.outcomes) : undefined;
        const appeal = row.appeals?.get(item.itemId);
        const verdict =
          appeal?.verdict ?? rubric?.verdict ?? (scored && scored.maximum > 0 ? verdictFromScore(scored) : undefined) ?? fb.result;
        if (verdict !== 'incorrect') return undefined;
        const stage =
          appeal ? undefined : (rubric?.errorStage ?? formalItemErrorStage(formal?.result?.outcomes, item.itemId) ?? fb.errorStage);
        const links = q.sourceQuestionRef
          ? await evidence.readItemConceptLinks(tx, q.sourceQuestionRef, cutoff.observedThrough, edgeId =>
              openKnowledgeEdge(tx, edgeId, { recipient: 'workspace', purpose: use, maySend }),
            )
          : [];
        const conceptFacts = (await Promise.all(links.map(l => openFact(authorized, k.factId(l.conceptId)))))
          .filter((f): f is k.FactSnapshot =>
            Boolean(f && f.type === 'content.asset' && (f.value as { kind?: unknown })?.kind === 'concept'),
          );
        const srcFact = q.sourceQuestionRef
          ? await openFact(authorized, k.factId(q.sourceQuestionRef.id), { mode: 'pinned', rev: q.sourceQuestionRef.rev }) : undefined;
        const [subW, actW] = [busWitnessOf(row.fact, 'pinned'), busWitnessOf(paperFact, 'following')];
        const misconceptions = misconceptionFacts.flatMap(mf => {
          const refs = (mf.value as { evidence_refs?: unknown }).evidence_refs;
          const matched = Array.isArray(refs) && refs.some(r =>
            r && typeof r === 'object' && (r as { id?: unknown }).id === row.fact.ref.id &&
            (r as { anchor?: unknown }).anchor === item.itemId && (r as { direction?: unknown }).direction === 'support',
          );
          return matched ? [{ ref: busWitnessOf(mf, 'following'), stage: 'supported' as const, basis: [subW] }] : [];
        });
        return {
          submission: subW, itemId: item.itemId, activity: actW,
          source: { ref: srcFact ? busWitnessOf(srcFact, 'pinned') : actW, itemId: srcFact ? 'question' : item.itemId },
          grade: subW, admittedAt: birth.tick, basis: [subW],
          event: {
            ref: row.fact.ref.id, rev: row.fact.ref.rev, occurred_at: row.attempt.submittedAt, concept_ids: conceptFacts.map(f => f.ref.id),
            item_novelty: 'same', help_level: 'independent', outcome: 'incorrect', claim_ids: misconceptions.map(m => m.ref.id),
            ...(stage ? { error_stage: stage } : {}),
          },
          ...(stage && conceptFacts[0]
            ? { evaluation: { ref: subW, concept: busWitnessOf(conceptFacts[0], 'following'), basis: [subW] } } : {}),
          ...(misconceptions.length ? { misconceptions } : {}),
        };
      });
      const reader: RecurringErrorRead = {
        scope, openItem,
        reopen: (_scope, ref) =>
      openFact(authorized, ref.id, ref.mode === 'following' ? { mode: 'following' } : { mode: 'pinned', rev: ref.rev }),
      };
      return Promise.all(entries.map(async (entry): Promise<WorkbookReviewEntry> => {
        const current = latestByKey.get(`${entry.paperId}/${entry.questionId}`);
        if (!current) return entry;
        const extraHistory = (await preSubmit?.loadHistory?.(tx, scope, k.factId(entry.paperId))) ?? [];
        const cluster = await recurringErrorCluster(reader, {
          asOfAt, observedThrough, current: { submission: busWitnessOf(current.fact, 'pinned'), itemId: entry.questionId },
          history: extraHistory.length ? [...extraHistory, ...defaultHistory] : defaultHistory,
        });
        if (!cluster) return entry;
        return {
          ...entry,
          recurringErrorCluster: {
            ref: hc.stableId('recurring-error-cluster', current.id, String(current.rev), entry.questionId),
            count: cluster.count,
            anchors: cluster.anchors.map(anchor => ({
              ref: `${anchor.submissionRef.id}:${anchor.submissionRef.rev}:${anchor.itemId}`,
              occurredAt: anchor.occurredAt, sourceLabel: paperTitles.get(anchor.activityRef.id) ?? '历史练习',
              ...(anchor.errorStage ? { errorStage: anchor.errorStage } : {}),
              ...(anchor.divergenceSummary ? { divergenceSummary: anchor.divergenceSummary } : {}),
            })),
          },
        };
      }));
    }),
    async save(input: unknown): Promise<WorkbookDetailWithAssessment> {
      if (includesBankReferences(input)) return get((await host.lockedTx(tx => saveBank(tx, input))).id);
      return get(await ops.runWorkbookSavePaper({
        input, now: new Date().toISOString(), stableId: hc.stableId, prepareRelease: prepareWorkbookRelease, checks,
        readPaperOrNull: pid => host.snapshot(tx => readPaperOrNull(tx, pid)),
        sourceAvailable: mid => host.snapshot(async tx => (await sourceView(hc.storageRead(tx), mid)).available),
        saveCommand: async request => { await handle({ purpose: storagePurpose, ...request }); },
      }));
    },
    uploadAttachment(paperValue: string, input: Parameters<typeof ops.runWorkbookAttachmentUpload<Buffer>>[0]['input']) {
      if (!capture) checks.fail(500, '原件存储模块未启用。');
      return host.lockedTx(tx => ops.runWorkbookAttachmentUpload({
        ...txBase(tx), paperValue, input, captureCommandType: captureSourceCommand, generatedRequestId: newUlid(),
        sha256: b => hc.digest(b), parseWatermark: hc.submittedWatermark, readDeletionWatermark: () => readDeletionWatermark(tx),
        withOriginal: (originalId, bytes, original, run) => objects.withOriginal(originalId, bytes, original, (_, install) => run(install)),
        captureSource: req =>
          host.boundHandler([capture!], hc.createStudioCommandHooks(), tx)({ purpose: storagePurpose, type: captureSourceCommand, ...req }),
      }));
    },
    async submit(id: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const prepared = ops.prepareWorkbookSubmit(id, input, new Date().toISOString(), hc.stableId, checks);
      await host.lockedTx(tx => ops.runWorkbookSubmitTransaction({
        ...txBase(tx), prepared, deletionWatermark: hc.submittedWatermark(input),
        isPracticeWorkbook: pid => isPracticeWorkbook(tx, pid),
        hasOnceAttachmentReuse: (attemptId, onceIds) => ops.hasWorkbookOnceAttachmentReuse(tx, attemptId, onceIds),
        checkFrozenSubmission: frozenSubmission,
        submitCommand: async (pending, request) => {
          if (pending) {
            await submitWithPracticeCustody(host.boundDb(tx), activity, hooks, prepared.paperId, {
              ...request, input: request.input as k.Json, learner: hc.studioLearner,
            });
          } else {
            await host.boundHandler([activity], hooks, tx, {
              bindCommandRead: (inner, _, base) =>
                bindPreSubmitRevisionWitness(base, { verify: check => verifyWorkbookPreSubmitRevision(inner, check, preSubmit) }),
            })({ ...request, input: request.input as k.Json });
          }
        },
      }));
      return get(prepared.paperId);
    },
    async assess(paperValue: string, attemptValue: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const { paperId, attemptId, request } = ops.parseWorkbookAssessmentParams(paperValue, attemptValue, input, checks);
      const selected = await host.snapshot(async tx => {
        const chosen = await ops.selectWorkbookRubricAssessment({
          paperId, attemptId, questionId: request.questionId, stableId: hc.stableId, fail: checks.fail,
          readPaper: pid => readPaper(tx, pid), readAttemptOrNull: aid => readAttemptOrNull(tx, aid),
          read: () => hc.storageRead(tx), unavailable: k.isFactUnavailable, allAssessments: (pid, aid) => allAssessments(tx, pid, aid),
        });
        return {
          ...chosen,
          manifest: k.parseManifest({
            version: 1, learner: tx.learner, purpose: storagePurpose,
            gatherTick: await k.readLearnerClock(tx), inputs: chosen.manifestInputs,
          }),
        };
      });
      const settings = await hc.loadSettings('assessment');
      ops.validateWorkbookRubricRoute({
        request, inputRoute: (input as Record<string, unknown>).route, settings,
        routeMatches: route => hc.routeMatchesInput(route, settings), fail: checks.fail,
      });
      const prior = selected.existing;
      if (prior && (prior.verdict !== 'pending' || prior.requestId === request.requestId)) return get(paperId);
      const generation =
        prior?.id ??
        hc.stableId('rubric-input', JSON.stringify(selected.manifest.inputs), request.providerBaseUrl, request.publicSearchQuery ?? '');

      const runAssessmentEffect: NonNullable<Parameters<typeof assessWithAgent>[1]['runEffect']> = async (step, invoke) => {
        const desc = ops.buildWorkbookRubricEffectInput({
          attemptId, paperId, question: selected.question, request, baseUrl: settings.baseUrl, step, generation,
        });
        const authorize = async (tx: k.DbTransaction) => {
          const current = await hc.loadSettings('assessment');
          ops.validateWorkbookRubricPreSend({
            sameProvider: hc.sameActiveProvider(settings, current), sameApiKey: current.apiKey === settings.apiKey,
            isSearchStep: step.provider === 'tool:exa_search', allowSearch: current.allowSearch,
            sameExaKey: current.exaApiKey === settings.exaApiKey,
            manifestValid: await manifestValid(tx, selected.manifest), fail: checks.fail,
          });
        };
        const effect = await runEffect(
          db, { learner: hc.studioLearner, ownerKind: 'session', ownerId: attemptId, ...desc },
          (id, checkDispatch) => {
            const dispatch: TeachingDispatch = send =>
              hc.dispatchLockedEffect(db, hc.studioLearner, checkDispatch, authorize, send, started => started);
            return step.provider.startsWith('tool:') ? dispatch(() => invoke(id)) : invoke(id, dispatch);
          },
          authorize, selected.independent && !request.publicSearchQuery ? { manifest: selected.manifest } : undefined,
        );
        return ops.unwrapWorkbookRubricEffect(effect) as Awaited<ReturnType<typeof invoke>>;
      };
      const result = await assessWithAgent({
        question: formatQuestionPromptWithSharedMaterials(selected.question),
        answer: selected.answer, rubric: String(selected.question.rubric),
      }, {
        provider: settings, runEffect: runAssessmentEffect, requireDispatch: true,
        allowSearch: settings.allowSearch, exaApiKey: settings.exaApiKey,
        ...(request.publicSearchQuery ? { publicSearchQuery: request.publicSearchQuery } : {}),
      }).then(ops.resolveWorkbookRubricResult, error =>
        ops.classifyWorkbookRubricError(error, { ...checks, isTeachingError: err => err instanceof TeachingError }),
      );
      const publication = ops.buildWorkbookRubricPublication({
        attemptId, paperId, assessmentId: selected.assessmentId, generation, question: selected.question, request, result,
        assessedAt: new Date().toISOString(), priorId: prior?.id, stableId: hc.stableId,
        route: {
          providerBaseUrl: settings.baseUrl, requestedModel: settings.model,
          providerProtocol: settings.protocol, providerId: settings.activeProviderId,
        },
      });
      await host.lockedTx(async tx => {
        if (!(await manifestValid(tx, selected.manifest))) checks.fail(409, '本次批改依据已经变化。');
        if ((await allAssessments(tx, paperId, selected.assessmentId)).get(attemptId)?.[0]?.id !== prior?.id) return;
        await tx.withLearnerWrite(tick => k.storeSettledValue(tx, tick, { ...publication, manifest: selected.manifest }, hooks));
      });
      return get(paperId);
    },
  };
}
