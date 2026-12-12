import { randomBytes } from 'node:crypto';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { createPythonDeriverHost, type PythonDeriverHost } from '@mangekyo/python-deriver';
import type { TeachingDispatch } from '@mangekyo/teaching';
import { assessWithAgent } from '@mangekyo/teaching/skills/assessment-skill';
import * as k from '@mangekyo/kernel/host-api';
import {
  assertDeletionWatermark, assertUnburned, deletionWatermark as readDeletionWatermark, newUlid,
  readFactType as factType, readRecordedCommand, runEffect, type LoadedModule,
} from '@mangekyo/kernel/host-api';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import {
  examTimeValueMethod, projectWorkbookExamTimeValue, unknownExamTimeValue, type ExamTimeValueView,
} from '@mangekyo/module-activity/views/exam-time-value';
import {
  helpExposureRequest, helpRef, sameHelpRef, type HelpPresentation, type HelpRef,
} from '@mangekyo/module-activity/views/help-exposure-values';
import {
  allAssessments, openWorkbookExamTimeValueBundle, verifyWorkbookExamTimeValueBundle,
  type AuthorizedExamTimeValueBundle, type WorkbookExamTimeValueAccess,
} from '@mangekyo/module-activity/views/learning-attempt-read';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import {
  bindPreSubmitRevisionWitness, busWitnessOf, collectPreSubmitRuleBasis, openFrozenPreSubmitPaper, type PreSubmitRevisionCheck,
} from '@mangekyo/module-activity/views/pre-submit-revision';
import { formalItemErrorStage, type AssessmentResult } from '@mangekyo/module-activity/views/assessment-values';
import {
  buildDerivationEcfView, buildStepRepairRevisionInput, revalidateRepairedChain,
} from '@mangekyo/module-activity/views/derivation-ecf';
import { posttestIssuanceType } from '@mangekyo/module-activity/views/retention-posttest';
import {
  feedbackOf, isWorkbookUnavailable as isContextUnavailable, questionOf,
} from '@mangekyo/module-activity/views/workbook-read-helpers';
import { scoredFormalOutcome } from '@mangekyo/module-activity/views/workbook';
import { selectWorkbookTrace, type WorkbookTraceProof } from '@mangekyo/module-activity/views/workbook-backtrace-values';
import { includesBankReferences } from '@mangekyo/module-activity/views/workbook-bank';
import { workbookCapsuleHandles, type CapsuleHandle } from '@mangekyo/module-activity/views/workbook-context-handles';
import * as cr from '@mangekyo/module-activity/views/workbook-context-read';
import { recordWorkbookCorrection } from '@mangekyo/module-activity/views/workbook-correction-values';
import * as ops from '@mangekyo/module-activity/views/workbook-operations';
import { recordWorkbookPresentationCommand } from '@mangekyo/module-activity/views/workbook-presentation-values';
import { workbookReadingContext, workbookReadingMount } from '@mangekyo/module-activity/views/workbook-presentation';
import * as wb from '@mangekyo/module-activity/views/workbook-values';
import {
  formatWorkbookErrorCluster, matchWorkbookMisconceptions, projectWorkbookReview, readWorkbookAttempts,
  readWorkbookSummaries, type ReviewEntry,
} from '@mangekyo/module-activity/views/workbook-views';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { captureSourceCommand } from '@mangekyo/module-capture/views/source';
import { formatQuestionPromptWithSharedMaterials } from '@mangekyo/module-content/views/asset-contract';
import { assemblePreSubmitRule, selectAuthorizedPreSubmitItems } from '@mangekyo/module-learner/views/diagnosis-slice';
import {
  projectPreSubmitPitfalls, type PreSubmitPitfall, type PreSubmitPitfallInput, type PreSubmitPitfallRead,
} from '@mangekyo/module-learner/views/pre-submit-pitfalls';
import {
  recurringErrorCluster, type RecurringErrorItemRef, type RecurringErrorRead,
} from '@mangekyo/module-learner/views/recurring-error-cluster';
import * as hc from '../core/index.ts';
import { readCurrentQuestionVerification, workbookPartEdges } from '../knowledge/iqdb.ts';
import { openKnowledgeEdge, resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import {
  isWorkbookExternalSource, retentionPurpose, selectedWorkbookRead, studioWorkbookEvidence,
} from '../knowledge/posttest-reads.ts';
import { isPracticeWorkbook, submitWithPracticeCustody } from './sealed-practice.ts';
import { asRecord, assertDone, externalScope, manifestValid, openFact, verdictFromScore } from './shared.ts';
import { loadPaperHintsAndTakeaways } from './takeaway.ts';
import {
  frozenSubmission, openWorkbookAssessment, prepareWorkbookRelease,
} from './workbook-assessment.ts';
import { readWorkbookAssessment } from '../core/workbook-assessment-read.ts';

type FactReader = Pick<k.ReadContext, 'fact'>;
export type WorkbookQuestionWithContext = wb.WorkbookQuestionView & { readingContext?: CapsuleHandle[] };
export type WorkbookContextAuthority = {
  activePosttest?: (tx: k.ReadTransaction, id: k.FactId) => Promise<{ mount: cr.BoundWorkbookMount; paper: wb.WorkbookPaper }>;
  backtrace?: (
    tx: k.ReadTransaction, local: FactReader, facts: ReturnType<typeof k.snapshotFactReaders>,
  ) => (
    target: { paper: HelpRef; itemId: string; question: HelpRef; attemptRef?: HelpRef },
  ) => Promise<readonly WorkbookTraceProof[] | null>;
};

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
        if (sameHelpRef(checked.ref, ref)) root = checked;
      }
      return root && { ...ref, accessEpoch: root.accessEpoch };
    };
    return {
      sourceFor, backtraceFor, reopenQuestion,
      edgesFor: cr.memoWorkbookRead(
        (question: HelpRef, use: string) => cr.workbookCapsuleLinkCandidates(tx, question, knowledgeEdgeType, use),
      ),
    };
  };

  const discover = async (
    tx: k.ReadTransaction, { sourceFor, backtraceFor, edgesFor, reopenQuestion }: ReturnType<typeof capsuleReads>,
    mount: cr.BoundWorkbookMount, item: wb.WorkbookQuestion, external?: k.ExternalSourceCheck, requested?: string, collect = false,
  ) => {
    const handles: CapsuleHandle[] = [];
    const use = mount.issuance ? retentionPurpose : storagePurpose;
    const category = requested && capsuleHandles.kind(requested, mount, item.id);
    if (!item.sourceQuestionRef || (requested && !category)) return { handles };
    const question = helpRef(item.sourceQuestionRef);
    const edges = category === 'backtrace' ? [] : await edgesFor(question, use);
    const pages = new Set<k.FactSnapshot>();
    const choices: (readonly (readonly k.FactSnapshot[])[])[] = [];
    const check = collect ? undefined : external;
    const backtrace = async () => {
      const { local, project } = await backtraceFor(use);
      const proofs = await project?.({
        paper: mount.paper, itemId: item.id, question, ...(mount.attemptRef ? { attemptRef: mount.attemptRef } : {}),
      }) ?? [];
      const refFor = (trace: WorkbookTraceProof) =>
        capsuleHandles.seal('backtrace', mount, item.id, [question, trace.content, trace.witnesses]);
      const trace = await selectWorkbookTrace(proofs, local, isWorkbookExternalSource, async options => {
        if (check?.choose) return check.choose(options);
        const index = options.findIndex(proof => proof.length === 0);
        if (index >= 0) return index;
        choices.push(options);
        return undefined;
      }, requested ? proof => refFor(proof) === requested : undefined).catch(error => {
        if (!isContextUnavailable(error)) throw error;
      });
      if (!trace || choices.length) return;
      const ref = refFor(trace);
      if (ref !== requested) return { ref };
      return { ref, card: { kind: 'backtrace' as const, text: trace.text, content: trace.content, basis: trace.witnesses } };
    };
    const paperCapsule = async (kind: 'archetype' | 'external') => {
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
      const found = await cr.openWorkbookPaperCapsule(
        tx.learner, use, read, question, edges, kind, requested,
        binding => capsuleHandles.seal(kind, mount, item.id, binding), reopenQuestion,
      );
      return pending ? undefined : found;
    };
    const kinds = category ? [category] : external ? cr.workbookCapsuleKinds : cr.localWorkbookCapsuleKinds;
    for (const kind of kinds) {
      const found = kind === 'backtrace' ? await backtrace() : await paperCapsule(kind);
      if (!found) continue;
      handles.push({ kind, ref: found.ref });
      if (found.card) return { handles, card: found.card };
    }
    if (collect && external) {
      for (const fact of pages) await external(fact);
      for (const group of choices) await external.choose?.(group);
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
  const guardContext = (error: unknown): never => {
    if (isContextUnavailable(error)) return denied();
    throw error;
  };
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
      return externalScope(db, { signal }).read(async (tx, check) => {
        const { mount, paper } = await resolveMount(tx, hc.storageRead(tx), id, target.paperRev, target.attemptRef);
        const reads = capsuleReads(tx);
        const items = await Promise.all(
          paper.questions.map(async item => ({ itemId: item.id, readingContext: (await discover(tx, reads, mount, item, check)).handles })),
        );
        return { ...target, items: items.filter(item => item.readingContext.length) };
      }).catch(guardContext);
    },
    event: (id: k.FactId, input: Record<string, unknown>, signal: AbortSignal) => {
      const event = hc.parseRequest(() => workbookReadingContext(input), '帮助请求格式无效。');
      const prepare = async (tx: k.ReadTransaction, check: k.ExternalSourceCheck, collect: boolean) => {
        const read = hc.storageRead(tx);
        const { mount, paper } = await resolveMount(tx, read, id, event.paperRev, event.attemptRef);
        const item = questionOf(paper, event.itemId);
        if (!item || (event.phase === 'opened' && !(await cr.verifyWorkbookQuestionPermit(tx, read, event.permit, mount, item.id))))
          return denied();
        const { card } = await discover(tx, capsuleReads(tx), mount, item, check, event.ref, collect);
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
      return externalScope(db, { signal }).publishAfterChecks(prepare, async (tx, prepared) => {
        if (!prepared) return denied();
        const { openingId, displayRef, presentation, card } = prepared;
        const eventId = event.phase === 'opened' ? openingId : k.factId(hc.stableId('paper-capsule-display', openingId));
        signal.throwIfAborted();
        const receipt = await host.boundHandler([activity], hooks, tx)({
          ...helpExposureRequest(eventId, { ...presentation, kind: event.phase }), purpose: prepared.purpose,
        });
        if (receipt.state !== 'done' || receipt.wrote[0]?.id !== eventId) return denied();
        return event.phase === 'opened' ? { kind: card.kind, text: card.text, displayRef } : { recorded: true };
      }).catch(guardContext);
    },
  };
}

