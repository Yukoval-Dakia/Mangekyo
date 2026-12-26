import { propose_revision } from '../core/propose-revision.ts';
import { hasKnownMaintenanceFields } from './event-hooks.ts';
import {
  authorBook, createHostTextbookEvidenceAuthority, enrichAuthoringContextRevs, prepareBook, publishBook,
} from '../knowledge/textbook-publishing.ts';
import { facultyModelBudget, type FacultySpendReservation } from '../core/faculty-model-budget.ts';
import {
  agentSources, backgroundBlock, checkAgentSources, schedule_agent_job, quietReason, isQuietCode, type AgentSource,
} from './schedule-agent-job.ts';
import { randomUUID } from 'node:crypto';
import { lintTextbookBlocksPedagogy } from '@mangekyo/presentation-runtime/pedagogy-linter';
import { iteratePendingProposals } from '@mangekyo/kernel';
import type { AgentUsage } from '@mangekyo/executor-agent-platform';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import {
  compressChapterEmergencyCard, runRetroactiveReinterpretation,
  type RetroactiveReinterpretationInput, type LivingMineLlmOptions,
} from '@mangekyo/teaching/skills/living-mine-skill';
import { proposeKnowledgeMaintenanceWithAgent } from '@mangekyo/teaching/skills/maintenance-skill';
import { gardenQuestionMetadataWithModel } from '@mangekyo/teaching/skills/question-meta-garden-skill';
import { canSaveAuthoredQuestion, verifyAuthoredQuestionDraft } from '@mangekyo/teaching/skills/question-verifier-skill';
import { authorTextbookWithModel } from '@mangekyo/teaching/skills/textbook-author-skill';
import { FACULTY_CHILD_JOB_KIND, PREEMPTED_REASON, withActivityProgressPulse } from '@mangekyo/temporal';
import {
  commandId, createAuthorizedFactReader, deletionWatermark, EffectIdentityMismatch, expireResearchAnalysis, factId,
  isFactNotFound, isFactReadDenied, isFactUnavailable, readAvailable,
  isUneditedCompanionDraft, LifecycleError, listEffectRows, listFactIds, listLiveFactRows, listObjectCatalogHeads,
  patchEffectResult, readActiveEffectStatus, readDurableJobRequest,
  readRecordedCommand, recordCompletedEffect, runEffect, stableId, type CommandHooks, type Db, type DbTransaction,
  type DurableJobHandler, type ExternalSourceRecipient, type FactSnapshot, type Json, type JsonObject, type LearnerId,
  type LoadedModule, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { turnAllowsBackgroundUnderstanding } from '@mangekyo/module-activity/views/study-values';
import { asRecords, pushToMap, recordAt } from '@mangekyo/module-activity/views/validation';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { sameWorkbookCorrectionAttempt } from '@mangekyo/module-activity/views/workbook-correction';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import {
  projectCompressionCandidates, type KbCompressionCandidate, type KbMistakeNoteInput,
} from '@mangekyo/module-companion/views/kb-gardening';
import {
  gardenQuestionCandidates, maintenanceIntervals, summarizeMaintenanceHistory,
} from '@mangekyo/module-companion/views/maintenance-history';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import {
  buildAuthoredQuestionCommands, buildCompanionTextbookRevisionProposal,
} from '../knowledge/authoring.ts';
import {
  AssetBasisError, checkQuestionTeachingSources, parseTextbookPage, questionSolutionFields,
} from '@mangekyo/module-content/views/asset-contract';
import {
  KnowledgeEdgeBasisError, parseKnowledgeEdge, verifyKnowledgeEdge,
} from '@mangekyo/module-content/views/knowledge-edge';
import {
  parseQuestionMetaDraft, previewQuestionMeta, QuestionMetaConflict, questionMetaDraftId, readQuestionState,
} from '@mangekyo/module-content/views/question-state';
import { parseQuestionMetaProposal } from '@mangekyo/module-content/views/question-authoring';
import { textbookPageFrom, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { contentStableId } from '@mangekyo/module-content/views/knowledge-entity';
import { buildAuthoringBasis } from '@mangekyo/module-learner/views/authoring-basis';
import { conceptQuestionInventory } from '@mangekyo/module-learner/views/record-flow';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { canonicalErrorStage, formatErrorStageLabel, type ErrorStage } from '@mangekyo/module-learner/views/mastery';
import goal from '@mangekyo/module-plan/facts/goal';
import {
  buildMaintenanceContext, chooseTextbookMaintenanceTarget, extractMaintenanceInputFromFlow, isMaintenanceCircuitOpen,
  planMaintenanceActions, textbookMaintenanceTopics, type MaintenanceConceptUse, type MaintenanceEventTrigger,
  type TextbookMaintenanceTarget,
} from '@mangekyo/module-plan/views/maintenance-policy';
import {
  buildQuestionMetaGardeningProposal, selectQuestionsForMetaGardening, type QuestionGardeningCandidate,
} from '@mangekyo/module-plan/views/question-meta-gardening';
import {
  silentActionCandidates, silentMaintenanceLabel, type SilentBasisRef,
  type SilentMaintenanceAction, type SilentMaintenanceKind,
} from '@mangekyo/module-plan/views/silent-action-receipts';
import { silentFactRef } from '../core/silent-action-effects.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { confirmedEndpointCall, RequestError, resolveAuthorizedProvider, type EndpointFailure } from '../core/endpoint-kit.ts';
import { createStudioExternalSourceGuard, externalSourceRecipient } from '../core/external-source-host.ts';
import { dispatchLockedEffect } from '../core/http-kit.ts';
import { storageRead, studioHost, studioModule } from '../core/identity.ts';
import { FLOW_DERIVATION_SLOT_TYPES } from '@mangekyo/module-learner/views/record-flow';
import { authoringWitnesses, loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { inspectQuestion } from '../knowledge/iqdb.ts';
import { questionReviewGrant } from '../knowledge/question-meta-review.ts';
import { createLearnerContextAssembler } from '../knowledge/learner-context.ts';
import type { LiftRecomputeResult } from './playbook-lift-runner.ts';
import { misconceptionWitnesses, readMisconceptions } from '../knowledge/misconceptions.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { pendingIntakeOcrIds } from '../core/intake-lifecycle.ts';
import { fragmentTypes } from '@mangekyo/module-content/views/recent-fragment-homing';
import { isRecord, purposeAllows, recheckFactBasis } from './research-shared.ts';
import {
  MaintenanceStepState, maintenanceAdmissionBlocked, maintenanceBasisFacts, maintenanceFailure,
  mergeBasisFacts, publishErrorCode, type MaintenanceBasis,
} from './maintenance-runtime.ts';
import { currentResearchSettings, initialResearchSettings } from '../knowledge/research-settings.ts';

export const MAINTENANCE_LABEL = silentMaintenanceLabel;
export const MAINTENANCE_CALL_LABEL = 'knowledge-maintenance-call-v1';
const maintenanceHistory = (tx: ReadTransaction) =>
  listEffectRows(tx, { label: MAINTENANCE_LABEL, state: 'done', order: 'ended_desc', limit: 24 });

async function latestBootstrapFailure(tx: ReadTransaction) {
  for (const { result } of await maintenanceHistory(tx)) {
    if (!isRecord(result) || result.trigger !== 'empty_textbook_bootstrap') continue;
    if (result.authoredTextbookPages !== 0 && !(Array.isArray(result.failureCodes) && result.failureCodes.length)) return null;
    // 回执不携带历史标题、依据或失败原因。
    return typeof result.ranAtMs === 'number' ? { at: new Date(result.ranAtMs).toISOString() } : {};
  }
  return null;
}

const UNAVAILABLE_CODES = new Set(['model_unavailable', 'provider_unavailable', 'provider_configuration', 'provider_timeout']);
const interruption = (signal: AbortSignal) =>
  signal.reason instanceof Error && signal.reason.message === PREEMPTED_REASON ? 'yielded_to_foreground' : 'cancelled';
const GATE_MESSAGES: Record<string, string> = {
  care_paused: '正在安心暂停。',
  yielded_to_foreground: '正在为前台学习让路。',
  research_disabled: '后台设置已变更。',
};
const ZERO_COUNTS = {
  proposedEdges: 0, prepNoteId: null as string | null, proposedTextbookUpdates: 0,
  authoredTextbookPages: 0, authoredQuestions: 0, gardenedQuestionMeta: 0, compressedEmergencyCards: 0, reinterpretedAttempts: 0,
};
const skipMaintenance = (reason: string, extra?: { readonly basisDigest?: string; readonly failureCodes?: readonly string[] }) => ({
  ran: false as const, reason, ...ZERO_COUNTS,
  ...(extra?.basisDigest ? { basisDigest: extra.basisDigest } : {}),
  ...(extra?.failureCodes?.length ? { failureCodes: extra.failureCodes } : {}),
});

export type MaintenanceModelOutcome = { outcome: 'ok'; value: Json } | { outcome: 'unavailable' | 'failed'; code: string; message: string };
type FlowSnapshotFact = FactSnapshot & { readonly sticky?: boolean };
type MaintenancePlan = ReturnType<typeof planMaintenanceActions>;
type TextbookBuildArg = Parameters<typeof prepareBook>[0];
type GardenCandidateWithSol = QuestionGardeningCandidate & ReturnType<typeof questionSolutionFields> & {
  readonly gardenKey: string;
  readonly receiptBasis: readonly SilentBasisRef[];
  readonly basisFacts: readonly FactSnapshot[];
};
type RecordMaintenanceAction = (kind: SilentMaintenanceKind, key: string, basis: readonly SilentBasisRef[]) => void;
type CallOptions = { signal: AbortSignal; transport: ReturnType<ReturnType<typeof facultyModelBudget>> };
type ModelCallFn = (
  step: string, input: Json, invoke: (id: string, options: CallOptions) => Promise<Json>, basis?: readonly FactSnapshot[],
  mine?: NonNullable<Awaited<ReturnType<typeof livingMineTasks>>['card' | 'overlay']>,
) => Promise<MaintenanceModelOutcome | undefined>;
type StepFailure = (error: unknown, fallback?: string) => void;
const isStickyFact = (stickyIds: ReadonlySet<string>, id: string, fact?: FlowSnapshotFact) => stickyIds.has(id) || fact?.sticky === true;

export const scanStickyFactIds = async (tx: ReadTransaction, purpose?: string): Promise<Set<string>> =>
  new Set((await listObjectCatalogHeads(tx, { sticky: true, ...(purpose && { purpose }) })).map(r => r.id));

export function gatherCompressionCandidates(
  snapshots: ReadonlyMap<string, FlowSnapshotFact>,
  purpose: string,
  stickyIds: ReadonlySet<string> = new Set(),
  minNotes?: number,
): KbCompressionCandidate<string>[] {
  const eligible: KbMistakeNoteInput<string>[] = [];
  for (const fact of snapshots.values()) {
    if (fact.type !== 'activity.organizerNote' || !purposeAllows(fact.purpose, purpose)) continue;
    const data = fact.value as Record<string, unknown>;
    const sourceId = recordAt(data.source)?.id;
    if (typeof sourceId !== 'string' || !sourceId) continue;
    eligible.push({
      id: fact.ref.id, targetId: sourceId,
      targetKind: snapshots.get(sourceId)?.type === textbookPageType ? 'chapter' : 'concept',
      summary: String(data.markdown ?? data.title ?? fact.ref.id).slice(0, 240),
      sticky: isStickyFact(stickyIds, fact.ref.id, fact),
    });
  }
  if (Number.isNaN(minNotes)) return [];
  return projectCompressionCandidates(eligible, (left, right) => left.localeCompare(right), minNotes).map(group => {
    const target = snapshots.get(group.targetId);
    const data = recordAt(target?.value);
    return {
      ...group, targetTitle: String(data?.title ?? group.targetId),
      hasUserAuthoredPage: group.targetKind === 'chapter' &&
        !(Array.isArray(data?.tags) && data.tags.includes('studio:companion-generated')),
      sticky: isStickyFact(stickyIds, group.targetId, target) || group.sticky,
    };
  });
}

export function gatherReinterpretationEvidence(
  snapshots: ReadonlyMap<string, FlowSnapshotFact>,
  purpose: string,
  stickyIds: ReadonlySet<string> = new Set(),
  minAttempts = 3,
): RetroactiveReinterpretationInput | null {
  const byStage = new Map<ErrorStage, RetroactiveReinterpretationInput['attempts'][number][]>();
  for (const fact of snapshots.values()) {
    if (fact.type !== workbookAttemptType || !purposeAllows(fact.purpose, purpose) || isStickyFact(stickyIds, fact.ref.id, fact)) continue;
    const data = fact.value as Record<string, unknown>;
    const feedback = asRecords(Array.isArray(data.feedback) ? data.feedback : [data.feedback]);
    const stage = canonicalErrorStage(feedback.find(item => item.result === 'incorrect')?.errorStage);
    if (stage === null || (byStage.get(stage)?.length ?? 0) >= 12) continue;
    const questions = recordAt(data.paper)?.questions;
    const refId = Array.isArray(questions) ? recordAt(questions[0], 'sourceQuestionRef')?.id : undefined;
    pushToMap(byStage, stage, {
      attemptId: fact.ref.id, ...(typeof refId === 'string' ? { questionId: refId } : {}),
      verdict: 'incorrect', errorStage: stage,
    });
  }
  const best = [...byStage].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))[0];
  if (!best || best[1].length < minAttempts) return null;
  const [stage, attempts] = best;
  const errorStageLabel = formatErrorStageLabel(stage);
  return {
    pattern: { id: `error-stage:${stage}`, label: `高频错因阶段：${errorStageLabel}`, errorStage: stage, errorStageLabel },
    attempts,
  };
}

export async function livingMineTasks(
  tx: ReadTransaction, snapshots: ReadonlyMap<string, FactSnapshot>, purpose: string, stickyIds: ReadonlySet<string>,
  source: 'maintenance' | 'cruise' | 'child',
) {
  const candidate = gatherCompressionCandidates(snapshots, purpose, stickyIds).find(c => !c.sticky && !c.hasUserAuthoredPage);
  const evidence = gatherReinterpretationEvidence(snapshots, purpose, stickyIds);
  // 旧请求只按主题排队，旧命令只按对象去重。新版把见证修订与授权代次绑定到同一成果。
  async function task(topic: string, ids: string[], legacy: string, target?: string) {
    if (ids.some(id => !snapshots.has(id))) return;
    const basis = maintenanceBasisFacts(snapshots, ids);
    const sources = agentSources(basis);
    const key = sources.every(s => s.rev === 1 && s.epoch === '0') ? legacy : stableId(legacy, JSON.stringify(sources));
    const oldRequest = stableId('faculty-lm', `lm-${topic}`);
    const requestId = stableId(oldRequest, key);
    const step = `${target ? 'compress' : 'reinterpret'}:${key}`;
    const pageId = (k: string) => target && contentStableId('content.authoredTextbookPage', stableId(k), 'cheatsheet', target.trim());
    const page = await pageId(key);
    if (page && key !== legacy) {
      // 旧留稿也可能在多次修订后才生成，按实际见证核对，不能仅凭旧键放行或封死新一版。
      const saved = await readRecordedCommand(tx, commandId(stableId(legacy, 'page')));
      const retained = await readRecordedCommand(tx, commandId(stableId('retain', (await pageId(legacy))!)));
      for (const book of [recordAt(saved?.input, 'input'), recordAt(retained?.input, 'input', 'entry', 'draft', 'input')]) {
        const prior = asRecords(recordAt(book, 'page')?.basis);
        if (sources.every(s => prior.some(w => s.id === w.id && s.rev === w.rev && s.epoch === w.epoch))) return;
      }
    }
    const published = page ? stableId(key, 'page') : stableId('live-overlay-cmd', key, '0');
    const claimed = async (tx: ReadTransaction) => {
      if (await readRecordedCommand(tx, commandId(published))) return true;
      if (page && await readRecordedCommand(tx, facultyPublishId(page))) return true;
      if (source === 'child') return false;
      if (page && await readRecordedCommand(tx, commandId(stableId('retain', page)))) return true;
      const job = await readDurableJobRequest(tx, FACULTY_CHILD_JOB_KIND, requestId);
      return (job && (source === 'cruise' || job.status === 'running')) ||
        (await readDurableJobRequest(tx, FACULTY_CHILD_JOB_KIND, oldRequest))?.status === 'running';
    };
    const [call] = await listEffectRows(tx, { ownerId: key, label: MAINTENANCE_CALL_LABEL, stepKey: step, limit: 1 });
    if (call || await claimed(tx)) return;
    return { topic, ids, key, basis, sources, requestId, oldRequest, step, claimed };
  }
  const group = candidate && await task(candidate.candidateKey, [...candidate.noteIds, candidate.targetId],
    stableId('knowledge-maintenance-compress', candidate.candidateKey, ...candidate.noteIds),
    candidate.targetKind === 'concept' ? candidate.targetId : candidate.targetTitle);
  const ids = evidence?.attempts.map(a => a.attemptId).sort() ?? [];
  const replay = evidence && await task(evidence.pattern.id, ids, stableId('knowledge-maintenance-reinterpret', evidence.pattern.id, ...ids));
  const card = candidate && group ? {
    ...group, candidate, kind: 'emergency_card' as const, goal: `压缩考前急救卡：${candidate.targetTitle}`,
    input: { candidate: group.topic },
    run: (options: LivingMineLlmOptions) => compressChapterEmergencyCard(candidate, options),
    prepare: (draft: TextbookBuildArg['draft'], purpose: 'teaching' | 'storage') => prepareFacultyDraft(group.key, draft, {
      learner: tx.learner, topic: candidate.targetTitle, witnesses: authoringWitnesses(snapshots, group.ids),
      ...(candidate.targetKind === 'concept' ? { conceptId: candidate.targetId } : {}),
    }, purpose),
  } : undefined;
  const overlay = evidence && replay ? {
    ...replay, kind: 'reinterpretation' as const, goal: `跨科错因回溯再解读：${evidence.pattern.label}`,
    input: { pattern: replay.topic },
    run: (options: LivingMineLlmOptions) => runRetroactiveReinterpretation(evidence, options),
    save: (tx: DbTransaction, propose: BookHandler, proposals: Parameters<typeof saveLiveOverlays>[2], at: number) =>
      saveLiveOverlays(tx, propose, proposals.filter(p => p.targetLayer === 'live_overlay' && !p.mutatesFrozenAttempt &&
        p.preservesSticky && ids.includes(p.attemptId) && snapshots.get(p.attemptId)?.purpose.includes('teaching')), replay.key, at),
  } : undefined;
  return { card, overlay };
}

export async function prepareFacultyDraft(
  key: string, draft: TextbookBuildArg['draft'], context: TextbookBuildArg['context'], purpose: 'storage' | 'teaching' = 'storage',
) {
  const { summary, input } = await prepareBook({ requestId: stableId(key), draft, purpose, context });
  return { id: summary.id, input };
}

type BookHandler = Parameters<typeof publishBook>[0];
const facultyPublishId = (id: string) => commandId(stableId('faculty-publish', id));
export async function publishFacultyBook(
  tx: DbTransaction, handle: BookHandler, purpose: string, draft: { id: string; input: Record<string, Json> }, protectNotes: boolean,
  signal: AbortSignal,
) {
  const id = facultyPublishId(draft.id);
  if (await readRecordedCommand(tx, id)) return [];
  const page = parseTextbookPage(draft.input.page);
  if (protectNotes) {
    const sticky = await scanStickyFactIds(tx);
    if (page.basis?.some(w => sticky.has(w.id))) throw new RequestError(409, '已锁定的笔记无法自动改写。', 'basis_stale');
  }
  const lint = lintTextbookBlocksPedagogy(page.blocks);
  if (!lint.ok) throw new RequestError(409, '教材交互图解未通过检查。');
  signal.throwIfAborted();
  const receipt = await publishBook(handle, purpose, id, { ...draft.input, page: { ...page, blocks: lint.blocks } } as Json);
  return receipt.wrote.filter(ref => ref.id === draft.id).map(ref => ({ ...ref, type: textbookPageType }));
}

export async function saveLiveOverlays(
  tx: DbTransaction, propose: BookHandler,
  proposals: Awaited<ReturnType<typeof runRetroactiveReinterpretation>>['proposals'], runKey: string, nowMs: number,
) {
  const saved = [];
  const sticky = await scanStickyFactIds(tx);
  for (const [idx, proposal] of proposals.entries()) {
    const attemptId = proposal.attemptId;
    if (typeof attemptId !== 'string' || sticky.has(attemptId)) continue;
    const id = factId(stableId('live-overlay-proposal', runKey, String(idx)));
    const key = commandId(stableId('live-overlay-cmd', runKey, String(idx)));
    const prior = (await readRecordedCommand(tx, key))?.input as { input?: { data?: { createdAt?: string } } } | undefined;
    const createdAt = prior?.input?.data?.createdAt ?? new Date(nowMs).toISOString();
    const receipt = await propose({
      actor: 'companion', purpose: 'teaching', type: 'companion.proposeLiveOverlay', id: key,
      input: { id, data: { ...proposal, runKey, createdAt } as Json },
    });
    const ref = receipt.state === 'done' && receipt.wrote.find(r => r.id === id);
    if (!ref) throw new Error('再解读提议未保存。');
    saved.push({ attemptId, ref: { ...ref, type: 'companion.liveOverlayProposal' } });
  }
  return saved;
}

async function inspectMaintenanceQuestions(
  tx: ReadTransaction,
  snapshots: ReadonlyMap<string, FactSnapshot>,
  teachingRead: ReturnType<typeof createAuthorizedFactReader>,
  allowUnverified: boolean,
  forcedTeachingIds?: ReadonlySet<string>,
) {
  const practiceReady = new Set<string>();
  const candidates: Omit<GardenCandidateWithSol, 'gardenKey'>[] = [];
  for (const { ref, accessEpoch, asset, samples, sampleAttempts, ...candidate } of gardenQuestionCandidates(snapshots, forcedTeachingIds)) {
    try {
      const { snapshot: stateSnapshot, state } = await readQuestionState(teachingRead, ref.id);
      if (state.restrictions.length > 0 || state.arithmeticPractice) continue;
      const bank = await inspectQuestion(tx, ref.id, ref.rev, allowUnverified);
      if (!bank?.public.practiceReady) continue;
      practiceReady.add(ref.id);
      const metadata = await teachingRead
        .fact(await questionMetaDraftId(ref), { mode: 'following' })
        .catch(err => (isFactNotFound(err) ? undefined : Promise.reject(err)));
      candidates.push({
        id: ref.id, rev: ref.rev, accessEpoch, ...candidate, title: asset.title, ...questionSolutionFields(asset),
        receiptBasis: [
          { id: ref.id, rev: ref.rev, accessEpoch },
          ...[...(metadata ? [metadata] : []), ...(sampleAttempts ?? [])].map(silentFactRef),
        ],
        basisFacts: [
          snapshots.get(ref.id), stateSnapshot, ...(metadata ? [metadata] : []), ...(sampleAttempts ?? []),
        ].filter((fact): fact is FactSnapshot => fact !== undefined),
        ...(metadata ? { metaDraft: parseQuestionMetaDraft(metadata.value), metaRev: metadata.ref.rev } : {}),
        ...(samples ? { attemptDurationsMs: samples } : {}),
      });
    } catch (error) {
      if (isFactReadDenied(error) && error.reason === 'changed') throw error;
      /* skip unreadable question */
    }
  }
  const pending = new Map<string, unknown>();
  if (candidates.length) {
    for await (const row of iteratePendingProposals(tx, ['content.proposeQuestionMeta'])) pending.set(row.id, row.input);
  }
  const available: GardenCandidateWithSol[] = [];
  for (const candidate of candidates) {
    const { id, rev, metaRev, accessEpoch } = candidate;
    const key = stableId('knowledge-maintenance-garden', id, String(rev), String(metaRev ?? 0));
    const command = (key: string) => stableId(key, `meta-${id}-${rev}`);
    const replacement = stableId(key, accessEpoch);
    const input = pending.get(command(replacement)) ?? pending.get(command(key));
    if (!input || !metaRev) {
      available.push({ ...candidate, gardenKey: key });
      continue;
    }
    try {
      const parsed = parseQuestionMetaProposal(input);
      if (parsed.expectedMetaRev === metaRev && parsed.id === id && parsed.expectedRev === rev &&
          parsed.basis.some(ref => ref.id === id && ref.rev === rev && ref.epoch === accessEpoch)) {
        const { data } = await previewQuestionMeta({ learner: tx.learner, read: teachingRead }, parsed);
        // A newly available duration sample group is independent of the original draft.
        const [remaining] = selectQuestionsForMetaGardening([{ ...candidate, metaDraft: data }], { requireTeaching: false });
        if (!remaining?.gaps.includes('missing_time_calibration')) continue;
        const calibration = stableId(key, 'duration');
        if (!pending.has(command(calibration))) available.push({ ...candidate, gardenKey: calibration });
        continue;
      }
    } catch (error) {
      if (isFactReadDenied(error) && error.reason === 'changed') throw error;
    }
    available.push({ ...candidate, gardenKey: replacement });
  }
  return { practiceReady, candidates: available };
}

type MaintenanceDeps = {
  content: LoadedModule; activity: LoadedModule; learner?: LoadedModule;
  carePause: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> };
  loadProvider?: () => Promise<ProviderSettings>;
  agent?: typeof proposeKnowledgeMaintenanceWithAgent;
  verifyQuestion?: typeof verifyAuthoredQuestionDraft;
  verificationConfigured?: boolean;
  gardenMeta?: typeof gardenQuestionMetadataWithModel;
  authorTextbook?: typeof authorTextbookWithModel;
  silentGardening?: (at: Date, signal: AbortSignal | undefined, admit: (tx: ReadTransaction) => Promise<void>) => Promise<unknown>;
  now?: () => Date;
  afterFactsChanged?: CommandHooks['onFactsChanged'] | undefined;
  reserveSpend?: FacultySpendReservation;
  runLift?: (asOf: string, signal: AbortSignal) => Promise<readonly LiftRecomputeResult[]>;
};

