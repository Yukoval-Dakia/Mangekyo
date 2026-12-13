import { failureSlopeThreshold } from '@mangekyo/module-learner/views/autonomy-fading';
import { randomBytes } from 'node:crypto';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { createPythonDeriverHost, type PythonDeriverHost } from '@mangekyo/python-deriver';
import type { TeachingDispatch } from '@mangekyo/teaching';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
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
  buildStepRepairRevisionInput, submittedSteps,
} from '@mangekyo/module-activity/views/derivation-ecf';
import { posttestIssuanceType } from '@mangekyo/module-activity/views/retention-posttest';
import {
  feedbackOf, isWorkbookUnavailable as isContextUnavailable, questionOf,
} from '@mangekyo/module-activity/views/workbook-read-helpers';
import { isInt32Revision, isPositiveRevision, ITEM_ID_PATTERN, tryFactId } from '@mangekyo/module-activity/views/validation';
import { scoredFormalOutcome } from '@mangekyo/module-activity/views/workbook';
import { selectWorkbookTrace, type WorkbookTraceProof } from '@mangekyo/module-activity/views/workbook-backtrace-values';
import { hasUnverifiedBankQuestions, includesBankReferences, readFrozenWorkbookBank } from '@mangekyo/module-activity/views/workbook-bank';
import { workbookCapsuleHandles, type CapsuleHandle } from '@mangekyo/module-activity/views/workbook-context-handles';
import * as cr from '@mangekyo/module-activity/views/workbook-context-read';
import { completedLegacyRubric, rubricAssessmentIdentity, sameWorkbookDraft } from '@mangekyo/module-activity/views/workbook-assessment-values';
import {
  prepareWorkbookAttachmentUpload, uniqueWorkbookAttachmentIds, WorkbookAttachmentError,
  workbookAttachmentRecordedAt, workbookAttachmentUrl, type WorkbookAttachmentUploadInput,
} from '@mangekyo/module-activity/views/workbook-attachments';
import { recordWorkbookCorrection, workbookCorrectionTarget } from '@mangekyo/module-activity/views/workbook-correction-values';
import * as ops from '@mangekyo/module-activity/views/workbook-operations';
import {
  recordWorkbookPresentationCommand, workbookPresentation, WorkbookPresentationError,
} from '@mangekyo/module-activity/views/workbook-presentation-values';
import { authorizeWorkbookPresentation, workbookReadingContext } from '@mangekyo/module-activity/views/workbook-presentation';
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
  projectPreSubmitPitfalls, type PreSubmitPitfall, type PreSubmitPitfallRead,
} from '@mangekyo/module-learner/views/pre-submit-pitfalls';
import {
  recurringErrorCluster, type RecurringErrorItemRef, type RecurringErrorRead,
} from '@mangekyo/module-learner/views/recurring-error-cluster';
import * as hc from '../core/index.ts';
import { readCurrentQuestionVerification, workbookPartEdges, type IssueBank } from '../knowledge/iqdb.ts';
import { tracePitfalls } from '../knowledge/process-trace.ts';
import { openKnowledgeEdge, resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import {
  isWorkbookExternalSource, retentionPurpose, selectedWorkbookRead, studioWorkbookEvidence,
} from '../knowledge/posttest-reads.ts';
import { workbookInhibition } from './inhibition.ts';
import { isPracticeWorkbook, submitWithPracticeCustody } from './sealed-practice.ts';
import { asRecord, assertDone, externalScope, manifestValid, openFact, verdictFromScore } from './shared.ts';
import { offerReorientation, readStuckContext, saveBypass } from './stuck-reorientation.ts';
import { loadPaperHintsAndTakeaways } from './takeaway.ts';
import {
  frozenSubmission, openWorkbookAssessment, prepareWorkbookRelease,
} from './workbook-assessment.ts';
import { canAutomaticallyGrade, matchesAssessmentDestination } from './workbook-assessment-agent.ts';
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

export const workbookRubricAssessmentSlot = wb.workbookRubricAssessmentType;

export const historicalWorkbookMount = (tx: k.ReadTransaction, id: k.FactId, fact: k.FactSnapshot, read: k.ReadContext) =>
  cr.historicalWorkbookMount(tx, id, fact, read, isContextUnavailable);

function workbookReadingMount(query: URLSearchParams) {
  const version = (key: string) => {
    const [raw, ...extra] = query.getAll(key);
    const rev = Number(raw);
    if (!raw || extra.length || !/^[1-9][0-9]*$/.test(raw) || !isInt32Revision(rev)) throw new WorkbookPresentationError('帮助版本无效。');
    return rev;
  };
  const paperRev = version('paperRev');
  if (!query.has('attemptId') && !query.has('attemptRev')) return { paperRev };
  const [id, ...extra] = query.getAll('attemptId');
  if (!id || extra.length) throw new WorkbookPresentationError('作答标识无效。');
  return { paperRev, attemptRef: helpRef({ id, rev: version('attemptRev') }) };
}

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
  const trace = use === hc.purpose && scope.recipient === 'learner'
    ? await tracePitfalls(tx, paperFact, maySend) : [];
  if (!candidates.length) return trace;
  const rules = (await Promise.all(candidates.map(c => buildPreSubmitPitfallRule(tx, scope, maySend, c))))
    .filter((r): r is PitfallRule => r !== undefined);
  if (!rules.length) return trace;
  const history = options.history ?? (await options.loadHistory?.(tx, scope, paperId)) ?? [];
  const evidence = studioWorkbookEvidence(use, maySend);
  const base = await projectPreSubmitPitfalls({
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
  return [...base, ...trace];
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

function fail(status: number, message: string): never {
  throw new hc.RequestError(status, message);
}

function mapWorkbookReadFailure(error: unknown, missing: string, denied: string): never {
  if (k.isFactNotFound(error)) fail(404, missing);
  if (k.isFactReadDenied(error) || error instanceof wb.WorkbookSourceMismatch) fail(403, denied);
  throw error;
}

function failAttachmentError(error: WorkbookAttachmentError): never {
  const status = { invalid: 400, oversize: 413, media: 415, denied: 403, changed: 409 };
  fail(status[error.reason], error.message);
}

export async function parseWorkbookAttachmentMultipart(rawBody: Uint8Array, contentType: string | undefined, headerWatermark?: string) {
  if (contentType?.split(';')[0]?.trim().toLowerCase() !== 'multipart/form-data') fail(415, '需要 multipart/form-data 请求。');
  let form: FormData;
  try { form = await new Response(new Uint8Array(rawBody), { headers: { 'Content-Type': contentType } }).formData(); }
  catch { fail(400, '文件表单无法读取。'); }
  const file = form.get('file');
  if (!file || typeof file === 'string' || form.getAll('file').length !== 1) fail(400, '请选择一张图片。');
  const text = (field: string) => {
    const values = form.getAll(field);
    if (!values.length) return undefined;
    if (values.length !== 1 || typeof values[0] !== 'string') fail(400, `表单字段无效或重复：${field}`);
    return values[0];
  };
  const [itemId, requestId, scope] = [text('itemId'), text('requestId'), text('scope')];
  const deletionWatermark = text('deletionWatermark') ?? headerWatermark;
  return {
    bytes: new Uint8Array(await file.arrayBuffer()), filename: file.name, declaredType: file.type,
    ...(itemId === undefined ? {} : { itemId }), ...(requestId === undefined ? {} : { requestId }),
    ...(scope === undefined ? {} : { scope }), ...(deletionWatermark === undefined ? {} : { deletionWatermark }),
  };
}

const paperIdOf = (value: unknown) => tryFactId(value) ?? fail(404, '找不到这份试卷。');
const attemptIdOf = (value: unknown) => tryFactId(value) ?? fail(404, '找不到这次作答。');
const parseCorrectionInput = (paperId: string, attemptId: string, input: Record<string, unknown>) =>
  hc.parseRequest(() => workbookCorrectionTarget({
    paperId, attempt: { id: attemptId, rev: input.attemptRev }, itemId: input.itemId,
    correctedAnswer: input.correctedAnswer === undefined ? input.answer : input.correctedAnswer, note: input.note,
  }), '订正请求无效。');
const parseCorrectionPurpose = (value: unknown): 'teaching' | undefined => {
  if (value === undefined || value === storagePurpose) return undefined;
  if (value === 'teaching') return 'teaching';
  fail(400, '订正用途只支持仅存储或用于教学。');
};
const submitConflict = () => fail(409, '同一个提交标识已经用于不同的作答。');
const isLegacyWorkbookReplay = (data: wb.WorkbookAttemptRequest, existing: wb.WorkbookAttempt | null) =>
  data.paperRev === undefined && existing !== null && existing.paperRev === undefined;
const submitCommandId = (
  data: wb.WorkbookAttemptRequest, legacyCommand: k.CommandId, versionedCommand: k.CommandId,
) => data.paperRev === undefined ? legacyCommand : versionedCommand;
const readSubmitRecord = (
  tx: k.ReadTransaction, data: wb.WorkbookAttemptRequest, sealed: boolean, legacyReplay: boolean,
  existing: wb.WorkbookAttempt | null, legacyCommand: k.CommandId, versionedCommand: k.CommandId,
) => !sealed && !legacyReplay
  ? readRecordedCommand(tx, versionedCommand)
  : existing && data.preSubmitRevisions !== undefined ? readRecordedCommand(tx, legacyCommand) : undefined;
const shouldReadVersionedReplay = (
  sealed: boolean, legacyReplay: boolean, recorded: Awaited<ReturnType<typeof readRecordedCommand>> | null | undefined,
  existing: wb.WorkbookAttempt | null,
) => !sealed && !legacyReplay && (recorded || existing);
const hasDifferentWorkbookIdentity = (
  existing: wb.WorkbookAttempt | null, paperId: k.FactId, requestId: string,
) => existing !== null && (existing.paperId !== paperId || existing.requestId !== requestId);
const assertWorkbookSubmitMode = (sealed: boolean, data: wb.WorkbookAttemptRequest) => {
  if (sealed && data.paperRev !== undefined) fail(400, '只有普通试卷接受逐题过程。');
};
const assertWorkbookSubmitRevision = (
  data: wb.WorkbookAttemptRequest, revision: k.Revision,
) => {
  if (data.paperRev !== undefined && data.paperRev !== revision) fail(409, '卷版已变化，请刷新后交卷。');
};
const sameRecordedWorkbookSubmit = (
  recorded: Awaited<ReturnType<typeof readRecordedCommand>> | null | undefined,
  envelope: { actor: 'learner'; purpose: string; input: { id: k.FactId; data: wb.WorkbookAttemptRequest } },
  data: wb.WorkbookAttemptRequest, saved: wb.WorkbookAttempt,
) => recorded?.type === wb.submitWorkbookAttemptCommand && recorded.state === 'done' &&
  wb.sameWorkbookJson(recorded.input, {
    ...envelope, input: { id: envelope.input.id, data: { ...data, submittedAt: saved.submittedAt } },
  });
const sameSavedWorkbookAttempt = (
  saved: wb.WorkbookAttempt, answers: Record<string, wb.WorkbookAnswer>, data: wb.WorkbookAttemptRequest,
  sameRecordedSubmit: (saved: wb.WorkbookAttempt) => boolean,
) => wb.sameWorkbookJson(saved.answers, answers) &&
  wb.sameWorkbookJson(saved.assessmentDestination ?? null, data.assessmentDestination ?? null) &&
  wb.sameWorkbookJson(saved.assessmentConsent ?? null, data.assessmentConsent ?? null) &&
  wb.sameWorkbookJson(saved.questionAttachments ?? null, data.questionAttachments ?? null) &&
  (data.preSubmitRevisions === undefined || sameRecordedSubmit(saved));
const submitError = (error: unknown): never => {
  if (error instanceof WorkbookAttachmentError) return failAttachmentError(error);
  if (isContextUnavailable(error)) return fail(403, '这份试卷或所选附件当前不可读取。');
  if (error instanceof wb.WorkbookRevisionMismatch) return fail(409, error.message);
  if (k.isKernelErrorKind(error, 'duplicate_command')) return submitConflict();
  throw error;
};
const workbookUnavailable = (error: unknown) =>
  k.isFactUnavailable(error) || (error instanceof hc.RequestError && [403, 404].includes(error.status));
type ClusterView = ReturnType<typeof formatWorkbookErrorCluster>;
export type ReviewErrorCluster = {
  readonly ref: string;
  readonly count: number;
  readonly anchors: ReadonlyArray<Readonly<ClusterView['anchors'][number]>>;
};
export type WorkbookReviewEntry = ReviewEntry & {
  readonly question?: { readonly title: string };
  readonly recurringErrorCluster?: ReviewErrorCluster;
};
type FormalAssessmentView = Awaited<ReturnType<typeof readWorkbookAssessment>>;
type WorkbookDetailWithAssessment = Omit<wb.WorkbookDetail, 'attempts'> & {
  inhibitionGraduation?: { itemId: string; text: string; attemptId: string };
  assessmentReleaseRef?: FormalAssessmentView['releaseRef'];
  attempts: (wb.WorkbookAttemptView & {
    rev: number; formalAssessment?: FormalAssessmentView; legacyAssessmentQueued?: true; paperRev?: number;
    examTimeValue?: ExamTimeValueView; questions: WorkbookQuestionWithContext[];
  })[];
};

export async function readWorkbookPaperSnapshot(tx: k.ReadTransaction, id: k.FactId) {
  const snapshot = await ops.readWorkbookPaperSnapshot(tx, id, ids => assertUnburned(tx, 'fact', ids))
    .catch(error => mapWorkbookReadFailure(error, '找不到这份试卷。', '这份试卷当前不可读取。'));
  return snapshot ?? fail(404, '找不到这份试卷。');
}
const readAttempt = (tx: k.ReadTransaction, id: k.FactId) => ops.readWorkbookAttemptOrNull(tx, id)
  .catch(error => mapWorkbookReadFailure(error, '找不到这次作答。', '这次作答当前不可读取。'));
const readPaper = async (tx: k.ReadTransaction, id: k.FactId) => (await readWorkbookPaperSnapshot(tx, id)).paper;
const readPaperOrNull = async (tx: k.ReadTransaction, id: k.FactId): Promise<wb.WorkbookPaper | null> =>
  (await factType(tx, id)) === wb.workbookPaperType ? readPaper(tx, id) : null;

const formalAssessment = async (tx: k.ReadTransaction, paper: wb.WorkbookPaper, ref: { id: k.FactId; rev: k.Revision }) => {
  if (!paper.assessmentRelease) return;
  const view = await readWorkbookAssessment(tx, paper.assessmentRelease, ref);
  return { view, result: 'result' in view ? { ...view.result, receipts: view.receipts } : undefined };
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
  return Promise.all(entries.map(async (item): Promise<WorkbookReviewEntry> => {
    const ref = item.sourceRef;
    const source = ref && await openFact(authorized, k.factId(ref.id), { mode: 'pinned', rev: ref.rev as k.Revision });
    const question = source && (source.type === 'content.asset' || source.type === workspaceEntryType)
      ? await resolveSource(tx, {
          v: 1, fact: { ...ref, type: source.type }, anchor: { kind: 'question', itemId: 'question' },
        }, { recipient: 'learner' })
      : undefined;
    const entry = question?.kind === 'question' ? { ...item, question: { title: question.title } } : item;
    const current = latestByKey.get(`${entry.paperId}/${entry.questionId}`);
    if (!current) return entry;
    const extraHistory = (await preSubmit?.loadHistory?.(tx, scope, k.factId(entry.paperId))) ?? [];
    const cluster = await recurringErrorCluster(reader, {
      asOfAt, observedThrough, current: { submission: busWitnessOf(current.fact, 'pinned'), itemId: entry.questionId },
      history: extraHistory.length ? [...extraHistory, ...defaultHistory] : defaultHistory,
    });
    if (!cluster) return entry;
    const clusterRef = hc.stableId('recurring-error-cluster', current.id, String(current.rev), entry.questionId);
    return { ...entry, recurringErrorCluster: formatWorkbookErrorCluster(clusterRef, cluster, paperTitles) };
  }));
}

let sharedPacingHost: PythonDeriverHost | undefined;

export function openWorkbook(
  db: k.Db, activity: LoadedModule,
  { capture, assessment = openWorkbookAssessment(db), onResearchFactsChanged, context = {}, preSubmit, pythonHost,
    verificationConfigured = false }: {
    capture?: LoadedModule; context?: WorkbookContextAuthority; preSubmit?: WorkbookPreSubmitAuthority;
    pythonHost?: PythonDeriverHost; assessment?: ReturnType<typeof openWorkbookAssessment>; verificationConfigured?: boolean;
    onResearchFactsChanged?: k.CommandHooks['onFactsChanged'];
  } = {},
) {
  const host = hc.studioHost(db);
  const inhibition = workbookInhibition(db);
  const objects = hc.openIntakeObjects(db);
  const hooks = hc.createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      await assessment.afterFactsChanged(tx, tick, changes);
      const read = hc.storageRead(tx);
      for (const { ref, kind, factType: changedType } of changes) {
        if (changedType !== wb.workbookAttemptType || (kind !== 'create' && kind !== 'correct')) continue;
        const fact = await read.fact(ref.id, { mode: 'following' });
        const attempt = wb.workbookAttempt(fact.value);
        for (const q of attempt.paper.questions) {
          if (q.kind !== 'rubric') continue;
          if (attempt.paper.assessmentRelease?.items.some(item => item.itemId === q.id)) continue;
          const answer = attempt.answers[q.id];
          if (typeof answer !== 'string' || !answer.trim()) continue;
          if (attempt.assessmentConsent !== undefined && !wb.mayAssessItem(attempt.assessmentConsent, q.id)) continue;
          const slotKey = k.factId(hc.stableId(...rubricAssessmentIdentity(ref.id, q)));
          await k.requestCatalogedWork(
            tx, tick,
            { slotType: workbookRubricAssessmentSlot, slotKey, deriver: wb.workbookRubricAssessmentVersion },
            JSON.stringify({ paperId: attempt.paperId, attemptId: ref.id, questionId: q.id }),
          );
        }
      }
      await onResearchFactsChanged?.(tx, tick, changes);
    },
  });
  const handle = host.boundHandler([activity], hooks);
  const capsules = openWorkbookContext(db, activity, hooks, context);
  const boundActivity = (tx: k.DbTransaction, withQuestionSlot = false) => host.boundHandler(
    [activity], hooks, tx,
    withQuestionSlot ? { bindCommandRead: (inner, _, base) => ({ ...base, slot: readCurrentQuestionVerification(inner) }) } : undefined,
  );
  const saveBank = async (
    tx: k.DbTransaction, input: unknown, actor: 'learner' | 'companion' = 'learner', allowUnverifiedPractice = false,
  ) => {
    if (!k.isJson(input) || !k.isRecord(input)) fail(400, '题库组卷格式无效。');
    const { requestId, title, questions, materialId, assessmentRelease } = input;
    if (assessmentRelease !== undefined) fail(400, '题库里的题目已有批改规则，组卷时不能修改。');
    const paperId = hc.parseRequest(() => ops.workbookBankPaperId(requestId), '题库请求标识无效。');
    const bankDraft: unknown = { title, questions, materialId: materialId ?? null };
    if (!k.isJson(bankDraft) || !k.isRecord(bankDraft)) fail(400, '题库组卷格式无效。');
    const commandKey = k.commandId(hc.stableId('save-workbook-paper', paperId));
    const deletionWatermark = hc.submittedWatermark(input);
    await assertUnburned(tx, 'fact', [paperId, ...(typeof materialId === 'string' ? [materialId] : [])]);
    const previous = (
      (await readRecordedCommand(tx, commandKey))?.input as {
        input?: { savedAt?: string; bankDraft?: { partEdges?: k.JsonObject } };
      } | undefined
    )?.input;
    try {
      const refIds = Array.isArray(questions) ? questions.map(wb.workbookBankReference).flatMap(q => q ? [q.ref.id] : []) : [];
      if (refIds.length) await assertUnburned(tx, 'fact', refIds);
      const edges = previous ? previous.bankDraft?.partEdges : await workbookPartEdges(tx, refIds);
      const draft = edges && Object.keys(edges).length ? { ...bankDraft, partEdges: edges } : bankDraft;
      const receipt = await boundActivity(tx, true)({
        actor, purpose: storagePurpose, id: commandKey, type: wb.saveWorkbookPaperCommand,
        deletionWatermark,
        input: {
          id: paperId, bankDraft: draft, savedAt: previous?.savedAt ?? new Date().toISOString(),
          ...(allowUnverifiedPractice && !verificationConfigured ? { allowUnverifiedPractice: true } : {}),
        },
      });
      if (receipt.state !== 'done' || !receipt.wrote.some(ref => ref.id === paperId)) throw new hc.RequestError(409, '试卷发放未完成。');
      const paper = await readPaper(tx, paperId);
      return { id: paperId, ...(hasUnverifiedBankQuestions(paper) ? { verificationStatus: 'unverified_ai' as const } : {}) };
    } catch (error) {
      if (error instanceof k.LifecycleError || error instanceof hc.RequestError) throw error;
      if (error instanceof wb.WorkbookSourceMismatch || k.isKernelErrorKind(error, 'duplicate_command')) {
        fail(409, '试卷信息有变化，请刷新后核对再保存。');
      }
      fail(400, error instanceof Error ? error.message : '试卷格式无效。');
    }
  };
  const readAssessmentFor = (
    tx: k.ReadTransaction, { purpose, maySend }: WorkbookExamTimeValueAccess = {},
  ): Parameters<typeof openWorkbookExamTimeValueBundle>[3] => (release, ref, epochs) =>
    readWorkbookAssessment(tx, release, ref, { ...epochs, ...(purpose ? { purpose } : {}), ...(maySend ? { maySend } : {}) });

  async function recordCorrection(
    tx: k.DbTransaction, data: ReturnType<typeof workbookCorrectionTarget>, deletionWatermark: string, purpose?: 'teaching',
  ) {
    try {
      const history = await ops.readWorkbookCorrectionHistory(
        tx, data, async (paper, ref) => (await formalAssessment(tx, paper, ref))?.result,
      );
      if (!history) fail(409, data.repairedStepIndex === undefined
        ? '无法确认这次作答的原卷版本。' : '这次作答已变化或没有可修补的错题。');
      if (history.stepVerdicts && !history.stepVerdicts.length) fail(409, '这道题没有可修补的推导。');
      const projection = history.stepVerdicts ? { stepVerdicts: history.stepVerdicts } : {};
      if (history.matched) return { ...history.matched, ...projection };
      const { accessEpoch, graded, hasPrior } = history;
      const keyParts = [data.attempt.id, String(data.attempt.rev), String(accessEpoch), data.itemId];
      if (hasPrior) keyParts.push(JSON.stringify([graded?.correctedAnswer ?? null, data.note ?? null]));
      if (data.repairedStepIndex !== undefined) keyParts.push('step', String(data.repairedStepIndex));
      const id = k.factId(hc.stableId('workbook-correction', ...keyParts));
      const saved = await boundActivity(tx)({
        purpose: storagePurpose, deletionWatermark, id: k.commandId(id), type: recordWorkbookCorrection,
        input: { id, data, ...(purpose ? { purpose } : {}) },
      });
      assertDone(saved, '原订正记录当前不可使用。');
      return { id, ...graded, ...projection, ...(data.note !== undefined ? { note: data.note } : {}) };
    } catch (error) {
      return mapWorkbookReadFailure(error, '找不到订正对应的作答。', '订正对应的卷面或作答已不可用。');
    }
  }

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

  async function stuckContext(tx: k.ReadTransaction, display: ReturnType<typeof workbookPresentation>, zone: unknown) {
    if (display.kind !== 'question' || !display.attemptRef || display.items.length !== 1 || typeof zone !== 'string') return;
    const { id, rev } = display.paper;
    const snapshot = await readWorkbookPaperSnapshot(tx, id);
    if (snapshot.pending || snapshot.revision !== rev) return;
    const source = questionOf(snapshot.paper, display.items[0]!)?.sourceQuestionRef;
    if (!source) return;
    const detail = await ops.loadWorkbookDetail(
      tx, id, snapshot, async paper => wb.workbookQuestionsView(paper),
      (frozen, ref) => formalAssessment(tx, frozen, ref), failureSlopeThreshold,
    );
    if ('sealedPractice' in detail) return;
    return readStuckContext(tx, display, zone, source, detail.attempts);
  }

  async function get(id: string): Promise<WorkbookDetailWithAssessment> {
    const paperId = paperIdOf(id);
    const gathered = await host.snapshot(async tx => {
      if ((await factType(tx, paperId)) === posttestIssuanceType) {
        try { return { detail: (await capsules.issued(tx, paperId)) as WorkbookDetailWithAssessment }; }
        catch (error) { mapWorkbookReadFailure(error, '找不到已发放的后测。', '后测当前不可读取。'); }
      }
      const loaded = (await ops.loadWorkbookDetail(
        tx, paperId, await readWorkbookPaperSnapshot(tx, paperId),
        capsules.questions(tx), (frozen, ref) => formalAssessment(tx, frozen, ref),
      )) as WorkbookDetailWithAssessment;
      const queuedLegacy = new Set(
        (await k.listSlotStates(tx, { slotTypes: [workbookRubricAssessmentSlot] })).flatMap(row => {
          if (row.pending === 'none') return [];
          const scope = asRecord(row.scopeKeys);
          return scope.paperId === paperId && typeof scope.attemptId === 'string' ? [scope.attemptId] : [];
        }),
      );
      const base: WorkbookDetailWithAssessment = queuedLegacy.size ? {
        ...loaded,
        attempts: loaded.attempts.map(attempt =>
          !attempt.formalAssessment && queuedLegacy.has(attempt.id)
            ? { ...attempt, legacyAssessmentQueued: true as const }
            : attempt,
        ),
      } : loaded;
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

  async function assessRubric(
    paperValue: string, attemptValue: string, input: unknown, recheck = false,
  ): Promise<WorkbookDetailWithAssessment> {
    await recordRubricAssessment(paperValue, attemptValue, input, recheck);
    return get(paperIdOf(paperValue));
  }

  async function recordRubricAssessment(
    paperValue: string, attemptValue: string, input: unknown, recheck: boolean, automatic = false, durable = false,
  ) {
    const [paperId, attemptId] = [paperIdOf(paperValue), attemptIdOf(attemptValue)];
    const revision = recheck ? hc.parseRequest(() => wb.workbookCritiqueRecheckRequest(input), '没能提交这处修改，请刷新后重试。') : undefined;
    const request: wb.WorkbookAssessmentRequest = revision ??
      hc.parseRequest(() => wb.workbookAssessmentRequest(input), '批改请求有误，请刷新后重试。');
    const selected = await host.snapshot(async tx => {
      const paper = await readPaper(tx, paperId);
      const attempt = await readAttempt(tx, attemptId);
      if (!attempt || attempt.paperId !== paperId) fail(404, '找不到这次作答。');
      const result = await ops.selectWorkbookRubricAssessment(tx, paperId, paper, attemptId, attempt, request.questionId);
      if (result.state === 'unavailable') {
        if (result.kind === 'automatic') fail(409, '交卷后会自动批改这道题，请刷新查看进度。');
        fail(400, result.reason.replace('评分标准', '参考要点'));
      }
      if (result.state === 'source-unavailable') fail(409, '共享材料来源当前不可读取。');
      return result;
    });
    const settings = await hc.loadSettings('assessment');
    if (request.publicSearchQuery && !settings.allowSearch) fail(400, '请在设置中启用公开检索。');
    const { route, localOnly, accountRevision } = asRecord(input);
    if (request.providerBaseUrl !== settings.baseUrl || !hc.routeMatchesInput(route, settings) ||
        (localOnly === true && !isLocalZeroCostProvider(settings)) ||
        (accountRevision !== undefined && accountRevision !== hc.providerAccount(settings)?.accountRevision)) {
      fail(409, '接收作答的模型地址变了，请重新确认批改。');
    }
    const prior = selected.existing;
    if (revision && !prior?.critique) fail(409, '请先完成整题批注。');
    if (prior?.requestId === request.requestId || (!revision && prior && (prior.critique || prior.verdict !== 'pending'))) {
      return;
    }
    const focus = revision && prior?.critique
      ? hc.parseRequest(() => ops.critiqueRevision(
        prior.critique!, revision.checkId, selected.answer, revision.revisedAnswer,
      ), '请只修改选中的这句话。')
      : undefined;
    const definition = focus
      ? { verifiableChecks: [{ checkId: focus.checkId, label: focus.label }], ungradableDimensions: [], focusCheckId: focus.checkId }
      : hc.parseRequest(() => wb.workbookCritiqueDefinition(selected.question.rubric), '没能读懂这道题的批改要求，请检查参考要点。');
    const generation = revision && prior ? hc.stableId('rubric-recheck', prior.id, request.requestId) : prior?.id ?? hc.stableId(
      'rubric-input', JSON.stringify(selected.manifest.inputs), request.providerBaseUrl, request.publicSearchQuery ?? '',
    );
    const runAssessmentEffect: NonNullable<Parameters<typeof assessWithAgent>[1]['runEffect']> = async (step, invoke) => {
      const authorize = async (tx: k.DbTransaction) => {
        const current = await hc.loadSettings('assessment');
        const sameProvider = hc.sameActiveProvider(settings, current) && current.apiKey === settings.apiKey;
        const searchAuthorized = current.allowSearch && current.exaApiKey === settings.exaApiKey;
        const valid = await manifestValid(tx, selected.manifest);
        if (!sameProvider || (automatic && !(await canAutomaticallyGrade(current)))) fail(409, '模型配置已变化，请重新确认批改。');
        if (step.provider === 'tool:exa_search' && !searchAuthorized) fail(409, '公开检索授权已撤回。');
        if (!valid) fail(409, '批改依据已经变化。');
        if (revision && (await allAssessments(tx, paperId, selected.assessmentId)).get(attemptId)?.[0]?.id !== prior?.id) {
          fail(409, '原批注已变化，请刷新后再复核。');
        }
      };
      const { question } = selected;
      const effect = await runEffect(
        db, {
          learner: hc.studioLearner, ownerKind: 'session', ownerId: attemptId, label: 'workbook-rubric',
          stepKey: `rubric:${question.id}:${generation}:${step.index}`,
          input: {
            assessmentVersion: wb.workbookRubricAssessmentVersion, attemptId, paperId,
            questionId: question.id, rubricVersion: question.rubricVersion, consent: request.consent,
            provider: settings.baseUrl, model: step.model, requestDigest: step.requestDigest,
          },
        },
        (id, checkDispatch) => {
          const dispatch: TeachingDispatch = send =>
            hc.dispatchLockedEffect(db, hc.studioLearner, checkDispatch, authorize, send, started => started);
          return step.provider.startsWith('tool:') ? dispatch(() => invoke(id)) : invoke(id, dispatch);
        },
        authorize, selected.independent && !request.publicSearchQuery ? { manifest: selected.manifest } : undefined,
      );
      if (effect.kind === 'unknown') {
        const ref = effect.providerEffectId ? '请求标识 ' + effect.providerEffectId : '';
        fail(409, '提供方的批改结果待核对，本次没有重复发送。' + ref);
      }
      if (typeof effect.result !== 'string') throw new Error('提供方返回的批改结果无效。');
      return effect.result as Awaited<ReturnType<typeof invoke>>;
    };
    const answer = revision?.revisedAnswer ?? selected.answer;
    const assessed = await assessWithAgent({
      question: formatQuestionPromptWithSharedMaterials(selected.question),
      ...(selected.question.explanation && { context: { referenceSolution: selected.question.explanation } }),
      answer, rubric: selected.question.rubric, ...(definition && { critique: definition }),
    }, {
      provider: settings, runEffect: runAssessmentEffect, requireDispatch: true,
      allowSearch: settings.allowSearch, exaApiKey: settings.exaApiKey,
      ...(request.publicSearchQuery ? { publicSearchQuery: request.publicSearchQuery } : {}),
    }).catch((error: unknown) => {
      if (error instanceof hc.RequestError) throw error;
      if (definition) fail(502, '批注未完成，原作答和此前批注已保留。');
      if (!durable && error instanceof TeachingError) {
        return { verdict: 'pending' as const, feedback: error.message, evidence: [], trace: [] };
      }
      fail(502, '批改未完成，原作答已保留。');
    });
    const assessedAt = new Date().toISOString();
    const resolveResult = () => {
      if (!definition) return wb.workbookAssessmentResult(assessed);
      if (!('critiqueRaw' in assessed) || !assessed.critiqueRaw || assessed.score) {
        fail(502, '未返回有效的双轨批注，原作答和此前批注已保留。');
      }
      try {
        if (focus && prior) {
          return ops.mergeWorkbookCritiqueRecheck(prior, focus.checkId, assessed.critiqueRaw, answer, assessedAt, focus.replacement);
        }
        const critique = ops.verifiedWorkbookCritique(definition, assessed.critiqueRaw, answer);
        return wb.workbookAssessmentResult({ ...assessed, critique });
      } catch {
        fail(502, '返回的批注与题目或原稿不符，原作答和此前批注已保留。');
      }
    };
    const value = completedLegacyRubric({
      attemptId, paperId, question: selected.question, request, result: resolveResult(), assessedAt,
      route: {
        providerBaseUrl: settings.baseUrl, requestedModel: settings.model,
        providerProtocol: settings.protocol, providerId: settings.activeProviderId,
      },
    });
    await host.lockedTx(async tx => {
      if (!(await manifestValid(tx, selected.manifest))) throw new hc.RequestError(409, '本次批改依据已经变化。');
      if ((await allAssessments(tx, paperId, selected.assessmentId)).get(attemptId)?.[0]?.id !== prior?.id) {
        if (revision) fail(409, '原批注已变化，请刷新后再复核。');
        return;
      }
      await tx.withLearnerWrite(tick => k.storeSettledValue(tx, tick, {
        kind: 'publish', id: k.derivationId(hc.stableId('rubric-result', selected.assessmentId, generation, request.requestId)),
        slotType: wb.workbookRubricAssessmentType, key: selected.assessmentId, deriver: wb.workbookRubricAssessmentVersion,
        scope: { paperId, attemptId }, value: {
          ...value,
          ...('qualitySignals' in assessed && assessed.qualitySignals?.length && {
            questionQuality: { source: selected.question.sourceQuestionRef ?? { id: paperId }, signals: assessed.qualitySignals },
          }),
        }, previous: prior?.id ? k.derivationId(prior.id) : null, manifest: selected.manifest,
      }, hooks));
    });
  }

  async function executeLegacyRubricWork(ref: k.WorkRef, terminal = false) {
    const learner = k.learnerId(ref.learner);
    const work = await k.readWork(db, ref);
    if (work?.slotType !== workbookRubricAssessmentSlot || work.deriver !== wb.workbookRubricAssessmentVersion) return;
    if (terminal) {
      await k.failWork(db, ref, tx => k.markSlotFailed(
        tx, workbookRubricAssessmentSlot, work.slotKey, { status: 'blocked', reason: '自动批改多次重试后仍未完成。' },
      ));
      return;
    }
    const scope = await db.snapshot(
      { learner },
      async tx => (await k.readSlotStatus<{ paperId?: unknown; attemptId?: unknown; questionId?: unknown }>(
        tx, workbookRubricAssessmentSlot, work.slotKey,
      ))?.scopeKeys,
    );
    const paperId = tryFactId(scope?.paperId);
    const attemptId = tryFactId(scope?.attemptId);
    const questionId = typeof scope?.questionId === 'string' ? scope.questionId : undefined;
    if (!paperId || !attemptId || !questionId) {
      await k.failWork(db, ref, tx => k.markSlotFailed(
        tx, workbookRubricAssessmentSlot, work.slotKey, { status: 'blocked', reason: '批改作业缺少目标题目信息。' },
      ));
      return;
    }
    const attempt = await host.snapshot(tx => readAttempt(tx, attemptId));
    if (!attempt || attempt.paperId !== paperId) {
      await k.finishWork(db, ref);
      return;
    }
    const settings = await hc.loadSettings('assessment').catch(() => undefined);
    if (!settings?.baseUrl) {
      await k.finishWork(db, ref);
      return;
    }
    const automatic = await canAutomaticallyGrade(settings);
    const approved = matchesAssessmentDestination(settings, attempt.assessmentDestination);
    const explicit = approved && wb.mayAssessItem(attempt.assessmentConsent, questionId);
    const included = attempt.assessmentConsent === undefined || wb.mayAssessItem(attempt.assessmentConsent, questionId);
    if (!explicit && (!automatic || !included)) {
      await k.finishWork(db, ref);
      return;
    }
    try {
      await recordRubricAssessment(paperId, attemptId, {
        requestId: hc.stableId('automatic-workbook-assessment', attemptId, questionId), questionId,
        consent: wb.workbookAssessmentConsent, providerBaseUrl: settings.baseUrl,
        accountRevision: hc.providerAccount(settings)?.accountRevision, localOnly: isLocalZeroCostProvider(settings),
        route: {
          providerId: settings.activeProviderId, baseUrl: settings.baseUrl, model: settings.model,
          protocol: settings.protocol, reasoningEffort: settings.reasoningEffort,
        },
      }, false, !explicit, true);
      await k.finishWork(db, ref);
    } catch (error) {
      if (error instanceof hc.RequestError && (error.status === 400 || error.status === 403 || error.status === 404)) {
        await k.failWork(db, ref, tx => k.markSlotFailed(
          tx, workbookRubricAssessmentSlot, work.slotKey, { status: 'blocked', reason: error.message },
        ));
        return;
      }
      throw error;
    }
  }

  return {
    get, readPaperSnapshot: readWorkbookPaperSnapshot, verificationConfigured, executeLegacyRubricWork,
    correct: (paperId: string, attemptId: string, input: Record<string, unknown>, deletionWatermark: string) => {
      const data = parseCorrectionInput(paperId, attemptId, input);
      const purpose = parseCorrectionPurpose(input.purpose);
      return host.lockedTx(async tx => {
        await assertDeletionWatermark(tx, deletionWatermark);
        return recordCorrection(tx, data, deletionWatermark, purpose);
      });
    },
    issueCorrectionPractice: async (tx: k.DbTransaction, requestId: string, sourceQuestionRef: { id: k.FactId; rev: k.Revision }) =>
      saveBank(tx, {
        requestId, title: '订正后换数练习', deletionWatermark: await readDeletionWatermark(tx), questions: [{ sourceQuestionRef }],
      }, 'companion'),
    issueBank: ((tx, input) => {
      const draft = 'draft' in input ? input.draft
        : { title: '题库练习', questions: input.questionRefs.map(sourceQuestionRef => ({ sourceQuestionRef })) };
      return saveBank(tx, {
        ...draft, requestId: input.requestId, deletionWatermark: input.deletionWatermark ?? '0',
      } satisfies k.Json, 'learner', input.allowUnverifiedPractice);
    }) satisfies IssueBank,
    list: (): Promise<wb.WorkbookSummary[]> => host.snapshot(async tx => {
      const read = hc.storageRead(tx);
      return readWorkbookSummaries(
        await ops.listWorkbookPaperIds(tx), await readWorkbookAttempts(tx, read, k.isFactUnavailable),
        id => readPaper(tx, id), id => ops.readWorkbookSourceView(read, id), workbookUnavailable,
      );
    }),
    preSubmitCue: (id: string, rev: number, itemId: string) => inhibition.before(paperIdOf(id), rev, itemId),
    preSubmitPitfalls: (id: string, options: WorkbookPreSubmitReadOptions = {}) =>
      host.snapshot(tx => readWorkbookPreSubmitPitfalls(tx, paperIdOf(id), { ...preSubmit, ...options })),
    async examTimeValue(paperValue: string, attemptValue: string, access: WorkbookExamTimeValueAccess = {}): Promise<ExamTimeValueView> {
      const [paperId, attemptId] = [paperIdOf(paperValue), attemptIdOf(attemptValue)];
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
      const { paper, revision } = await readWorkbookPaperSnapshot(tx, paperIdOf(id));
      return { revision, title: paper.title, questions: wb.workbookQuestionsView(paper) };
    }),
    bypass: (id: string, input: Record<string, unknown>) => host.lockedTx(async tx => {
      const display = hc.parseRequest(() => workbookPresentation({
        kind: 'question', paper: { id, rev: input.paperRev }, items: [input.itemId], attemptRef: input.attemptRef,
      }));
      const context = await stuckContext(tx, display, input.timeZone);
      const handleBypass = host.boundHandler([await hc.studioModule('companion')], hooks, tx);
      return saveBypass(tx, context, input.token, handleBypass);
    }),
    recordPresentation: (id: string, input: unknown) => host.lockedTx(async tx => {
      try {
        const data = workbookPresentation(input);
        if (data.paper.id !== id || 'issuanceId' in data) fail(400, '呈现卷面不匹配。');
        const key = k.commandId(hc.stableId(recordWorkbookPresentationCommand, JSON.stringify(data)));
        // 重放命令可能跳过 write，仍须以当前权限重开卷面和许可。
        await authorizeWorkbookPresentation(hc.storageRead(tx), data);
        await boundActivity(tx)({ purpose: storagePurpose, id: key, type: recordWorkbookPresentationCommand, input: { id: key, data } });
        if (data.phase === 'permit') return { permit: key };
        if (data.kind === 'solution' && data.phase === 'displayed') return { recorded: true, displayId: key };
        if (data.phase === 'displayed') {
          const context = await stuckContext(tx, data, asRecord(input).timeZone).catch(error => {
            if (isContextUnavailable(error) || error instanceof hc.RequestError) return undefined;
            throw error;
          });
          const stuckReorientation = context && await offerReorientation(tx, context);
          if (stuckReorientation) return { recorded: true, stuckReorientation };
        }
        return { recorded: true };
      } catch (error) {
        if (error instanceof WorkbookPresentationError) fail(400, error.message);
        return mapWorkbookReadFailure(error, '找不到呈现的试卷。', '这份试卷当前不可读取。');
      }
    }),
    review: () => host.snapshot(tx => readWorkbookReview(tx, preSubmit)),
    async save(input: unknown, options?: { graphPractice: true }): Promise<WorkbookDetailWithAssessment> {
      if (includesBankReferences(input)) {
        const saved = await host.lockedTx(async tx => {
          const draft = options?.graphPractice ? { ...asRecord(input), deletionWatermark: await readDeletionWatermark(tx) } : input;
          return saveBank(tx, draft, 'learner', options?.graphPractice);
        });
        return get(saved.id);
      }
      const { paperId, draft, expectedIntakeRev } = hc.parseRequest(() => {
        const row = asRecord(input);
        const paperId = ops.workbookBankPaperId(row.requestId);
        const draft: Omit<wb.WorkbookPaper, 'savedAt'> = wb.workbookDraft(input);
        const { expectedIntakeRev, assessmentRelease } = row;
        if (expectedIntakeRev !== undefined && !isPositiveRevision(expectedIntakeRev)) throw new Error('题卡版本无效。');
        if (assessmentRelease !== undefined) draft.assessmentRelease = prepareWorkbookRelease(assessmentRelease, paperId, draft);
        return { paperId, draft, expectedIntakeRev };
      }, '试卷格式无效。');
      const readExisting = () => host.snapshot(tx => readPaperOrNull(tx, paperId));
      const checkDraft = (paper: wb.WorkbookPaper | null) => {
        if (!paper || !sameWorkbookDraft(paper, draft)) fail(409, '同一个请求标识已经用于不同的试卷。');
      };
      const existing = await readExisting();
      if (existing) {
        checkDraft(existing);
        return get(paperId);
      }
      const { materialId } = draft;
      if (materialId !== null) {
        const source = await host.snapshot(tx => ops.readWorkbookSourceView(hc.storageRead(tx), materialId));
        if (!source.available) throw new hc.RequestError(400, '来源材料不存在或当前不可读取。');
      }
      try {
        await handle({
          purpose: storagePurpose, id: k.commandId(hc.stableId('save-workbook-paper', paperId)), type: wb.saveWorkbookPaperCommand,
          input: { id: paperId, data: { ...draft, savedAt: new Date().toISOString() }, ...(expectedIntakeRev === undefined ? {} : { expectedIntakeRev }) },
        });
      } catch (error) {
        if (error instanceof wb.WorkbookSourceMismatch) fail(409, error.message);
        if (k.isFactNotFound(error)) fail(409, '找不到引用的来源版本。');
        if (k.isFactReadDenied(error)) fail(409, '来源材料已撤回，不能保存这份试卷。');
        if (!k.isKernelErrorKind(error, 'duplicate_command')) throw error;
        checkDraft(await readExisting());
      }
      return get(paperId);
    },
    uploadAttachment(paperValue: string, input: WorkbookAttachmentUploadInput<Buffer> & { deletionWatermark?: unknown }) {
      if (!capture) fail(500, '原件存储模块未启用。');
      const paperId = paperIdOf(paperValue);
      const explicitWatermark = input.deletionWatermark === undefined ? undefined : hc.submittedWatermark(input);
      let prepared;
      try { prepared = prepareWorkbookAttachmentUpload(input); }
      catch (error) {
        if (error instanceof WorkbookAttachmentError) failAttachmentError(error);
        fail(400, error instanceof Error ? error.message : '单题图片上传请求无效。');
      }
      const { name, mimeType, size, scope, title, itemId } = prepared;
      const requestId = prepared.requestId ?? newUlid();
      const originalId = k.factId(hc.stableId('workbook-attachment', paperId, requestId));
      const cmdId = k.commandId(hc.stableId('capture-workbook-attachment', paperId, requestId));
      const sha256 = hc.digest(input.bytes);
      const blob = { name, mediaType: mimeType, size, sha256 };
      const purpose = [storagePurpose, wb.workbookAssessmentPurpose, ...(scope === 'once' ? [] : [wb.workbookResearchPurpose])];
      const watermarkInput = explicitWatermark === undefined ? {} : { deletionWatermark: explicitWatermark };
      return host.lockedTx(async tx => {
        try {
          return await objects.withOriginal(
            originalId, input.bytes, blob,
            async (_, install) => {
              await assertUnburned(tx, 'fact', [paperId, originalId]);
              await assertUnburned(tx, 'command', [cmdId]);
              if (explicitWatermark !== undefined) await assertDeletionWatermark(tx, explicitWatermark);
              const watermark = explicitWatermark ?? (await readDeletionWatermark(tx));
              const { paper } = await readWorkbookPaperSnapshot(tx, paperId);
              const prior = await readRecordedCommand(tx, cmdId);
              const existing = prior ? await hc.storageRead(tx).fact(originalId, { mode: 'following' }) : null;
              if (itemId !== undefined && !paper.questions.some(q => q.id === itemId)) fail(400, '所选题号不在目标试卷中。');
              if (prior && prior.type !== captureSourceCommand) fail(409, '同一个请求标识已用于其他操作。');
              const envelope = {
                kind: 'photo', retentionPolicy: 'retained', occurredAt: null,
                recordedAt: (existing && workbookAttachmentRecordedAt(existing)) ?? new Date().toISOString(),
                originals: [{ blobRef: originalId, ...blob }], unit: { kind: 'capture', title, blocks: [] },
                workbookAttachment: { paperId, ...(itemId === undefined ? {} : { itemId }), scope },
              };
              const receipt = {
                originalId, rev: (existing?.ref.rev ?? 1) as k.Revision, url: workbookAttachmentUrl(originalId), mimeType, scope,
              };
              const saved = await host.boundHandler([capture], hc.createStudioCommandHooks(), tx)({
                purpose: storagePurpose, type: captureSourceCommand, id: cmdId,
                ...watermarkInput,
                input: { id: originalId, envelope, purpose },
              });
              assertDone(saved, '附件保存未完成。');
              if (!prior) await install();
              return { watermark, receipt };
            },
          );
        } catch (error) {
          if (k.isFactUnavailable(error)) fail(409, '附件原件状态已变更。');
          if (k.isKernelErrorKind(error, 'duplicate_command')) fail(409, '同一个请求标识已经用于不同的附件。');
          throw error;
        }
      });
    },
    async submit(id: string, input: unknown): Promise<WorkbookDetailWithAssessment> {
      const paperId = paperIdOf(id);
      const data = hc.parseRequest(() => wb.workbookAttemptRequest(input, { paperId, submittedAt: new Date().toISOString() }), '作答格式无效。');
      const attemptId = k.factId(hc.stableId('workbook-attempt', paperId, data.requestId));
      const attachmentIds = uniqueWorkbookAttachmentIds(data.questionAttachments);
      const legacyCommand = k.commandId(hc.stableId('submit-workbook-attempt', attemptId));
      const versionedCommand = k.commandId(hc.stableId('submit-versioned-workbook-attempt', data.requestId));
      const deletionWatermark = hc.submittedWatermark(input);
      const created = await host.lockedTx(async tx => {
        try {
          await assertUnburned(tx, 'fact', [attemptId, paperId, ...attachmentIds]);
          await assertDeletionWatermark(tx, deletionWatermark);
          const snapshot = await readWorkbookPaperSnapshot(tx, paperId);
          const sealed = Boolean(snapshot.pending) || (await isPracticeWorkbook(tx, paperId));
          const existing = await readAttempt(tx, attemptId);
          const legacyReplay = isLegacyWorkbookReplay(data, existing);
          if (!sealed) await assertUnburned(tx, 'command', [submitCommandId(data, legacyCommand, versionedCommand)]);
          const recorded = await readSubmitRecord(tx, data, sealed, legacyReplay, existing, legacyCommand, versionedCommand);
          assertWorkbookSubmitMode(sealed, data);
          if (hasDifferentWorkbookIdentity(existing, paperId, data.requestId)) submitConflict();
          const envelope = { actor: 'learner' as const, purpose: storagePurpose, input: { id: attemptId, data } };
          const sameRecordedSubmit = (saved: wb.WorkbookAttempt) =>
            sameRecordedWorkbookSubmit(recorded, envelope, data, saved);
          if (shouldReadVersionedReplay(sealed, legacyReplay, recorded, existing)) {
            if (data.paperRev === undefined || !existing || !sameRecordedSubmit(existing)) return submitConflict();
            const read = hc.storageRead(tx);
            await read.fact(paperId, { mode: 'pinned', rev: data.paperRev });
            await readFrozenWorkbookBank(read, existing.paper);
            return;
          }
          assertWorkbookSubmitRevision(data, snapshot.revision);
          const paper = existing?.paper ?? snapshot.paper;
          const answers = hc.parseRequest(() => {
            wb.checkWorkbookPacingItems(paper, data.pacing);
            const { answers } = wb.gradeWorkbook(paper, data.answers, data.questionAttachments);
            const release = paper.assessmentRelease;
            if (release) frozenSubmission(release, { id: attemptId, rev: 1 as k.Revision }, answers, data.questionAttachments);
            return answers;
          }, '作答格式无效。');
          if (existing) {
            if (!sameSavedWorkbookAttempt(existing, answers, data, sameRecordedSubmit)) submitConflict();
            return;
          }
          if (attachmentIds.length && await ops.hasWorkbookOnceAttachmentReuse(tx, paperId, attemptId, attachmentIds)) {
            fail(409, '仅本次使用的图片附件已绑定到其他作答，请重新上传。');
          }
          const request = {
            ...envelope, type: wb.submitWorkbookAttemptCommand, deletionWatermark, input: envelope.input as k.Json,
            id: data.paperRev === undefined ? legacyCommand : versionedCommand,
          };
          if (snapshot.pending) {
            await submitWithPracticeCustody(host.boundDb(tx), activity, hooks, paperId, { ...request, learner: hc.studioLearner });
          } else {
            await host.boundHandler([activity], hooks, tx, {
              bindCommandRead: (inner, _, base) =>
                bindPreSubmitRevisionWitness(base, { verify: check => verifyWorkbookPreSubmitRevision(inner, check, preSubmit) }),
            })(request);
            return !sealed;
          }
          return false;
        } catch (error) {
          return submitError(error);
        }
      });
      const [detail, graduation] = await Promise.all([
        get(paperId), created && data.paperRev ? inhibition.feedback(paperId, data.paperRev, attemptId) : undefined,
      ]);
      if (!graduation?.justGraduated || !detail.attempts.some(a => a.id === attemptId)) return detail;
      return { ...detail, inhibitionGraduation: { attemptId, itemId: graduation.itemId, text: graduation.text } };
    },
    /** 多步推导原位单步修补：保留父提交修订，弱证据标记（assisted_weak，PRD 承诺 #9），返回重验后的 stepVerdicts。 */
    async repairStep(paperValue: string, attemptValue: string, input: unknown, deletionWatermark: string) {
      const [paperId, attemptId] = [paperIdOf(paperValue), attemptIdOf(attemptValue)];
      const { itemId, repairedStepIndex, revisedStepText, attemptRev } = hc.parseRequest(() => {
        const row = asRecord(input);
        const { itemId, repairedStepIndex, revisedStepText, attemptRev } = row;
        wb.workbookRequestId(row.requestId);
        if (typeof itemId !== 'string' || !ITEM_ID_PATTERN.test(itemId)) throw new Error('修补需要有效的题号。');
        if (attemptRev !== undefined && !isPositiveRevision(attemptRev)) throw new Error('作答版本无效。');
        if (typeof repairedStepIndex !== 'number' || !Number.isSafeInteger(repairedStepIndex) || repairedStepIndex < 0) {
          throw new Error('修补步骤须为非负整数。');
        }
        if (typeof revisedStepText !== 'string' || !revisedStepText.trim()) throw new Error('修补步骤须为非空文字。');
        return { itemId, repairedStepIndex, revisedStepText, attemptRev };
      });
      return host.lockedTx(async tx => {
        await assertDeletionWatermark(tx, deletionWatermark);
        const original = await hc.storageRead(tx).fact(attemptId, { mode: 'following' })
          .catch(error => mapWorkbookReadFailure(error, '找不到这次作答。', '这次作答当前不可读取。'));
        if (original.type !== wb.workbookAttemptType) fail(404, '找不到这次作答。');
        const attempt = wb.workbookAttempt(original.value);
        if (attempt.paperId !== paperId || !Object.hasOwn(attempt.answers, itemId)) fail(404, '找不到对应的作答题目。');
        if (attemptRev !== undefined && attemptRev !== original.ref.rev) fail(409, '作答已变化，请重新打开原作答。');
        const originalSteps = submittedSteps(attempt.answers[itemId]);
        if (originalSteps.length < 2) fail(409, '这道题没有多步推导可修补。');
        const repair = hc.parseRequest(() => buildStepRepairRevisionInput({
          parentSubmissionId: attemptId, repairedStepIndex, originalSteps, revisedStepText,
        }));
        if (await isPracticeWorkbook(tx, paperId)) fail(409, '封闭练习不能单步修补。');
        const data = parseCorrectionInput(paperId, attemptId, {
          attemptRev: original.ref.rev, itemId, correctedAnswer: repair.revisionText,
        });
        const correction = await recordCorrection(tx, { ...data, repairedStepIndex }, deletionWatermark);
        const stepVerdicts = correction.stepVerdicts ?? [];
        const divergence = stepVerdicts.find(v => v.status === 'first_divergence');
        return {
          ...repair, parentSubmissionRev: original.ref.rev, correctionId: correction.id, stepVerdicts,
          correctionVerdict: correction.verdict,
          firstDivergenceStep: divergence?.stepIndex, minimalQuestion: divergence?.minimalQuestion,
        };
      });
    },
    assess: (paper: string, attempt: string, input: unknown) => assessRubric(paper, attempt, input),
    recheckCritique: (paper: string, attempt: string, input: unknown) => assessRubric(paper, attempt, input, true),
  };
}
