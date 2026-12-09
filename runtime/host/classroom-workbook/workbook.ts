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
import { helpExposureRequest, helpRef, type HelpPresentation, type HelpRef } from '../../../modules/activity/help-exposure-values.ts';
import {
  allAssessments, openWorkbookExamTimeValueBundle, verifyWorkbookExamTimeValueBundle,
  type AuthorizedExamTimeValueBundle, type WorkbookExamTimeValueAccess,
} from '../../../modules/activity/learning-attempt-read.ts';
import { storagePurpose } from '../../../modules/activity/library-values.ts';
import {
  bindPreSubmitRevisionWitness, busWitnessOf, collectPreSubmitRuleBasis, openFrozenPreSubmitPaper, type PreSubmitRevisionCheck,
} from '../../../modules/activity/pre-submit-revision.ts';
import { formalItemErrorStage } from '../../../modules/activity/views/assessment-values.ts';
import {
  buildDerivationEcfView, buildStepRepairRevisionInput, revalidateRepairedChain,
} from '../../../modules/activity/views/derivation-ecf.ts';
import { posttestIssuanceType } from '../../../modules/activity/views/retention-posttest.ts';
import { scoredFormalOutcome } from '../../../modules/activity/views/workbook.ts';
import { selectWorkbookTrace, type WorkbookTraceProof } from '../../../modules/activity/workbook-backtrace-values.ts';
import { includesBankReferences } from '../../../modules/activity/workbook-bank.ts';
import { workbookCapsuleHandles, type CapsuleHandle } from '../../../modules/activity/workbook-context-handles.ts';
import * as cr from '../../../modules/activity/workbook-context-read.ts';
import { recordWorkbookCorrection } from '../../../modules/activity/workbook-correction.ts';
import * as ops from '../../../modules/activity/workbook-operations.ts';
import {
  recordWorkbookPresentationCommand, workbookReadingContext, workbookReadingMount,
} from '../../../modules/activity/workbook-presentation.ts';
import * as wb from '../../../modules/activity/views/workbook-values.ts';
import {
  formatWorkbookErrorCluster, matchWorkbookMisconceptions, projectWorkbookReview, readWorkbookAttempts,
  readWorkbookSummaries, type ReviewEntry,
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
import { isPracticeWorkbook, submitWithPracticeCustody } from './sealed-practice.ts';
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

  const discover = async (
    tx: k.ReadTransaction, { sourceFor, backtraceFor, edgesFor }: ReturnType<typeof capsuleReads>,
    mount: cr.BoundWorkbookMount, item: wb.WorkbookQuestion,
    check?: k.ExternalSourceCheck, requested?: string, collectPages?: k.ExternalSourceCheck,
  ) => {
    const use = mount.issuance ? retentionPurpose : storagePurpose;
    const category = requested && capsuleHandles.kind(requested, mount, item.id);
    if (!item.sourceQuestionRef || (requested && !category)) return { handles: [] as CapsuleHandle[] };
    const question = helpRef(item.sourceQuestionRef);
    const edges = category === 'backtrace' ? [] : await edgesFor(question, use);
    const pages = new Set<k.FactSnapshot>();
    const choices: (readonly (readonly k.FactSnapshot[])[])[] = [];
    const handles: CapsuleHandle[] = [];
    const kinds = category ? [category] : check || collectPages ? cr.workbookCapsuleKinds : cr.localWorkbookCapsuleKinds;
    const reopenQuestion = async (reader: FactReader, ref: HelpRef) => {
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
    };
    for (const kind of kinds) {
      let pending = false;
      const read = cr.memoWorkbookFacts(selectedWorkbookRead(tx, use, sourceFor(use), async fact => {
        if (!check) {
          pending = true;
          pages.add(fact);
          return;
        }
        try {
          await check(fact);
        } catch (error) {
          if (error instanceof k.ExternalSourceUncheckedError) pending = true;
          throw error;
        }
      }).fact);
      if (kind === 'backtrace') {
        const { local, project } = await backtraceFor(use);
        const proofs = await project?.({
          paper: mount.paper, itemId: item.id, question, ...(mount.attemptRef ? { attemptRef: mount.attemptRef } : {}),
        }) ?? [];
        const refFor = (trace: WorkbookTraceProof) => capsuleHandles.seal(kind, mount, item.id, [question, trace.content, trace.witnesses]);
        const trace = await selectWorkbookTrace(proofs, local, isWorkbookExternalSource, async options => {
          if (check?.choose) return check.choose(options);
          const index = options.findIndex(proof => proof.length === 0);
          if (index >= 0) return index;
          pending = true;
          choices.push(options);
          return undefined;
        }, requested ? proof => refFor(proof) === requested : undefined).catch(error => {
          if (!isContextUnavailable(error)) throw error;
        });
        if (!trace || pending) continue;
        const ref = refFor(trace);
        handles.push({ kind, ref });
        if (ref === requested) return { handles, card: { kind, text: trace.text, content: trace.content, basis: trace.witnesses } };
        continue;
      }
      const found = await cr.openWorkbookPaperCapsule(
        tx.learner, use, read, question, edges, kind, requested,
        binding => capsuleHandles.seal(kind, mount, item.id, binding), reopenQuestion,
      );
      if (pending || !found) continue;
      handles.push({ kind, ref: found.ref });
      if (found.card) return { handles, card: found.card };
    }
    if (collectPages) {
      for (const fact of pages) await collectPages(fact);
      for (const group of choices) await collectPages.choose?.(group);
    }
    return { handles };
  };
  const issuedMount = async (tx: k.ReadTransaction, id: k.FactId) => (await authority.activePosttest?.(tx, id)) ?? denied();
  const resolveMount = async (tx: k.ReadTransaction, read: k.ReadContext, id: k.FactId, paperRev: number, attemptRef?: HelpRef) =>
    (await cr.resolveWorkbookMount(tx, read, id, paperRev, () => issuedMount(tx, id), attemptRef)) ?? denied();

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
        if (
          event.phase === 'displayed' &&
          (event.displayRef !== displayRef || !(await cr.verifyWorkbookDisplayedOpening(read, openingId, presentation)))
        ) {
          return denied();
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
  if (paperFact?.type !== wb.workbookPaperType) return [];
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

const paperIdOf = (value: unknown) => ops.workbookFactIdOf(value, '找不到这份试卷。');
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
type WorkbookDetailWithAssessment = Omit<wb.WorkbookDetail, 'attempts'> & {
  assessmentReleaseRef?: FormalAssessmentView['releaseRef'];
  attempts: (wb.WorkbookAttemptView & {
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
  const readPaperSnapshot = (tx: k.ReadTransaction, id: k.FactId) =>
    ops.readWorkbookPaperSnapshot(tx, id, ids => assertUnburned(tx, 'fact', ids));
  const readPaper = async (tx: k.ReadTransaction, id: k.FactId) => (await readPaperSnapshot(tx, id)).paper;
  const readPaperOrNull = async (tx: k.ReadTransaction, id: k.FactId): Promise<wb.WorkbookPaper | null> =>
    (await factType(tx, id)) === wb.workbookPaperType ? readPaper(tx, id) : null;
  const sourceView = (read: k.ReadContext, id: string) => ops.readWorkbookSourceView(read, id);

  const saveBank = async (tx: k.DbTransaction, input: unknown): Promise<{ id: k.FactId }> => {
    const prep = ops.prepareWorkbookBankSave(input);
    await assertUnburned(tx, 'fact', prep.unburnedIds);
    const previous = (
      (await readRecordedCommand(tx, prep.commandKey))?.input as { input?: { savedAt?: string; bankDraft?: { partEdges?: k.JsonObject } } } | undefined
    )?.input;
    try {
      if (prep.refIds.length) await assertUnburned(tx, 'fact', prep.refIds);
      const edges = previous ? previous.bankDraft?.partEdges : await workbookPartEdges(tx, prep.refIds);
      const draft = edges && Object.keys(edges).length ? { ...prep.bankDraft, partEdges: edges } : prep.bankDraft;
      const receipt = await boundActivity(tx, true)({
        purpose: storagePurpose, id: prep.commandKey, type: wb.saveWorkbookPaperCommand,
        deletionWatermark: prep.deletionWatermark,
        input: { id: prep.paperId, bankDraft: draft, savedAt: previous?.savedAt ?? new Date().toISOString() },
      });
      if (receipt.state !== 'done' || !receipt.wrote.some(ref => ref.id === prep.paperId)) throw new hc.RequestError(409, '试卷发放未完成。');
      await readPaper(tx, prep.paperId);
      return { id: prep.paperId };
    } catch (error) {
      ops.mapWorkbookBankSaveError(error);
    }
  };
  const formalAssessment = async (tx: k.ReadTransaction, paper: wb.WorkbookPaper, ref: { id: k.FactId; rev: k.Revision }) => {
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
        catch (error) { ops.mapWorkbookReadFailure(error, '找不到已发放的后测。', '后测当前不可读取。'); }
      }
      const base = (await ops.loadWorkbookDetail(
        tx, paperId, await readPaperSnapshot(tx, paperId),
        capsules.questions(tx), (frozen, ref) => formalAssessment(tx, frozen, ref),
      )) as WorkbookDetailWithAssessment;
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
    correct: (paperId: string, attemptId: string, input: Record<string, unknown>, deletionWatermark: string) => {
      const data = ops.parseWorkbookCorrectionInput(paperId, attemptId, input);
      return host.lockedTx(async tx => {
        await assertDeletionWatermark(tx, deletionWatermark);
        return ops.runWorkbookCorrection(
          tx, data, attemptId,
          async (paper, ref) => (await formalAssessment(tx, paper, ref))?.result,
          (id, target) => boundActivity(tx)({
            purpose: storagePurpose, deletionWatermark, id: k.commandId(id), type: recordWorkbookCorrection, input: { id, data: target },
          }),
        );
      });
    },
    issueBank: (
      tx: k.DbTransaction,
      input: { requestId: string; questionRefs: readonly { id: k.FactId; rev: k.Revision }[]; deletionWatermark?: string },
    ) =>
      saveBank(tx, {
        requestId: input.requestId, title: '题库练习', deletionWatermark: input.deletionWatermark ?? '0',
        questions: input.questionRefs.map(sourceQuestionRef => ({ sourceQuestionRef })),
      } satisfies k.Json),
    list: (): Promise<wb.WorkbookSummary[]> => host.snapshot(async tx => {
      const read = hc.storageRead(tx);
      return readWorkbookSummaries(
        await ops.listWorkbookPaperIds(tx), await readWorkbookAttempts(tx, read, k.isFactUnavailable),
        id => readPaper(tx, id), id => sourceView(read, id), workbookUnavailable,
      );
    }),
    preSubmitPitfalls: (id: string, options: WorkbookPreSubmitReadOptions = {}) =>
      host.snapshot(tx => readWorkbookPreSubmitPitfalls(tx, paperIdOf(id), { ...preSubmit, ...options })),
    async examTimeValue(paperValue: string, attemptValue: string, access: WorkbookExamTimeValueAccess = {}): Promise<ExamTimeValueView> {
      const [paperId, attemptId] = [paperIdOf(paperValue), ops.workbookFactIdOf(attemptValue, '找不到这次作答。')];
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
      return { revision, title: paper.title, questions: wb.workbookQuestionsView(paper) };
    }),
    recordPresentation: (id: string, input: unknown) => host.lockedTx(tx => ops.runWorkbookPresentation(
      tx, id, input,
      async (key, data) => {
        await boundActivity(tx)({ purpose: storagePurpose, id: key, type: recordWorkbookPresentationCommand, input: { id: key, data } });
      },
    )),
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
        const misconceptions = matchWorkbookMisconceptions(
          misconceptionFacts, row.fact.ref.id, item.itemId, subW, mf => busWitnessOf(mf, 'following'),
        );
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
        const ref = hc.stableId('recurring-error-cluster', current.id, String(current.rev), entry.questionId);
        return { ...entry, recurringErrorCluster: formatWorkbookErrorCluster(ref, cluster, paperTitles) };
      }));
    }),
    async save(input: unknown): Promise<WorkbookDetailWithAssessment> {
      if (includesBankReferences(input)) return get((await host.lockedTx(tx => saveBank(tx, input))).id);
      const { paperId, commandKey, draft, expectedIntakeRev } = ops.prepareWorkbookSavePaper(input, prepareWorkbookRelease);
      const existing = await host.snapshot(tx => readPaperOrNull(tx, paperId));
      if (existing) {
        ops.assertSameWorkbookDraft(existing, draft);
        return get(paperId);
      }
      if (draft.materialId !== null && !(await host.snapshot(async tx => (await sourceView(hc.storageRead(tx), draft.materialId!)).available))) {
        throw new hc.RequestError(400, '来源材料不存在或当前不可读取。');
      }
      try {
        await handle({
          purpose: storagePurpose, id: commandKey, type: wb.saveWorkbookPaperCommand,
          input: { id: paperId, data: { ...draft, savedAt: new Date().toISOString() }, ...(expectedIntakeRev === undefined ? {} : { expectedIntakeRev }) },
        });
      } catch (error) {
        await ops.handleWorkbookSavePaperError(error, draft, () => host.snapshot(tx => readPaperOrNull(tx, paperId)));
      }
      return get(paperId);
    },
    uploadAttachment(paperValue: string, input: Parameters<typeof ops.prepareWorkbookAttachmentRequest<Buffer>>[1]) {
      if (!capture) throw new hc.RequestError(500, '原件存储模块未启用。');
      const { paperId, explicitWatermark, prepared, originalId, cmdId } = ops.prepareWorkbookAttachmentRequest(paperValue, input, newUlid());
      const sha256 = hc.digest(input.bytes);
      return host.lockedTx(async tx => {
        try {
          return await objects.withOriginal(
            originalId, input.bytes, { name: prepared.name, mediaType: prepared.mimeType, size: prepared.size, sha256 },
            async (_, install) => {
              await assertUnburned(tx, 'fact', [paperId, originalId]);
              await assertUnburned(tx, 'command', [cmdId]);
              if (explicitWatermark !== undefined) await assertDeletionWatermark(tx, explicitWatermark);
              const watermark = explicitWatermark ?? (await readDeletionWatermark(tx));
              const { paper } = await readPaperSnapshot(tx, paperId);
              const prior = await readRecordedCommand(tx, cmdId);
              const existing = prior ? await hc.storageRead(tx).fact(originalId, { mode: 'following' }) : null;
              const { envelope, receipt } = ops.buildWorkbookAttachmentCapture({
                paper, paperId, originalId, prepared, sha256, prior, captureCommandType: captureSourceCommand, existing,
              });
              const saved = await host.boundHandler([capture], hc.createStudioCommandHooks(), tx)({
                purpose: storagePurpose, type: captureSourceCommand, id: cmdId,
                ...(explicitWatermark === undefined ? {} : { deletionWatermark: explicitWatermark }),
                input: { id: originalId, envelope, purpose: [...prepared.purpose] },
              });
              if (saved.state !== 'done') throw new hc.RequestError(409, '附件保存未完成。');
              if (!prior) await install();
              return { watermark, receipt };
            },
          );
        } catch (error) {
          ops.mapWorkbookAttachmentUploadError(error);
        }
      });
    },
    async submit(id: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const prepared = ops.prepareWorkbookSubmit(id, input, new Date().toISOString());
      const deletionWatermark = hc.submittedWatermark(input);
      await host.lockedTx(async tx => {
        try {
          await assertUnburned(tx, 'fact', [prepared.attemptId, prepared.paperId, ...prepared.attachmentIds]);
          await assertDeletionWatermark(tx, deletionWatermark);
          const snapshot = await readPaperSnapshot(tx, prepared.paperId);
          const sealed = Boolean(snapshot.pending) || (await isPracticeWorkbook(tx, prepared.paperId));
          const existing = await ops.readWorkbookAttemptOrNull(tx, prepared.attemptId);
          const legacyReplay = !prepared.versioned && existing !== null && existing.paperRev === undefined;
          if (!sealed) await assertUnburned(tx, 'command', [legacyReplay ? prepared.legacyCommand : prepared.versionedCommand]);
          const recorded = !sealed && !legacyReplay
            ? await readRecordedCommand(tx, prepared.versionedCommand)
            : existing && prepared.data.preSubmitRevisions !== undefined
              ? await readRecordedCommand(tx, prepared.legacyCommand)
              : undefined;
          const action = await ops.verifyWorkbookSubmit(
            tx, { prepared, deletionWatermark, snapshot, sealed, existing, legacyReplay, recorded }, frozenSubmission,
          );
          if (action.kind !== 'submit') return;
          if (action.pending) {
            await submitWithPracticeCustody(host.boundDb(tx), activity, hooks, prepared.paperId, {
              ...action.request, input: action.request.input as k.Json, learner: hc.studioLearner,
            });
          } else {
            await host.boundHandler([activity], hooks, tx, {
              bindCommandRead: (inner, _, base) =>
                bindPreSubmitRevisionWitness(base, { verify: check => verifyWorkbookPreSubmitRevision(inner, check, preSubmit) }),
            })({ ...action.request, input: action.request.input as k.Json });
          }
        } catch (error) {
          ops.mapWorkbookSubmitError(error);
        }
      });
      return get(prepared.paperId);
    },
    /** 多步推导原位单步修补：保留父提交修订，弱证据标记（assisted_weak，PRD 承诺 #9），返回重验后的 stepVerdicts。 */
    async repairStep(paperValue: string, attemptValue: string, input: unknown, deletionWatermark: string) {
      const [paperId, attemptId] = [paperIdOf(paperValue), ops.workbookFactIdOf(attemptValue, '找不到这次作答。')];
      const row = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
      const repairedStepIndex = typeof row.repairedStepIndex === 'number' && Number.isSafeInteger(row.repairedStepIndex) ? row.repairedStepIndex : -1;
      const revisedStepText = typeof row.revisedStepText === 'string' ? row.revisedStepText : '';
      const minimalQuestion = typeof row.minimalQuestion === 'string' ? row.minimalQuestion : undefined;
      const result = await host.lockedTx(async tx => {
        await assertDeletionWatermark(tx, deletionWatermark);
        const original = await hc.storageRead(tx).fact(attemptId, { mode: 'following' });
        if (original.type !== wb.workbookAttemptType) throw new hc.RequestError(404, '找不到这次作答。');
        const attempt = wb.workbookAttempt(original.value);
        const itemId = typeof row.itemId === 'string' ? row.itemId : '';
        const answerText = typeof attempt.answers[itemId] === 'string' ? String(attempt.answers[itemId]) : '';
        const originalSteps = answerText.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(step => ({ step }));
        if (!itemId || originalSteps.length < 2) throw new hc.RequestError(409, '这道题没有多步推导可修补。');
        const repair = buildStepRepairRevisionInput({
          parentSubmissionId: attemptId, repairedStepIndex, originalSteps, revisedStepText,
        });
        const correction = await ops.runWorkbookCorrection(
          tx, ops.parseWorkbookCorrectionInput(paperValue, attemptValue, {
            attemptRev: original.ref.rev, itemId, correctedAnswer: repair.revisionText, requestId: row.requestId,
          }),
          attemptId,
          async (paper, ref) => (await formalAssessment(tx, paper, ref))?.result,
          (id, target) => boundActivity(tx)({
            purpose: storagePurpose, deletionWatermark, id: k.commandId(id), type: recordWorkbookCorrection, input: { id, data: target },
          }),
        );
        return { original, repair, correction, itemId, originalSteps };
      });
      const repairedValid = Boolean(result.correction.verdict === 'correct' || result.correction.verdict === 'partial');
      // 钉死的分歧点就是本次修补的步序 k：k 之前步骤有效，k 为分歧/修补步。
      // k 之后的下游步骤不做方法正确性的乐观猜测（承诺 #4「不知道」是合法值），留给后续重评。
      const pinnedSteps = result.originalSteps.map((step, i) =>
        i < result.repair.repairedStepIndex ? { ...step, valid: true } : i === result.repair.repairedStepIndex ? { ...step, valid: false } : step);
      const base = buildDerivationEcfView({ steps: pinnedSteps, minimalQuestion, parentSubmissionId: result.original.ref.id });
      return {
        parentSubmissionId: String(result.original.ref.id), parentSubmissionRev: result.original.ref.rev,
        repairedStepIndex: result.repair.repairedStepIndex, correctionId: result.correction.id,
        revisionText: result.repair.revisionText, evidenceTrack: result.repair.evidenceTrack,
        assistedAfterFeedback: result.repair.assistedAfterFeedback, independentStrongEvidence: result.repair.independentStrongEvidence,
        stepVerdicts: revalidateRepairedChain(base.stepVerdicts, result.repair.repairedStepIndex, repairedValid),
        firstDivergenceStep: base.firstDivergenceStep, minimalQuestion: base.minimalQuestion,
      };
    },
    async assess(paperValue: string, attemptValue: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const { paperId, attemptId, request } = ops.parseWorkbookAssessmentParams(paperValue, attemptValue, input);
      const selected = await host.snapshot(async tx =>
        ops.selectWorkbookRubricAssessment(tx, paperId, await readPaper(tx, paperId), attemptId, request.questionId),
      );
      const settings = await hc.loadSettings('assessment');
      ops.validateWorkbookRubricRoute({
        request, inputRoute: (input as Record<string, unknown>).route, settings,
        routeMatches: route => hc.routeMatchesInput(route, settings),
      });
      const prior = selected.existing;
      if (prior && (prior.verdict !== 'pending' || prior.requestId === request.requestId)) return get(paperId);
      const generation = prior?.id ?? hc.stableId(
        'rubric-input', JSON.stringify(selected.manifest.inputs), request.providerBaseUrl, request.publicSearchQuery ?? '',
      );
      const runAssessmentEffect: NonNullable<Parameters<typeof assessWithAgent>[1]['runEffect']> = async (step, invoke) => {
        const desc = ops.buildWorkbookRubricEffectInput({
          attemptId, paperId, question: selected.question, request, baseUrl: settings.baseUrl, step, generation,
        });
        const authorize = async (tx: k.DbTransaction) => {
          const current = await hc.loadSettings('assessment');
          ops.validateWorkbookRubricPreSend({
            sameProvider: hc.sameActiveProvider(settings, current), sameApiKey: current.apiKey === settings.apiKey,
            isSearchStep: step.provider === 'tool:exa_search', allowSearch: current.allowSearch,
            sameExaKey: current.exaApiKey === settings.exaApiKey, manifestValid: await manifestValid(tx, selected.manifest),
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
        ...(wb.workbookCritiqueDefinition(String(selected.question.rubric))
          ? { critique: wb.workbookCritiqueDefinition(String(selected.question.rubric))! }
          : {}),
      }, {
        provider: settings, runEffect: runAssessmentEffect, requireDispatch: true,
        allowSearch: settings.allowSearch, exaApiKey: settings.exaApiKey,
        ...(request.publicSearchQuery ? { publicSearchQuery: request.publicSearchQuery } : {}),
      }).then(
        assessed => ops.resolveWorkbookRubricResult(
          {
            ...assessed,
            // 量规计分题保留原有计分路径；双轨批注只用于不打分的开放作答。
            ...(assessed.critiqueRaw !== undefined && assessed.score === undefined ? { critique: assessed.critiqueRaw } : {}),
          },
          selected.answer,
        ),
        error => ops.classifyWorkbookRubricError(error, err => err instanceof TeachingError),
      );
      const publication = ops.buildWorkbookRubricPublication({
        attemptId, paperId, assessmentId: selected.assessmentId, generation, question: selected.question, request, result,
        assessedAt: new Date().toISOString(), priorId: prior?.id,
        route: {
          providerBaseUrl: settings.baseUrl, requestedModel: settings.model,
          providerProtocol: settings.protocol, providerId: settings.activeProviderId,
        },
      });
      await host.lockedTx(async tx => {
        if (!(await manifestValid(tx, selected.manifest))) throw new hc.RequestError(409, '本次批改依据已经变化。');
        if ((await allAssessments(tx, paperId, selected.assessmentId)).get(attemptId)?.[0]?.id !== prior?.id) return;
        await tx.withLearnerWrite(tick => k.storeSettledValue(tx, tick, { ...publication, manifest: selected.manifest }, hooks));
      });
      return get(paperId);
    },
    async recheckCritique(paperValue: string, attemptValue: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const { paperId, attemptId, request } = ops.parseWorkbookCritiqueRecheckParams(paperValue, attemptValue, input);
      const selected = await host.snapshot(async tx =>
        ops.selectWorkbookRubricAssessment(tx, paperId, await readPaper(tx, paperId), attemptId, request.questionId),
      );
      const prior = selected.existing;
      if (!prior?.critique) throw new hc.RequestError(409, '这次批改没有可复核的双轨批注，请先完成整题批改。');
      const check = prior.critique.verifiableChecks.find(entry => entry.checkId === request.checkId);
      if (!check) throw new hc.RequestError(404, '找不到这条可核验硬核查。');
      const settings = await hc.loadSettings('assessment');
      ops.validateWorkbookRubricRoute({
        request, inputRoute: (input as Record<string, unknown>).route, settings,
        routeMatches: route => hc.routeMatchesInput(route, settings),
      });
      const generation = hc.stableId('rubric-recheck', prior.id, request.requestId);
      const runAssessmentEffect: NonNullable<Parameters<typeof assessWithAgent>[1]['runEffect']> = async (step, invoke) => {
        const desc = ops.buildWorkbookRubricEffectInput({
          attemptId, paperId, question: selected.question, request, baseUrl: settings.baseUrl, step, generation,
        });
        const authorize = async (tx: k.DbTransaction) => {
          const current = await hc.loadSettings('assessment');
          ops.validateWorkbookRubricPreSend({
            sameProvider: hc.sameActiveProvider(settings, current), sameApiKey: current.apiKey === settings.apiKey,
            isSearchStep: false, allowSearch: false, sameExaKey: true, manifestValid: await manifestValid(tx, selected.manifest),
          });
        };
        const effect = await runEffect(
          db, { learner: hc.studioLearner, ownerKind: 'session', ownerId: attemptId, ...desc },
          (id, checkDispatch) => {
            const dispatch: TeachingDispatch = send =>
              hc.dispatchLockedEffect(db, hc.studioLearner, checkDispatch, authorize, send, started => started);
            return step.provider.startsWith('tool:') ? dispatch(() => invoke(id)) : invoke(id, dispatch);
          },
          authorize, selected.independent ? { manifest: selected.manifest } : undefined,
        );
        return ops.unwrapWorkbookRubricEffect(effect) as Awaited<ReturnType<typeof invoke>>;
      };
      const assessed = await assessWithAgent({
        question: formatQuestionPromptWithSharedMaterials(selected.question),
        answer: request.revisedAnswer, rubric: String(selected.question.rubric),
        critique: { verifiableChecks: [{ checkId: check.checkId, label: check.label }], focusCheckId: check.checkId },
      }, { provider: settings, runEffect: runAssessmentEffect, requireDispatch: true }).catch((error: unknown) => {
        if (error instanceof TeachingError) throw new hc.RequestError(502, error.message);
        throw error;
      });
      if (!assessed.critiqueRaw) throw new hc.RequestError(502, '单点复核未返回可核对的批注，原批注已保留。');
      const assessedAt = new Date().toISOString();
      const result = ops.mergeWorkbookCritiqueRecheck(prior, check.checkId, assessed.critiqueRaw, request.revisedAnswer, assessedAt);
      const publication = ops.buildWorkbookRubricPublication({
        attemptId, paperId, assessmentId: selected.assessmentId, generation, question: selected.question, request, result,
        assessedAt, priorId: prior.id,
        route: {
          providerBaseUrl: settings.baseUrl, requestedModel: settings.model,
          providerProtocol: settings.protocol, providerId: settings.activeProviderId,
        },
      });
      await host.lockedTx(async tx => {
        if (!(await manifestValid(tx, selected.manifest))) throw new hc.RequestError(409, '本次复核依据已经变化。');
        if ((await allAssessments(tx, paperId, selected.assessmentId)).get(attemptId)?.[0]?.id !== prior.id) return;
        await tx.withLearnerWrite(tick => k.storeSettledValue(tx, tick, { ...publication, manifest: selected.manifest }, hooks));
      });
      return get(paperId);
    },
  };
}