import {
  type PitfallRule, type PreSubmitPitfallRuleCandidate, type WorkbookPreSubmitAuthority, type WorkbookPreSubmitReadOptions,
} from '../knowledge/workbook-pre-submit.ts';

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
type ClusterView = ReturnType<typeof formatWorkbookErrorCluster>;
export type ReviewErrorCluster = {
  readonly ref: string;
  readonly count: number;
  readonly anchors: ReadonlyArray<Readonly<ClusterView['anchors'][number]>>;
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

const readPaperSnapshot = (tx: k.ReadTransaction, id: k.FactId) =>
  ops.readWorkbookPaperSnapshot(tx, id, ids => assertUnburned(tx, 'fact', ids));
const readPaper = async (tx: k.ReadTransaction, id: k.FactId) => (await readPaperSnapshot(tx, id)).paper;
const readPaperOrNull = async (tx: k.ReadTransaction, id: k.FactId): Promise<wb.WorkbookPaper | null> =>
  (await factType(tx, id)) === wb.workbookPaperType ? readPaper(tx, id) : null;

const formalAssessment = async (tx: k.ReadTransaction, paper: wb.WorkbookPaper, ref: { id: k.FactId; rev: k.Revision }) => {
  if (!paper.assessmentRelease) return;
  const view = await readWorkbookAssessment(tx, paper.assessmentRelease, ref);
  return { view, result: 'result' in view ? view.result : undefined };
};

async function visiblePaperHints(tx: k.ReadTransaction, paperId: k.FactId, base: WorkbookDetailWithAssessment) {
  const submitted = new Set(base.attempts.flatMap(attempt =>
    attempt.paperRev === base.revision && attempt.submittedAt ? attempt.questions.map(q => q.id) : [],
  ));
  const { l0Sources, hintLadders, masterFirst30s } = await loadPaperHintsAndTakeaways(tx, paperId, base.questions, submitted);
  return {
    ...(Object.keys(l0Sources).length ? { l0Sources } : {}),
    ...(Object.keys(hintLadders).length ? { hintLadders } : {}),
    ...(Object.keys(masterFirst30s).length ? { masterFirst30s } : {}),
  };
}

type ReviewAttempt = Awaited<ReturnType<typeof readWorkbookAttempts>>[number];

function reviewHistory(attempts: readonly ReviewAttempt[]) {
  const attemptById = new Map<k.FactId, ReviewAttempt>();
  const paperTitles = new Map<string, string>();
  const latestByKey = new Map<string, ReviewAttempt>();
  const defaultHistory: RecurringErrorItemRef[] = [];
  for (const row of attempts) {
    const { paperId, paper, feedback } = row.attempt;
    attemptById.set(row.id, row);
    paperTitles.set(paperId, paper.title);
    const submission = busWitnessOf(row.fact, 'pinned');
    for (const { questionId: itemId } of feedback) {
      const key = `${paperId}/${itemId}`;
      if (!latestByKey.has(key)) latestByKey.set(key, row);
      defaultHistory.push({ submission, itemId });
    }
  }
  return { attemptById, paperTitles, latestByKey, defaultHistory };
}

function reviewMistake(
  { attempt, appeals }: ReviewAttempt, feedback: wb.WorkbookAttempt['feedback'][number],
  rubric: wb.WorkbookRubricAssessmentView | undefined, formal: AssessmentResult | undefined,
) {
  const { questionId } = feedback;
  const scored = !rubric && feedback.result === 'pending' && formal
    ? scoredFormalOutcome(attempt.paper, questionId, formal.outcomes) : undefined;
  const appeal = appeals?.get(questionId);
  const verdict = appeal?.verdict ?? rubric?.verdict ?? (scored && scored.maximum > 0 ? verdictFromScore(scored) : feedback.result);
  if (verdict !== 'incorrect') return;
  return { stage: appeal ? undefined : (rubric?.errorStage ?? formalItemErrorStage(formal?.outcomes, questionId) ?? feedback.errorStage) };
}

async function readWorkbookReview(tx: k.ReadTransaction, preSubmit?: WorkbookPreSubmitAuthority): Promise<WorkbookReviewEntry[]> {
  const read = hc.storageRead(tx);
  const [attempts, assessments] = await Promise.all([readWorkbookAttempts(tx, read, k.isFactUnavailable), allAssessments(tx)]);
  const { attemptById, paperTitles, latestByKey, defaultHistory } = reviewHistory(attempts);
  const reviewResult = cr.memoWorkbookRead(async (id: k.FactId, rev: k.Revision) => {
    const row = attemptById.get(id);
    return row?.rev === rev ? (await formalAssessment(tx, row.attempt.paper, { id, rev }))?.result : undefined;
  });
  const entries = await projectWorkbookReview(
    attempts, assessments,
    pid => readPaperOrNull(tx, k.factId(pid)).then(Boolean, error => (workbookUnavailable(error) ? false : Promise.reject(error))),
    (_, ref) => reviewResult(ref.id, ref.rev),
  );
  if (!entries.length) return [];
  const use = preSubmit?.purpose ?? storagePurpose;
  const maySend: WorkspaceSourceRecipient = preSubmit?.maySend ?? (() => true);
  const scope: RecurringErrorRead['scope'] = { learner: tx.learner, purpose: use, recipient: preSubmit?.recipient ?? 'learner' };
  const authorized = k.snapshotFactReaders(tx)(use, maySend);
  const observedThrough = await k.readLearnerClock(tx);
  const asOfAt = new Date().toISOString();
  const evidence = studioWorkbookEvidence(use, maySend);
  const birthOf = cr.memoWorkbookRead((ref: k.FactSnapshot['ref']) => readActivitySubmissionBirth(tx, ref, wb.workbookAttemptType));
  const misconceptionFacts = preSubmit?.openItem ? [] : (await Promise.all(
    (await k.listActiveFactsByTypes(tx, { types: ['companion.memoryAssertion'], purpose: use, limit: 40 }))
      .rows.map(r => openFact(authorized, r.id)),
  )).filter((f): f is k.FactSnapshot => Boolean(f && (f.value as { kind?: unknown })?.kind === 'misconception'));
  const questionEvidence = async (source: wb.WorkbookSourceQuestionRef | undefined, through: k.Tick) => {
    if (!source) return { concepts: [], question: undefined };
    const links = await evidence.readItemConceptLinks(tx, source, through, edgeId =>
      openKnowledgeEdge(tx, edgeId, { recipient: 'workspace', purpose: use, maySend }),
    );
    const concepts = (await Promise.all(links.map(l => openFact(authorized, k.factId(l.conceptId)))))
      .filter((f): f is k.FactSnapshot =>
        Boolean(f && f.type === 'content.asset' && (f.value as { kind?: unknown })?.kind === 'concept'),
      );
    const question = await openFact(authorized, k.factId(source.id), { mode: 'pinned', rev: source.rev });
    return { concepts, question };
  };
  const independentMistake = async ({ submission, itemId }: RecurringErrorItemRef) => {
    const row = attemptById.get(submission.id);
    if (!row) return;
    const q = questionOf(row.attempt.paper, itemId);
    const feedback = feedbackOf(row.attempt, itemId);
    if (!q || !feedback) return;
    const paperFact = await openFact(authorized, k.factId(row.attempt.paperId));
    if (!paperFact) return;
    const birth = await birthOf(row.fact.ref);
    if (!birth) return;
    const paper = { id: paperFact.ref.id, rev: row.attempt.paperRev ?? paperFact.ref.rev };
    const { independent } = await evidence.readPreSubmitIndependence(tx, paper, itemId, row.fact.ref, birth.tick);
    if (!independent) return;
    const rubric = assessments.get(row.id)?.find(v => v.questionId === itemId);
    const mistake = reviewMistake(row, feedback, rubric, await reviewResult(row.id, row.rev));
    return mistake && { row, paperFact, birth, source: q.sourceQuestionRef, stage: mistake.stage };
  };
  const openItem: RecurringErrorRead['openItem'] = async (_scope, item, cutoff) => {
    const mistake = await independentMistake(item);
    if (!mistake) return;
    const { row, paperFact, birth, source, stage } = mistake;
    const { itemId } = item;
    const { concepts, question } = await questionEvidence(source, cutoff.observedThrough);
    const subW = busWitnessOf(row.fact, 'pinned');
    const activity = busWitnessOf(paperFact);
    const misconceptions = matchWorkbookMisconceptions(misconceptionFacts, row.fact.ref.id, itemId, subW, busWitnessOf);
    return {
      submission: subW, itemId, activity,
      source: question ? { ref: busWitnessOf(question, 'pinned'), itemId: 'question' } : { ref: activity, itemId },
      grade: subW, admittedAt: birth.tick, basis: [subW],
      event: {
        ref: row.fact.ref.id, rev: row.fact.ref.rev, occurred_at: row.attempt.submittedAt, concept_ids: concepts.map(f => f.ref.id),
        item_novelty: 'same', help_level: 'independent', outcome: 'incorrect', claim_ids: misconceptions.map(m => m.ref.id),
        ...(stage ? { error_stage: stage } : {}),
      },
      ...(stage && concepts[0]
        ? { evaluation: { ref: subW, concept: busWitnessOf(concepts[0]), basis: [subW] } } : {}),
      ...(misconceptions.length ? { misconceptions } : {}),
    };
  };
  const reader: RecurringErrorRead = {
    scope, openItem: preSubmit?.openItem ?? openItem,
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
}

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
  const saveBank = async (tx: k.DbTransaction, input: unknown, actor: 'learner' | 'companion' = 'learner') => {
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
        actor, purpose: storagePurpose, id: prep.commandKey, type: wb.saveWorkbookPaperCommand,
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
  const readAssessmentFor = (
    tx: k.ReadTransaction, { purpose, maySend }: WorkbookExamTimeValueAccess = {},
  ): Parameters<typeof openWorkbookExamTimeValueBundle>[3] => (release, ref, epochs) =>
    readWorkbookAssessment(tx, release, ref, { ...epochs, ...(purpose ? { purpose } : {}), ...(maySend ? { maySend } : {}) });

  const recordCorrection = (tx: k.DbTransaction, data: ReturnType<typeof ops.parseWorkbookCorrectionInput>, deletionWatermark: string) =>
    ops.runWorkbookCorrection(
      tx, data,
      async (paper, ref) => (await formalAssessment(tx, paper, ref))?.result,
      (id, target) => boundActivity(tx)({
        purpose: storagePurpose, deletionWatermark, id: k.commandId(id), type: recordWorkbookCorrection, input: { id, data: target },
      }),
    );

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
        try { return { detail: (await capsules.issued(tx, paperId)) as WorkbookDetailWithAssessment }; }
        catch (error) { ops.mapWorkbookReadFailure(error, '找不到已发放的后测。', '后测当前不可读取。'); }
      }
      const base = (await ops.loadWorkbookDetail(
        tx, paperId, await readPaperSnapshot(tx, paperId),
        capsules.questions(tx), (frozen, ref) => formalAssessment(tx, frozen, ref),
      )) as WorkbookDetailWithAssessment;
      if (base.sealedPractice) return { detail: base };
      const detail = { ...base, ...await visiblePaperHints(tx, paperId, base) };
      const bundles = new Map<string, AuthorizedExamTimeValueBundle>();
      const readAssess = readAssessmentFor(tx);
      for (const attempt of detail.attempts) {
        if (attempt.paperRev === undefined) continue;
        const bundle = await openWorkbookExamTimeValueBundle(tx, paperId, k.factId(attempt.id), readAssess);
        if (bundle) bundles.set(attempt.id, bundle);
      }
      return { detail, bundles };
    });
    if (!gathered.bundles) return gathered.detail;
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
        return recordCorrection(tx, data, deletionWatermark);
      });
    },
    issueCorrectionPractice: async (tx: k.DbTransaction, requestId: string, sourceQuestionRef: { id: k.FactId; rev: k.Revision }) =>
      saveBank(tx, {
        requestId, title: '订正后换数练习', deletionWatermark: await readDeletionWatermark(tx), questions: [{ sourceQuestionRef }],
      }, 'companion'),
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
        id => readPaper(tx, id), id => ops.readWorkbookSourceView(read, id), workbookUnavailable,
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
    review: () => host.snapshot(tx => readWorkbookReview(tx, preSubmit)),
    async save(input: unknown): Promise<WorkbookDetailWithAssessment> {
      if (includesBankReferences(input)) return get((await host.lockedTx(tx => saveBank(tx, input))).id);
      const { paperId, commandKey, draft, expectedIntakeRev } = ops.prepareWorkbookSavePaper(input, prepareWorkbookRelease);
      const existing = await host.snapshot(tx => readPaperOrNull(tx, paperId));
      if (existing) {
        ops.assertSameWorkbookDraft(existing, draft);
        return get(paperId);
      }
      const { materialId } = draft;
      if (materialId !== null) {
        const source = await host.snapshot(tx => ops.readWorkbookSourceView(hc.storageRead(tx), materialId));
        if (!source.available) throw new hc.RequestError(400, '来源材料不存在或当前不可读取。');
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
      const watermarkInput = explicitWatermark === undefined ? {} : { deletionWatermark: explicitWatermark };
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
                ...watermarkInput,
                input: { id: originalId, envelope, purpose: [...prepared.purpose] },
              });
              assertDone(saved, '附件保存未完成。');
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
      const row = asRecord(input);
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
        const correction = await recordCorrection(tx, ops.parseWorkbookCorrectionInput(paperValue, attemptValue, {
          attemptRev: original.ref.rev, itemId, correctedAnswer: repair.revisionText, requestId: row.requestId,
        }), deletionWatermark);
        return { original, repair, correction, itemId, originalSteps };
      });
      const repairedValid = Boolean(result.correction.verdict === 'correct' || result.correction.verdict === 'partial');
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
      }, {
        provider: settings, runEffect: runAssessmentEffect, requireDispatch: true,
        allowSearch: settings.allowSearch, exaApiKey: settings.exaApiKey,
        ...(request.publicSearchQuery ? { publicSearchQuery: request.publicSearchQuery } : {}),
      }).then(ops.resolveWorkbookRubricResult, error => ops.classifyWorkbookRubricError(error, err => err instanceof TeachingError));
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
  };
}