async function verifyTeachingFact(
  read: Pick<ReturnType<typeof createAuthorizedFactReader>, 'fact'>, learner: LearnerId, fact: FactSnapshot,
) {
  try {
    // A submission-only read never authorizes a maintenance signal. Reopen the
    // parent even when the frozen questions have no separate material witnesses.
    if (fact.type === workbookCorrectionType) {
      const correction = workbookCorrection(fact.value);
      const parent = await read.fact(correction.attempt.id, { mode: 'following' });
      if (parent.type !== workbookAttemptType || !sameWorkbookCorrectionAttempt({ ...correction, id: fact.ref.id }, parent))
        throw new RequestError(409, '订正依据已变更。', 'basis_stale');
      await verifyTeachingFact(read, learner, parent);
    }
    if (fact.type === workbookAttemptType) {
      const attempt = workbookAttempt(fact.value);
      const paper = await read.fact(factId(attempt.paperId), { mode: 'following' });
      if (paper.type !== workbookPaperType || !sameWorkbookJson(workbookPaper(paper.value), attempt.paper))
        throw new RequestError(409, '原卷依据已变更。', 'basis_stale');
    }
    if (fact.type === 'content.knowledgeEdge') await verifyKnowledgeEdge({ learner, read }, parseKnowledgeEdge(fact.value));
    else {
      const basis = [{ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type }];
      await checkQuestionTeachingSources(read, { basis });
    }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    if (error instanceof AssetBasisError || error instanceof KnowledgeEdgeBasisError || isFactUnavailable(error)) {
      throw new RequestError(409, error instanceof Error && error.message ? error.message : '学习依据已变更。', 'basis_stale');
    }
    throw error;
  }
}

/** Source chains, candidate selection and dispatch use the same recipient. A
 * teaching grant on a dependent page cannot elevate its underlying submission. */
export async function readMaintenanceGraph(
  tx: ReadTransaction, at: number, manual: boolean, recipient: ExternalSourceRecipient,
) {
  const held = await listMemoryHolds(tx);
  const excluded = new Set([...held, ...await pendingIntakeOcrIds(tx)]);
  const eligible = externalSourceRecipient(recipient.recipientId, fact => {
    if (excluded.has(fact.ref.id)) return false;
    if (fact.type === workbookAttemptType && !(Date.parse(workbookAttempt(fact.value).submittedAt) <= at)) return false;
    if (fact.type === workbookCorrectionType && !(Date.parse(workbookCorrection(fact.value).correctedAt) <= at)) return false;
    if (!manual && !purposeAllows(fact.purpose, researchPurpose)) {
      if (fragmentTypes.includes(fact.type) || fact.type === textbookPageType ||
          fact.type === 'content.knowledgeEdge' || fact.type === 'content.knowledgeName') return false;
      if ((fact.type === 'content.asset' || fact.type === 'activity.workspaceEntry') && isRecord(fact.value) &&
          (fact.value.kind === 'concept' || fact.value.kind === 'relation')) return false;
    }
    if (!manual && fact.type === 'activity.studyTurn' && !turnAllowsBackgroundUnderstanding(fact)) return false;
    if (!manual && fact.type === workbookAttemptType && !fact.purpose.includes(researchPurpose)) return false;
    return recipient(fact);
  });
  const graph = await loadFlowDirectorySnapshot(tx, {
    purpose: 'teaching', directory: 'catalog',
    includeDerivations: FLOW_DERIVATION_SLOT_TYPES, propagateHolds: true,
    maySend: eligible, learningAsOfMs: at, excludedIds: excluded, questionLinkHolds: held, workbookEvidence: 'mastery',
    include: async (_, fact, reader) => {
      await verifyTeachingFact(reader, tx.learner, fact);
      return true;
    },
  });
  const maySend = externalSourceRecipient(recipient.recipientId, fact =>
    (!fragmentTypes.includes(fact.type) || graph.snapshots.has(fact.ref.id)) && eligible(fact));
  return { ...graph, reader: createAuthorizedFactReader(tx, 'teaching', maySend), maySend };
}

export function openKnowledgeMaintenance(db: Db, deps: MaintenanceDeps) {
  const host = studioHost(db);
  const now = deps.now ?? (() => new Date());
  const modules = [deps.content, deps.activity, ...(deps.learner ? [deps.learner] : [])];
  const hooks = createStudioCommandHooks(deps.afterFactsChanged ? { afterFactsChanged: deps.afterFactsChanged } : {});
  const runCmd = async (type: string, id: ReturnType<typeof commandId>, input: Json, tx: DbTransaction) => {
    // The deterministic action key belongs to the first run, even after rejection or undo.
    // Never book its receipt as new progress in a later run.
    if (await readRecordedCommand(tx, id)) return;
    const bound = host.boundHandler(modules, hooks, tx);
    const purpose = 'teaching';
    const command = { actor: 'companion' as const, purpose, type, id, input };
    if (type === 'activity.saveWorkspaceEntry') return bound(command);
    const review = type === 'content.createKnowledgeEdge' || type === 'content.proposeQuestionMeta' ||
      type === 'content.reviseTextbookPage';
    return (await propose_revision(bound, command, { review })).receipt;
  };
  type MaintenanceCommit = (
    type: string, id: ReturnType<typeof commandId>, input: Json, basis: readonly FactSnapshot[],
  ) => Promise<Awaited<ReturnType<typeof runCmd>> | undefined>;

  let inFlight = false;
  const resolve = (force: boolean) =>
    resolveAuthorizedProvider({ task: 'background', background: !force, loadProvider: deps.loadProvider });
  const stamp = (r: Awaited<ReturnType<typeof resolve>>) =>
    r && JSON.stringify([r.workspaceRevision, r.provider.activeProviderId, r.provider.baseUrl, r.provider.model]);

  const currentGoal = async (tx: ReadTransaction) => {
    const [id] = await listFactIds(tx, { types: [goal.type], order: 'created_desc', limit: 1, includeRetracted: true });
    const fact = id && await readAvailable(() => storageRead(tx).fact(id, { mode: 'following' }));
    const parsed = fact && goal.schema.parse(fact.value);
    if (!fact || parsed?.status !== 'active' || !parsed.text) return;
    return { id: fact.ref.id, rev: fact.ref.rev, text: parsed.text, epoch: fact.accessEpoch };
  };

  async function gateStatus(tx: ReadTransaction, force: boolean, at: number, revision?: number, signal?: AbortSignal) {
    if (signal?.aborted) return { blocked: interruption(signal), settings: null };
    if (await deps.carePause.paused(tx, at)) return { blocked: 'care_paused' as const, settings: null };
    const blocked = await backgroundBlock(tx, at);
    if (blocked) return { blocked, settings: null };
    if (force) return { blocked: null, settings: null };
    const settings = await currentResearchSettings(tx);
    if (settings?.enabled === false || (revision !== undefined && revision !== (settings?.revision ?? 0)))
      return { blocked: 'research_disabled' as const, settings };
    return { blocked: null, settings };
  }

  const live = async (tx: ReadTransaction, force: boolean, at: number, revision?: number, signal?: AbortSignal) => {
    const { blocked } = await gateStatus(tx, force, at, revision, signal);
    if (blocked) throw new RequestError(409, GATE_MESSAGES[blocked] ?? '后台状态已变更。', blocked);
  };

  const recheckFacts = (tx: ReadTransaction, facts: Iterable<FactSnapshot>, maySend: (fact: FactSnapshot) => boolean) =>
    recheckFactBasis(tx, 'teaching', facts, maySend, {
      message: '学习依据已变更。',
      check: (read, cur) => verifyTeachingFact(read, tx.learner, cur),
    });

  async function saveMaintenanceQuestions(
    plan: MaintenancePlan, snapshots: ReadonlyMap<string, FactSnapshot>,
    purpose: 'teaching' | 'storage', provider: ProviderSettings, modelCall: ModelCallFn,
    recordAction: RecordMaintenanceAction, commit: MaintenanceCommit,
    failStep: StepFailure, stopped: () => boolean, runBasis: MaintenanceBasis,
  ) {
    let authored = 0;
    const verifyQuestion = deps.verifyQuestion ?? verifyAuthoredQuestionDraft;
    type Draft = Parameters<typeof buildAuthoredQuestionCommands>[0]['drafts'][number];
    async function publish(conceptId: string, key: string, draft: Draft) {
      const concept = snapshots.get(conceptId);
      if (!concept) return;
      const conceptIds = [conceptId];
      const witnesses = authoringWitnesses(snapshots, conceptIds);
      if (!witnesses.length) return;
      try {
        const { commands } = await buildAuthoredQuestionCommands({
          requestId: key, mode: 'concept_gap', purpose, learner: host.learner,
          drafts: [{ ...draft, conceptIds }], witnesses, conceptIds,
        });
        for (const cmd of commands) {
          if (stopped()) return;
          const id = commandId(stableId('knowledge-maintenance-q', key, cmd.key));
          const res = await commit(cmd.type, id, cmd.input, runBasis);
          if (cmd.type !== 'content.saveQuestion') continue;
          if (res?.state !== 'done') break;
          authored += 1;
          recordAction('authoredQuestions', key, [silentFactRef(concept)]);
          if (purpose === 'storage') break;
          const q = factId(String(cmd.input.id));
          const bank = await host.snapshot(tx => inspectQuestion(tx, q, undefined, !deps.verificationConfigured));
          if (!bank?.public.practiceReady) break;
        }
      } catch (error) {
        // A rejected draft must not prevent publication of another independent question.
        failStep(error, 'question_publish_failed');
      }
    }
    for (const draft of plan.questionDrafts) {
      if (stopped()) break;
      if (!snapshots.has(draft.conceptId)) continue;
      const save = commandId(stableId('knowledge-maintenance-q', draft.dedupKey, 'question-1'));
      if (await host.snapshot(tx => readRecordedCommand(tx, save))) continue;
      const verEff = await modelCall(`verify:${draft.dedupKey}`, { draft: draft.dedupKey }, (id, options) => {
        const q = {
          title: draft.prompt.slice(0, 80), prompt: draft.prompt, answer: draft.answer, explanation: draft.explanation,
          ...(draft.pythonCheck ? { pythonCheck: draft.pythonCheck } : {}),
        };
        return verifyQuestion(q, { provider, requestId: id, ...options }) as unknown as Promise<Json>;
      }, runBasis);
      if (verEff?.outcome !== 'ok' || !verEff.value) return authored;
      const { usage: _usage, ...verification } = verEff.value as Awaited<ReturnType<typeof verifyQuestion>>;
      if (!canSaveAuthoredQuestion(verification)) continue;
      await publish(draft.conceptId, draft.dedupKey, { ...draft, variantRationale: draft.rationale, verification });
      if (stopped()) break;
    }
    return authored;
  }

  async function gardenQuestions(
    candidates: readonly GardenCandidateWithSol[], requireTeaching: boolean, provider: ProviderSettings, modelCall: ModelCallFn,
    recordAction: RecordMaintenanceAction, commit: MaintenanceCommit, recordNonFatal: (reason: string) => void,
    failStep: StepFailure, stopped: () => boolean,
  ) {
    let proposed = 0;
    const gardenMeta = deps.gardenMeta ?? gardenQuestionMetadataWithModel;
    for (const selected of selectQuestionsForMetaGardening(candidates, { requireTeaching, limit: 2 })) {
      if (stopped()) break;
      const candidate = selected.candidate as GardenCandidateWithSol;
      const { id, rev, metaRev } = candidate;
      const metaInput = { questionId: id, rev, metaRev: metaRev ?? 0 };
      const key = candidate.gardenKey;
      const eff = await modelCall(`garden:${key}`, metaInput, (requestId, options) =>
        gardenMeta(
          {
            questionId: id, title: candidate.title, prompt: candidate.prompt,
            ...(candidate.answer ? { answer: candidate.answer } : {}),
            ...(candidate.rubric ? { explanation: candidate.rubric } : {}),
            gaps: selected.gaps, lockedStickyFields: selected.lockedStickyFields,
            sourceRef: JSON.stringify({
              v: 1, fact: { id, rev, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' },
            }),
          },
          { provider, requestId, ...options },
        ) as Promise<Json>,
      candidate.basisFacts);
      if (eff?.outcome !== 'ok') return proposed;
      const suggestion = eff.value as Awaited<ReturnType<typeof gardenMeta>>;
      let prop;
      try {
        prop = buildQuestionMetaGardeningProposal(candidate, suggestion.draft, {
          onFilteredSourceRef: field => recordNonFatal(`question_meta_${field}_source_ref`),
        });
      } catch (error) {
        recordNonFatal(error instanceof QuestionMetaConflict ? 'question_meta_reference_invalid' : 'question_meta_proposal_invalid');
        continue;
      }
      if (!prop) continue;
      let res;
      try {
        res = await commit('content.proposeQuestionMeta', commandId(stableId(key, prop.key)), prop.input, candidate.basisFacts);
      } catch (error) {
        failStep(error, 'garden_publish_failed');
        continue;
      }
      if (res?.state === 'proposed') {
        proposed += 1;
        recordAction('gardenedQuestionMeta', key, candidate.receiptBasis);
      }
    }
    return proposed;
  }

  const run = async (
    options: {
      force?: boolean; retryBootstrap?: boolean; requestId?: string; jobId?: string; now?: () => Date; signal?: AbortSignal;
      eventTrigger?: MaintenanceEventTrigger; sources?: readonly AgentSource[];
    } = {},
  ) => {
    const clock = options.now ?? now;
    const retryBootstrap = options.retryBootstrap === true;
    const force = !retryBootstrap && options.force === true;
    const { signal, eventTrigger } = options;
    const event = eventTrigger ? { eventTrigger } : {};
    const requestId = options.requestId?.trim() || undefined;
    const nowMs = clock().getTime();
    const readPurpose = 'teaching';
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';

    if (signal?.aborted) return skipMaintenance(interruption(signal));
    const gate = await host.snapshot(async tx => {
      if (options.sources) await checkAgentSources(tx, options.sources);
      return gateStatus(tx, force, nowMs);
    });
    if (gate.blocked) return skipMaintenance(gate.blocked);
    await host.tx(async tx =>
      expireResearchAnalysis(tx, nowMs, (await currentResearchSettings(tx))?.retentionDays ?? initialResearchSettings().retentionDays),
    );
    if (!retryBootstrap) await deps.silentGardening?.(clock(), signal, async tx => {
      await live(tx, force, clock().getTime(), gate.settings?.revision ?? 0, signal);
      if (options.sources) await checkAgentSources(tx, options.sources);
    });

    const resolution = await resolve(force);
    const providerStamp = stamp(resolution);
    if (!resolution) return skipMaintenance('model_unavailable');
    const { provider } = resolution;

    const prepared = await host.snapshot(async tx => {
      const { blocked, settings } = await gateStatus(tx, force, nowMs, undefined, signal);
      if (blocked) return skipMaintenance(blocked);
      const stickyIds = await scanStickyFactIds(tx, readPurpose);
      const { snap, snapshots: authorized, maySend, reader } =
        await readMaintenanceGraph(tx, nowMs, force, resolution.maySend);
      const snapshots = new Map(authorized);
      const { items } = await readMisconceptions(tx, maySend, undefined, {
        check: async fact => authorized.has(fact.ref.id) ||
          fact.type === misconceptionType || fact.type === interactiveCheckType,
      });
      const misconceptionStages = new Map<string, Set<string>>();
      const causeIds: string[] = [];
      for (const item of items) {
        const { value } = item;
        if (!value.errorStage || !authorized.has(value.conceptId)) continue;
        const witnesses = misconceptionWitnesses(item);
        causeIds.push(...witnesses.map(f => f.ref.id));
        const errors = misconceptionStages.get(value.conceptId) ?? new Set<string>();
        errors.add(value.errorStage);
        misconceptionStages.set(value.conceptId, errors);
        for (const source of witnesses) snapshots.set(source.ref.id, source);
      }
      const [latestCause] = causeIds.length
        ? await listLiveFactRows(tx, { ids: causeIds, purpose: readPurpose, order: 'changed_desc', limit: 1 }) : [];
      const runs = await maintenanceHistory(tx);
      const { failureCodes, ...history } = summarizeMaintenanceHistory(runs, nowMs, timeZone);
      const teachingIds = new Set<string>();
      const conceptUses = new Map<string, MaintenanceConceptUse>();
      const accessEpochs = new Map<string, FactSnapshot['accessEpoch']>();
      for (const [id, fact] of snapshots) {
        accessEpochs.set(id, fact.accessEpoch);
        conceptUses.set(id, { id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
        if (purposeAllows(fact.purpose, readPurpose)) teachingIds.add(id);
      }
      const { practiceReady, candidates } = await inspectMaintenanceQuestions(
        tx, snapshots, reader, !deps.verificationConfigured, force ? teachingIds : undefined,
      );
      const flow = extractMaintenanceInputFromFlow(snap, {
        questionInventory: conceptQuestionInventory(snap, practiceReady),
        currentDate: history.currentDate, nowMs, lastRunAtMs: history.lastRunAtMs, lastRunTick: history.lastRunTick, accessEpochs,
        misconceptionStages, ...(latestCause && { misconceptionTick: latestCause.changedTick }),
      });
      const goal = force ? undefined : await currentGoal(tx);
      const shelfEmpty = !force && !(await listFactIds(tx, { types: [textbookPageType], purpose: 'storage', limit: 1 })).length;
      const textbookTarget = force ? undefined : chooseTextbookMaintenanceTarget(snap, flow, shelfEmpty, goal, stickyIds);
      if (retryBootstrap && textbookTarget?.reason !== 'goal') return skipMaintenance('no_maintenance_needed');
      const buildInput = { ...flow, ...history, ...(textbookTarget ? { textbookTarget } : {}), ...event };
      if (!force && !retryBootstrap && isMaintenanceCircuitOpen(buildInput)) {
        return skipMaintenance('circuit_breaker_open', {
          basisDigest: history.lastBasisDigest ?? '', failureCodes: failureCodes ?? [],
        });
      }
      const context = buildMaintenanceContext(buildInput, maintenanceIntervals(force || retryBootstrap, settings?.pace));
      if (!context) return skipMaintenance('no_maintenance_needed');
      return {
        ran: true as const, context, goal, conceptUses, teachingIds, snapshots, snap, maySend,
        generation: await deletionWatermark(tx),
        stickyIds,
        recentQuestionConcepts: new Set(runs.flatMap(silentActionCandidates)
          .filter(a => a.kind === 'authoredQuestions' && nowMs - a.at < 72 * 3_600_000)
          .flatMap(a => a.basis.map(ref => ref.id))),
        gardenCandidates: retryBootstrap ? [] : candidates,
        lastBasisDigest: history.lastBasisDigest, lastZeroOutputStreak: history.zeroOutputStreak,
        settingsRevision: settings?.revision ?? 0,
      };
    });

    if (prepared.ran === false) return prepared;
    const {
      context, goal, lastBasisDigest, lastZeroOutputStreak, conceptUses, teachingIds,
      snapshots, stickyIds, gardenCandidates, snap, settingsRevision, maySend, generation,
    } = prepared;
    const jobSources = options.sources ?? [];
    const goalSource = goal ? { id: goal.id, rev: goal.rev, epoch: goal.epoch } : undefined;
    const state = new MaintenanceStepState(jobSources, goalSource);
    const failureCodes = state.failureCodes;
    const nonFatalFailures = { count: 0, reasons: [] as string[] };
    const recordNonFatal = (reason: string) => {
      nonFatalFailures.count += 1;
      if (!nonFatalFailures.reasons.includes(reason)) nonFatalFailures.reasons.push(reason);
    };
    const silentActions: SilentMaintenanceAction[] = [];
    let revisedChapter: { commandId: string; sourceIds: string[] } | undefined;
    const recordAction: RecordMaintenanceAction = (kind, key, basis) => {
      if (!force && basis.length) silentActions.push({ kind, key: stableId('silent-action', key), basis });
    };
    const basisForIds = (ids: Iterable<string>) => {
      const facts = [...new Set(ids)].map(id => snapshots.get(id));
      return facts.every(fact => fact !== undefined) ? facts.map(silentFactRef) : [];
    };
    const factsForIds = (ids: Iterable<string>) => maintenanceBasisFacts(snapshots, ids);
    const { currentDate } = context;
    const runKey = requestId ? stableId('knowledge-maintenance-run', requestId) : `${currentDate}:${nowMs}:${randomUUID()}`;
    const ownerId = `maintenance:${runKey}`;
    const callOwner = force || retryBootstrap || requestId ? ownerId : undefined;

    const fullFacts = [...snapshots.values()];
    const budget = schedule_agent_job.budget(db, 100, deps.reserveSpend);
    let preparing = context.textbookTarget;
    const authorize = async (tx: ReadTransaction, basis: MaintenanceBasis = fullFacts) => {
      await live(tx, force, clock().getTime(), settingsRevision, signal);
      if (generation !== await deletionWatermark(tx)) throw new RequestError(409, '学习依据已变更。', 'basis_stale');
      const covered = state.sourcesFor(basis);
      await checkAgentSources(tx, covered);
      const held = await listMemoryHolds(tx);
      if (covered.some(s => held.has(s.id))) throw new RequestError(409, '学习依据已变更。', 'basis_stale');
      if (providerStamp !== stamp(await resolve(force)))
        throw new RequestError(409, '模型接收方已变更。', 'provider_not_authorized');
      await recheckFacts(tx, basis.filter(fact => snapshots.has(fact.ref.id)), fact => !held.has(fact.ref.id) && maySend(fact));
    };
    const outputs: string[] = [];
    const guard = createStudioExternalSourceGuard(db);
    const externalFor = (basis: MaintenanceBasis) => {
      const facts = new Map<string, FactSnapshot>();
      for (const fact of [...fullFacts, ...basis]) {
        if (guard.isExternalSource(fact)) facts.set(`${fact.ref.id}:${fact.ref.rev}:${fact.accessEpoch}`, fact);
      }
      return [...facts.values()];
    };
    const runSignal = signal ?? new AbortController().signal;
    const recordFailureCode = (code: string) => state.recordFailureCode(code);
    const failStep: StepFailure = state.failStep.bind(state);
    const confirmSources = async (active = runSignal, basis: MaintenanceBasis = fullFacts) => {
      if (state.sourceFailure) throw state.sourceFailure;
      const external = externalFor(basis);
      // Each dispatch, settlement and publication gets its own remote confirmation.
      const scope = external.length ? guard.readScope(host.learner, { signal: active }) : undefined;
      const verify = async (tx: ReadTransaction, check = scope?.check(tx)) => {
        for (const fact of external) await guard.verifyFact(tx, fact, readPurpose, check, false, maySend);
      };
      const refuse = (cause: unknown): never => {
        active.throwIfAborted();
        const code = isFactUnavailable(cause) ? 'source_withdrawn' : 'source_unconfirmed';
        const error = new RequestError(409, '外部来源尚未确认，请重新核对。', code);
        state.failExternal(error);
        throw error;
      };
      await scope?.read(verify).catch(refuse);
      return async (tx: ReadTransaction) => {
        await authorize(tx, basis);
        await verify(tx).catch(refuse);
        active.throwIfAborted();
        if (state.sourceFailure) throw state.sourceFailure;
      };
    };
    const publishWithSources = async <T>(write: (tx: DbTransaction) => Promise<T>, basis: MaintenanceBasis = fullFacts) => {
      const check = await confirmSources(runSignal, basis);
      return host.lockedTx(async tx => {
        await check(tx);
        return write(tx);
      });
    };
    const taken = new Error('本次教研已交接。');
    const modelCall: ModelCallFn = async (step, input, invokeModel, basis = fullFacts, mine) => {
      if (state.stopped) return { outcome: 'failed', code: state.haltCode ?? 'step_failed', message: '后台整理已中止。' };
      let value: Json | undefined;
      let capturedUsage: AgentUsage | undefined;
      let settled = false;
      let effectIdentity: { ownerId: string; stepKey: string } | undefined;
      const failure: { current?: EndpointFailure } = {};
      const endpointFacts = mergeBasisFacts(fullFacts, basis);
      const stepExternal = externalFor(endpointFacts);
      try {
        const callOwnerId = mine?.key ?? callOwner ?? `maintenance:idle:${Math.floor(clock().getTime() / 300_000)}`;
        effectIdentity = { ownerId: callOwnerId, stepKey: step };
        const status = preparing && {
          expiresAtMs: Date.now() + 90_000,
          data: {
            ...preparing, title: '',
            ...(options.jobId && preparing.reason === 'goal' && { jobId: options.jobId }),
            witnesses: authoringWitnesses(snapshots, [...preparing.conceptIds, ...preparing.sourceIds]).map(
              ({ id, rev, accessEpoch }) => ({ id, rev: rev!, accessEpoch: accessEpoch! }),
            ),
          },
        };
        const meta = {
          learner: host.learner, ownerKind: 'session' as const, ownerId: callOwnerId, stepKey: step,
          label: MAINTENANCE_CALL_LABEL, input, ...(status ? { status } : {}),
        };
        // runEffect uses this hook both to claim the call and to settle its receipt under lock.
        let authorizeEffect = (tx: ReadTransaction) => authorize(tx, basis);
        const effect = await runEffect(
          db,
          meta,
          async (id, checkDispatch) => {
            value = await confirmedEndpointCall(
              db, checkDispatch, endpointFacts, maySend, () => schedule_agent_job.execute(db, {
                skillId: step, basisDigest: context.basisDigest, sources: state.sourcesFor(basis), signal: runSignal,
                retryBootstrap: retryBootstrap && (step === 'agent' || step.startsWith('author-textbook:')),
              }, async active => {
                let check: Awaited<ReturnType<typeof confirmSources>> | undefined;
                const transport = budget(provider.activeProviderId, async () => {
                  await host.snapshot(tx => authorize(tx, basis));
                  if (stepExternal.length || (step === 'agent' && outputs.length > 0)) check = await confirmSources(active, basis);
                }, async send => {
                  if (!check) return send();
                  return dispatchLockedEffect(db, host.learner, checkDispatch, check, send, started => started);
                });
                const result = await invokeModel(id, { signal: active, transport });
                if (!capturedUsage) capturedUsage = state.captureUsage(result);
                if (stepExternal.length || state.sourceFailure) authorizeEffect = await confirmSources(active, basis);
                return result;
              }), failure, host.learner, readPurpose, tx => authorize(tx, basis), signal,
            ).catch((error: unknown) => {
              failure.current = {
                status: 502, message: '后台模型调用未完成。',
                code: signal?.aborted ? interruption(signal) : maintenanceFailure(error, stepExternal.length > 0),
              };
              return undefined;
            });
            return {
              completed: value !== undefined, code: failure.current?.code ?? null, recordedAtMs: clock().getTime(),
              ...(capturedUsage ? { usage: capturedUsage } : {}),
              ...(step === 'agent' && outputs.length && { outputs }),
            };
          },
          async tx => {
            if (mine && await mine.claimed(tx)) throw taken;
            await authorizeEffect(tx);
          },
        );
        if (effect.kind === 'done' && value !== undefined) {
          settled = true;
          return { outcome: 'ok', value };
        }
      } catch (error) {
        if (error === taken) return;
        if (error instanceof EffectIdentityMismatch) {
          state.failCode('effect_identity_mismatch', '模型调用回执标识已变更。');
          return undefined;
        }
        failure.current ??= {
          status: 409, message: '学习依据或后台状态已变更。',
          code: error instanceof RequestError ? (error.responseCode ?? 'basis_stale')
            : error instanceof LifecycleError ? (error.code ?? 'basis_stale') : 'basis_stale',
        };
      }
      const code = failure.current?.code ?? 'effect_outcome_unknown';
      if (!settled && capturedUsage && effectIdentity) {
        const usage = capturedUsage as unknown as Json;
        await host.tx(tx => tx.withLearnerWrite(async () => {
          const [row] = await listEffectRows(tx, {
            ownerKind: 'session', ownerId: effectIdentity!.ownerId, stepKey: effectIdentity!.stepKey,
            label: MAINTENANCE_CALL_LABEL, state: 'unknown', limit: 1,
          });
          if (!row?.providerEffectId) return;
          await patchEffectResult(tx, {
            ownerKind: 'session', ownerId: effectIdentity!.ownerId, stepKey: effectIdentity!.stepKey,
            label: MAINTENANCE_CALL_LABEL, state: 'unknown', startedTick: row.startedTick,
            providerEffectId: row.providerEffectId,
          }, { usage });
        })).catch(() => {});
      }
      state.failCode(code, failure.current?.message);
      const outcome = UNAVAILABLE_CODES.has(code) ? 'unavailable' : 'failed';
      return { outcome, code, message: failure.current?.message ?? '后台模型未给出确定回执。' };
    };

    const recordFailureRun = (code: string, includeBasis = true) => recordRun({
      ...state.aggregateUsage(provider.model), ...ZERO_COUNTS,
      ...(includeBasis ? { basisDigest: context.basisDigest } : {}),
      zeroOutputStreak: maintenanceAdmissionBlocked(code) ? 0
        : lastBasisDigest === context.basisDigest ? lastZeroOutputStreak + 1 : 1,
      failureCodes: failureCodes.length ? [...failureCodes] : [code], failureReason: code,
    });
    const runAgent = deps.agent ?? proposeKnowledgeMaintenanceWithAgent;
    const agentEffect = await modelCall('agent', { trigger: context.trigger, force, currentDate }, (id, options) =>
      runAgent(context, { provider, requestId: id, ...options, onOutput: kind => outputs.push(kind) }) as Promise<Json>,
    );
    if (!agentEffect) {
      await recordFailureRun(failureCodes[0] ?? 'effect_identity_mismatch').catch(() => {});
      return skipMaintenance('effect_outcome_unknown', { failureCodes: [...failureCodes] });
    }
    if (agentEffect.outcome !== 'ok') {
      if (signal?.aborted) return skipMaintenance(interruption(signal));
      if (maintenanceAdmissionBlocked(agentEffect.code)) {
        await recordFailureRun(agentEffect.code, false);
        return skipMaintenance(agentEffect.code, { failureCodes: [...failureCodes] });
      }
      if (agentEffect.code === 'effect_outcome_unknown') {
        await recordFailureRun(agentEffect.code).catch(() => {});
        return skipMaintenance(agentEffect.code, { failureCodes: [...failureCodes] });
      }
      let failureRecorded = false;
      if (context.trigger === 'empty_textbook_bootstrap' && !isQuietCode(agentEffect.code)) {
        await recordFailureRun(agentEffect.code).catch(() => {});
        failureRecorded = true;
      }
      if (!force || isQuietCode(agentEffect.code)) {
        const retryFailed = outputs.length === 2 && outputs[1] !== 'accepted' && agentEffect.code === 'provider_response';
        if (!failureRecorded) await recordFailureRun(agentEffect.code).catch(() => {});
        return {
          ...skipMaintenance(agentEffect.code, { failureCodes: [...failureCodes] }),
          ...(retryFailed && { message: agentEffect.message }),
        };
      }
      if (!failureRecorded) await recordFailureRun(agentEffect.code, false).catch(() => {});
      if (agentEffect.outcome === 'unavailable') throw new RequestError(503, agentEffect.message, agentEffect.code);
      throw new RequestError(502, agentEffect.message, agentEffect.code);
    }

    const result = agentEffect.value as Awaited<ReturnType<typeof runAgent>>;
    const purpose = force ? 'teaching' : 'storage';
    const plan = planMaintenanceActions(result.proposal, context, {
      conceptUses, pageUses: conceptUses, purpose, recentQuestionConcepts: prepared.recentQuestionConcepts,
      ...(retryBootstrap && { maxEdges: 0, maxQuestionDrafts: 0, maxTextbookUpdates: 0 }),
    });
    const purposeFor = (ids: readonly string[], requireNonEmpty = false): 'teaching' | 'storage' =>
      force || ((!requireNonEmpty || ids.length > 0) && ids.every(id => teachingIds.has(id))) ? 'teaching' : 'storage';

    async function publishBackgroundTextbook(creation: MaintenancePlan['textbookCreations'][number]): Promise<boolean> {
      if (state.stopped) return false;
      const conceptId = creation.conceptIds[0];
      const topic = { topic: creation.title, ...(conceptId ? { conceptId } : {}) };
      const loadInputs = () => host.snapshot(async tx => {
        const heldFactIds = await listMemoryHolds(tx);
        const assembledContext = await createLearnerContextAssembler(tx).assemble({
          surface: 'faculty_orchestrator', privacyProfile: 'standard', purposeMask: ['background-research'],
          query: creation.title, ...(conceptId ? { anchorIds: [conceptId] } : {}),
          recipientCheck: async () => true, now: new Date(nowMs).toISOString(), timeZone, blindRehearsal: true,
        });
        const witnessIds = [...new Set(assembledContext.witnesses.map(witness => witness.id))];
        const rows = await listLiveFactRows(tx, { ids: witnessIds });
        const rowById = new Map(rows.map(row => [String(row.id), row]));
        if (assembledContext.witnesses.some(witness => {
          const row = rowById.get(witness.id);
          return !row || row.currentRev !== witness.rev || row.accessEpoch !== witness.epoch;
        })) throw new RequestError(409, '学习依据已变更。', 'basis_stale');
        const witnessFacts: FactSnapshot[] = rows.map(row => ({
          ref: { learner: tx.learner, id: factId(row.id), rev: row.currentRev as Revision },
          type: row.type, value: row.data as FactSnapshot['value'], purpose: [...row.purpose], accessEpoch: row.accessEpoch,
        }));
        return { heldFactIds, assembledContext, witnessFacts };
      });
      let contextInputs: Awaited<ReturnType<typeof loadInputs>>;
      let authorBasis: MaintenanceBasis;
      try {
        contextInputs = await loadInputs();
        authorBasis = mergeBasisFacts(
          fullFacts, contextInputs.witnessFacts, factsForIds([...creation.conceptIds, ...creation.target.sourceIds]),
        );
      } catch (error) {
        failStep(error, 'textbook_basis_failed');
        return false;
      }
      const authorEffect = await modelCall(
        `author-textbook:${creation.dedupKey}`,
        { creation: creation.dedupKey, title: creation.title, conceptIds: creation.conceptIds, startedAtMs: nowMs },
        async (effectId, options) => {
          const { heldFactIds, assembledContext } = contextInputs;
          const goalBasis = context.trigger === 'empty_textbook_bootstrap' && goal && {
            id: goal.id, title: creation.title, text: goal.text,
          };
          const authoringCtx = buildAuthoringBasis({
            ...topic, mode: creation.mode, prioritySourceIds: creation.target.sourceIds,
            snap, heldFactIds, assembledContext, ...(goalBasis && { goalBasis, bootstrapSkeleton: true, conceptIds: creation.conceptIds }),
          });
          if (!authoringCtx.hasSufficientBasis) {
            recordFailureCode(`author_basis_${authoringCtx.emptyReason ?? 'insufficient'}`);
            return null;
          }
          const scoped = goalBasis ? {
            ...authoringCtx,
            relatedConcepts: authoringCtx.relatedConcepts.filter(c => creation.conceptIds.includes(c.id)),
          } : authoringCtx;
          const authority = createHostTextbookEvidenceAuthority({
            db, learner: host.learner, purpose: readPurpose, maySend,
            expectedDeletionWatermark: generation, snapshots,
            authorize: () => host.snapshot(tx => authorize(tx, authorBasis)),
            ...(options.signal ? { signal: options.signal } : {}),
          });
          const authored = await authorBook(
            enrichAuthoringContextRevs(scoped, snapshots),
            { provider, requestId: effectId, ...options, authority },
            deps.authorTextbook,
          );
          const cited = new Set([...authored.draft.sourceIds, ...authored.draft.sections.flatMap(s => s.sourceIds ?? [])]);
          return {
            draft: authored.draft as unknown as Json, usage: authored.usage,
            sourceIds: scoped.sourceSnippets.filter(s => cited.has(s.id)).map(s => s.id),
            witnesses: [
              ...new Set([
                ...creation.conceptIds, ...creation.target.sourceIds,
                ...authoringCtx.witnessFactIds, ...authoringCtx.sourceSnippets.map(s => s.id),
              ]),
            ],
          };
        },
        authorBasis,
      );
      if (authorEffect?.outcome !== 'ok') {
        recordFailureCode(authorEffect?.code ?? 'author_effect_unknown');
        return false;
      }
      if (!authorEffect.value) {
        if (!failureCodes.some(c => c.startsWith('author_basis_'))) recordFailureCode('author_empty_result');
        return false;
      }
      if (state.stopped) return false;
      const authored = authorEffect.value as { draft: TextbookBuildArg['draft']; witnesses: readonly string[]; sourceIds?: string[] };
      const witnesses = authoringWitnesses(snapshots, authored.witnesses);
      try {
        const publishWitnesses = authored.witnesses.filter(id => id !== goal?.id);
        const publishBasis = mergeBasisFacts(authorBasis, factsForIds(publishWitnesses));
        const { input } = await prepareBook({
          requestId: stableId('background-textbook', creation.dedupKey),
          draft: authored.draft,
          purpose: purposeFor(witnesses.map(w => w.id), true),
          context: { learner: host.learner, hasSufficientBasis: true, ...topic, conceptIds: creation.conceptIds, witnesses },
        }, creation.target.reason);
        const at = clock().getTime();
        const outcome = await publishWithSources(async tx => {
          const current = creation.target.goalId && await currentGoal(tx);
          if (creation.target.goalId && (!current || current.id !== creation.target.goalId || current.rev !== creation.target.goalRevision))
            return 'goal_changed' as const;
          const label = 'background-textbook-created-v1';
          const goalKey = stableId('textbook-goal', creation.target.goalId ?? creation.target.conceptIds[0]!);
          const dayStart = new Date(at).setHours(0, 0, 0, 0);
          const todayCreated = (await listEffectRows(tx, { label })).filter(row => {
            if (!isRecord(row.result)) return false;
            const { at } = row.result;
            if (typeof at !== 'number' && typeof at !== 'string') return false;
            const recordedAt = Number(at);
            return Number.isFinite(recordedAt) && recordedAt >= dayStart;
          });
          if (todayCreated.length >= 3 || todayCreated.some(row => isRecord(row.result) && String(row.result.goal ?? '') === goalKey))
            return 'daily_cap_or_duplicate' as const;
          const id = commandId(stableId('knowledge-maintenance-tbc', creation.dedupKey));
          const receipt = await publishBook(host.boundHandler(modules, hooks, tx), readPurpose, id, input);
          if (receipt.state !== 'done') return `receipt_${receipt.state}` as const;
          await tx.withLearnerWrite(tick =>
            recordCompletedEffect(tx, tick, {
              ownerKind: 'session', ownerId: id, stepKey: 'create', label, input: {},
              result: { goal: goalKey, at, sourceIds: authored.sourceIds ?? [] },
            }),
          );
          return 'published' as const;
        }, publishBasis);
        if (outcome === 'published') return true;
        recordFailureCode(`textbook_publish_${outcome}`);
      } catch (error) {
        if (quietReason(error)) failStep(error);
        else recordFailureCode(`textbook_publish_error:${publishErrorCode(error)}`);
      }
      return false;
    }

    async function publishKnowledgePlan() {
      const counts = { ...ZERO_COUNTS };
      const commitWithBasis = (basisFacts: Iterable<FactSnapshot>, type: string, id: ReturnType<typeof commandId>, input: Json) => {
        const basis = [...basisFacts];
        return publishWithSources(async tx => {
          await recheckFacts(tx, basis, maySend);
          return runCmd(type, id, input, tx);
        }, basis);
      };
      for (const edge of plan.edgeProposals) {
        if (state.stopped) return counts;
        const edgeIds = [edge.fromId, edge.toId, ...edge.payload.edge.sourceUses.map(u => u.id)];
        const saved = await commitWithBasis(
          fullFacts, edge.commandType, commandId(stableId('knowledge-maintenance', edge.dedupKey)),
          { id: factId(stableId('knowledge-maintenance-edge', edge.dedupKey)), ...edge.payload, purpose: purposeFor(edgeIds) },
        ).catch(error => { failStep(error, 'edge_publish_failed'); return undefined; });
        if (saved?.state === 'proposed') {
          counts.proposedEdges += 1;
          recordAction('proposedEdges', edge.dedupKey, basisForIds(edgeIds));
        }
      }

      for (const update of plan.textbookUpdates) {
        if (state.stopped) return counts;
        const target = context.textbookTarget?.pageId === update.pageId ? context.textbookTarget : undefined;
        const page = snapshots.get(update.pageId);
        const basisIds = target
          ? [...target.conceptIds, ...target.sourceIds]
          : update.basis.map(u => u.id).filter(id => id !== update.pageId);
        const saved = await publishWithSources(async tx => {
          if (!page || page.type !== textbookPageType) return false;
          const protectedPage = !target || update.forceProposal || isStickyFact(stickyIds, update.pageId, page) ||
            !(await isUneditedCompanionDraft(tx, page.ref.id));
          const proposal = await buildCompanionTextbookRevisionProposal(
            { id: page.ref.id, rev: page.ref.rev, ...textbookPageFrom(page) },
            { ...update, basis: authoringWitnesses(snapshots, basisIds) },
          );
          const receipt = await runCmd(
            protectedPage ? proposal.type : 'content.reviseTextbookDraft',
            commandId(stableId('knowledge-maintenance-tb', proposal.key)),
            { ...proposal.input, ...(target ? { updateSource: target.reason } : {}) },
            tx,
          );
          if (receipt?.state !== (protectedPage ? 'proposed' : 'done')) return false;
          if (receipt.state === 'done' && !protectedPage && target) {
            const sourceIds = context.recentSignals.filter(s => s.kind === 'material' && target.sourceIds.includes(s.id)).map(s => s.id);
            if (sourceIds.length) revisedChapter = { commandId: receipt.commandId, sourceIds };
          }
          recordAction('proposedTextbookUpdates', proposal.key, basisForIds([update.pageId, ...basisIds]));
          return true;
        }, fullFacts).catch(error => { failStep(error, 'textbook_publish_failed'); return false; });
        if (saved) counts.proposedTextbookUpdates += 1;
      }

      const [creation] = plan.textbookCreations;
      if (creation && await publishBackgroundTextbook(creation)) counts.authoredTextbookPages += 1;
      preparing = undefined;

      const prep = plan.prepNote;
      if (state.stopped || retryBootstrap || !prep || failureCodes.length || (!force && lastBasisDigest === context.basisDigest))
        return counts;
      const ids = prep.basis.map(u => u.id);
      const candidatePrepId = factId(stableId('knowledge-maintenance-prep', prep.dedupKey));
      const saved = await commitWithBasis(
        fullFacts,
        'activity.saveWorkspaceEntry',
        commandId(stableId('knowledge-maintenance-prep-cmd', prep.dedupKey)),
        {
          id: candidatePrepId,
          purpose: purposeFor(ids),
          entry: {
            kind: 'page', title: prep.title, tags: ['maintenance', 'prep-note'], links: [],
            body: `${prep.summary}\n\n${prep.actionSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`.trim(),
          },
          basis: prep.basis.map(u => ({ id: u.id, rev: u.rev, epoch: u.accessEpoch })),
        },
      ).catch(error => { failStep(error, 'prep_publish_failed'); return undefined; });
      if (saved?.state === 'done') counts.prepNoteId = candidatePrepId;
      return counts;
    }

    const commit: MaintenanceCommit = (type, id, input, basis) =>
      publishWithSources(async tx => {
        if (type === 'content.proposeQuestionMeta' && isRecord(input) && maySend.recipientId)
          input = { ...input, reviewGrant: await questionReviewGrant(tx, maySend.recipientId) };
        return runCmd(type, id, input, tx);
      }, basis);
    const counts = await publishKnowledgePlan();
    counts.authoredQuestions = state.stopped ? 0 : await saveMaintenanceQuestions(
      plan, snapshots, purpose, provider, modelCall, recordAction, commit,
      failStep, () => state.stopped, fullFacts,
    );
    if (!counts.authoredTextbookPages && !counts.proposedTextbookUpdates && !retryBootstrap && !state.stopped) {
      const mine = await host.snapshot(tx => livingMineTasks(tx, snapshots, readPurpose, stickyIds, 'maintenance'));
      for (const task of [mine.card, mine.overlay]) {
        if (!task || state.stopped) continue;
        const effect = await modelCall(task.step, task.input, (requestId, options) =>
          task.run({ provider, requestId, ...options }) as Promise<Json>, task.basis, task);
        if (effect?.outcome !== 'ok' || state.stopped) continue;
        const result = effect.value as Awaited<ReturnType<typeof task.run>>;
        try {
          if ('draft' in result && task.kind === 'emergency_card') {
            const draft = await task.prepare(result.draft, purpose);
            const saved = await publishWithSources(tx =>
              publishFacultyBook(tx, host.boundHandler(modules, hooks, tx), readPurpose, draft, true, runSignal), task.basis);
            if (saved.length) {
              counts.compressedEmergencyCards++;
              recordAction('compressedEmergencyCards', task.key, basisForIds(task.ids));
            }
          } else if ('proposals' in result && task.kind === 'reinterpretation') {
            const companion = await studioModule('companion');
            const saved = await publishWithSources(tx =>
              task.save(tx, host.boundHandler([companion], hooks, tx), result.proposals, nowMs), task.basis);
            const attempts = new Set(saved.map(row => row.attemptId));
            counts.reinterpretedAttempts = attempts.size;
            for (const id of attempts)
              recordAction('reinterpretedAttempts', stableId(id, ...task.ids), basisForIds([id, ...task.ids]));
          }
        } catch (error) { failStep(error, task.kind === 'emergency_card' ? 'compress_publish_failed' : 'overlay_publish_failed'); }
      }
    }

    counts.gardenedQuestionMeta = state.stopped ? 0 : await gardenQuestions(
      gardenCandidates, force, provider, modelCall, recordAction, commit, recordNonFatal, failStep, () => state.stopped,
    );
    if (state.sourceFailure) recordFailureCode(state.sourceFailure.responseCode ?? 'basis_stale');
    if (state.stopped && !failureCodes.length) recordFailureCode(state.haltCode ?? 'step_failed');
    const durableOutputs =
      counts.proposedEdges + counts.proposedTextbookUpdates + Number(Boolean(counts.prepNoteId)) +
      counts.authoredTextbookPages + counts.authoredQuestions + counts.gardenedQuestionMeta +
      counts.compressedEmergencyCards + counts.reinterpretedAttempts;
    const hadSubstantiveProgress = durableOutputs > 0 && failureCodes.length === 0;
    const zeroOutputStreak = hadSubstantiveProgress ? 0 : lastBasisDigest === context.basisDigest ? lastZeroOutputStreak + 1 : 1;
    const usage = state.aggregateUsage(result.usage.model);
    const outcome = {
      basisDigest: context.basisDigest, zeroOutputStreak, failureCodes, nonFatalFailures, ...counts,
    };
    const failureReason = failureCodes[0] ? { failureReason: failureCodes[0] } : {};
    await recordRun({ ...usage, ...outcome, ...failureReason, ...(revisedChapter && { revisedChapter }) });
    return { ran: true as const, reason: context.trigger, rationale: plan.rationale, ...outcome };

    function recordRun(receipt: JsonObject) {
      return host.tx(tx => tx.withLearnerWrite(async tick => {
        const silentCompletedAtMs = clock().getTime();
        const canRecord = silentActions.length > 0 && !signal?.aborted &&
          !(await deps.carePause.paused(tx, silentCompletedAtMs)) && (await currentResearchSettings(tx))?.enabled !== false;
        const silent = canRecord ? {
          silentCompletedAtMs,
          silentActions: silentActions.map(({ kind, key, basis }) => ({ kind, key, basis: basis.map(ref => ({ ...ref })) })),
        } : {};
        await recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId, stepKey: MAINTENANCE_LABEL, label: MAINTENANCE_LABEL, providerEffectId: ownerId,
          input: { trigger: context.trigger, force, currentDate, ...event, ...silent },
          result: { ...receipt, route: 'knowledge-maintenance', ranAtMs: nowMs, trigger: context.trigger, ...event },
        });
      }));
    }
  };

  const runGuarded = (options?: Parameters<typeof run>[0]) =>
    inFlight
      ? Promise.resolve(skipMaintenance(options?.force ? 'maintenance_busy' : 'in_progress'))
      : ((inFlight = true),
        withActivityProgressPulse(() => run(options).catch(error => {
          const reason = quietReason(error);
          if (reason) return skipMaintenance(reason);
          throw error;
        }), { ...(options?.signal ? { signal: options.signal } : {}) }).finally(() => {
          inFlight = false;
        }));

  const runJob: DurableJobHandler['run'] = async ({ input, id, requestId, signal }) => {
    if (!hasKnownMaintenanceFields(input)) return skipMaintenance('unsupported_instruction');
    return runGuarded({
      force: input.force !== false, retryBootstrap: input.retryBootstrap === true, requestId, jobId: id, signal,
      ...(Array.isArray(input.sources) ? { sources: input.sources as AgentSource[] } : {}),
      ...(typeof input.eventTrigger === 'string' ? { eventTrigger: input.eventTrigger as MaintenanceEventTrigger } : {}),
    });
  };
  return {
    run: runGuarded, runJob,
    async reviewLift(signal: AbortSignal) {
      signal.throwIfAborted();
      const at = now();
      const allowed = await host.snapshot(async tx => {
        const { blocked, settings } = await gateStatus(tx, false, at.getTime());
        return !blocked && settings?.enabled === true;
      });
      const results = allowed ? ((await deps.runLift?.(at.toISOString(), signal)) ?? []) : null;
      return signal.aborted ? null : results;
    },
    shouldAutoDispatch: () =>
      inFlight
        ? Promise.resolve(false)
        : host.snapshot(async tx => {
            const { blocked } = await gateStatus(tx, false, now().getTime());
            if (blocked) return false;
            return (await listFactIds(tx, { types: ['content.asset'], purpose: 'teaching', limit: 1 })).length > 0;
          }),
    shelf: (empty: boolean) =>
      host.snapshot(async tx => {
        const enabled = (await currentResearchSettings(tx))?.enabled ?? true;
        const status = (await readActiveEffectStatus(tx, MAINTENANCE_CALL_LABEL, Date.now())) as unknown as
          | (TextbookMaintenanceTarget & { jobId?: string; witnesses: ReturnType<typeof authoringWitnesses> })
          | undefined;
        if (!empty && !status) {
          return { enabled, hasLearningBasis: true, recommendedTopics: [], preparing: null, bootstrapFailure: null };
        }
        const held = await listMemoryHolds(tx);
        const { snap, snapshots } = await loadFlowDirectorySnapshot(tx, {
          purpose: 'teaching', directory: 'catalog', includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
          excludedIds: held, propagateHolds: true,
        });
        const flow = extractMaintenanceInputFromFlow(snap, { nowMs: now().getTime(), currentDate: '' });
        const goal = await currentGoal(tx);
        const concepts = textbookMaintenanceTopics(flow, goal);
        const target = status?.witnesses.every(
          w => snapshots.get(w.id)?.ref.rev === w.rev && snapshots.get(w.id)?.accessEpoch === w.accessEpoch,
        )
          ? status
          : undefined;
        const title = target && snap.factsById.get(target.conceptIds[0]!) && concepts.find(c => c.id === target.conceptIds[0])?.title;
        const allowed = enabled && !(await deps.carePause.paused(tx));
        const visible = allowed && title && (!target?.goalId || (target.goalId === goal?.id && target.goalRevision === goal?.rev));
        return {
          enabled,
          hasLearningBasis: Boolean(
            goal || concepts.length || snap.factsById.size ||
              (await listFactIds(tx, { types: ['activity.textMaterial', 'capture.source'], purpose: 'storage', limit: 1 })).length,
          ),
          recommendedTopics: empty ? concepts.slice(0, 4).map(({ id, title: conceptTitle }) => ({ id, title: conceptTitle })) : [],
          preparing: visible ? { title, reason: target!.reason, ...(target?.jobId && { jobId: target.jobId }) } : null,
          bootstrapFailure: empty && allowed && !visible ? await latestBootstrapFailure(tx) : null,
        };
      }),
  };
}
