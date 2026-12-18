import { createHash } from 'node:crypto';
import {
  factId, isFactUnavailable, listFactIds, readFactOrigin, readLearnerClock, recordLocalRead, readCurrentSlotOutcome,
  readCurrentValueDerivations,
  listLiveFactRows, manifestFactInputs, parseManifest, readAvailable, revalidateManifest, snapshotFactReaders,
  SURFACE_BLOCK_MASKS, type AssembleLearnerContextInput, type AssembledLearnerContext, type ContextBlockId,
  type ContextSurface, type Db, type ExternalSourceCheck, type FactId, type FactSnapshot, type Json, type LearnerContextAssemblerPort,
  type LiveFactRow, type OmissionLedgerEntry, type PrivacyProfile, type ReadTransaction, type Revision,
  type StalenessWatermarkCheck, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  compareAscii, compareTicksDesc, sameRevisionRef, isNonEmptyString, memoAsync, recordAt,
} from '@mangekyo/module-activity/views/validation';
import { workspaceInput } from '@mangekyo/module-activity/views/workspace-entry-values';
import { organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import {
  applySurfaceMask, ASSEMBLY_TYPES, CONTEXT_FACT_TYPES, createOmissionLedger, MEMORY_TYPES,
  STATIC_BLOCKS, WATERMARK_CONSOLIDATED_TYPES, WATERMARK_RAW_TYPES, claimBlock, type ContextCandidateItem,
} from '@mangekyo/module-companion/views/learner-context-assembler';
import { misconceptionWitnesses, readMisconceptions, type LearnerMisconceptions } from './misconceptions.ts';
import { resolveTurnPacing } from '../core/dialogue-pacing.ts';
import { formatPersonaPrompt, isTemporaryFullSupportActive, PERSONA_REDLINE_SUFFIX } from '@mangekyo/module-companion/views/persona';
import { inferConclusionTier } from '@mangekyo/module-companion/views/understanding';
import {
  interventionLiftType, pickPlaybookRecall, playbookLiftMethod, playbookLiftSlotKey, statusFromLift,
} from '@mangekyo/module-learner/views/playbook';
import {
  buildAuthoringBasis, recentFlowFragments, textbookQuestionLimit, type AuthoringBasisInput, type AuthoringCandidateQuestion,
} from '@mangekyo/module-learner/views/authoring-basis';
import { witness } from '@mangekyo/module-learner/views/memory-evidence';
import { arr as asList, DAY_MS, rec as asRec, str } from '@mangekyo/module-learner/views/mastery';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { assertionSupport } from './assertion-evidence.ts';
import { activeClaimSupport, matchesRef, openFactWith } from './claim-evidence.ts';
import { purpose as teachingPurpose, studioLearner, toWitness, ulidExact, purposeReader } from '../core/identity.ts';
import { purposeAllows, trySync } from '../core/read-support.ts';
import { companionOriginalTypes, companionProfile, readCompanionInventory, type TrackGrade } from './companion-inventory.ts';
import { AssetBasisError, assetType, checkQuestionTeachingSources, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { inspectQuestion, questionBankSnapshot } from './iqdb-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { readShadowEvidence, shadowCarePaused, shadowContextBasis } from './shadow-observations.ts';
import { openWorkbookQuestionSources, type WorkspaceSourceRecipient } from './source-read.ts';
import {
  cleanRecallExcerpt, conversationOrigin, createRecallTimeHorizon, isStudyRecollection, permitsCompanionRecall, permitsRecallFact,
  recallDate, workbookRecallExcerpt, workbookRecallItemId,
} from './companion-recall.ts';

import { providerEndpoint, type TeachingProvider } from '@mangekyo/executor-llm-transport';
import {
  firstTurnJitMessages, fitSelectedNote, type FirstTurnJitRoute, type FirstTurnJitSlots, type FirstTurnJitTokenizer, type JitEvidence,
} from '@mangekyo/teaching/first-turn-jit';
import { canonicalJsonString } from '@mangekyo/kernel';
import type { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import type { WorkspaceWitness } from '../core/context.ts';
import { textSlice } from '../core/reading.ts';
import { studioWorkbookEvidence } from './posttest-reads.ts';
import { readCurrentLearningObject } from './current-learning-object.ts';

import type { StudioMemoryScope } from '@mangekyo/module-activity/views/current-object';
import { recallPacket, recallRegions, type MemoryIntent, type RegionPage } from '@mangekyo/module-companion/views/recall-packet';
import { collectRecallRegions } from './context-regions.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const asStr = (v: unknown, max = 360) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const firstText = (...values: unknown[]) => asStr(values.find(isNonEmptyString));
const recallTextList = (value: unknown) => asList(value).filter(isNonEmptyString);
const isRecallBlock = (blockId: ContextBlockId) => blockId === 'B6' || blockId === 'B7';

export function parseContextSurface(raw: string | null | undefined): ContextSurface {
  const candidate = (raw ?? 'copilot').trim();
  return Object.hasOwn(SURFACE_BLOCK_MASKS, candidate) ? (candidate as ContextSurface) : 'copilot';
}

type FactReaders = ReturnType<typeof snapshotFactReaders>;
const toSnapshot = (tx: ReadTransaction, row: LiveFactRow): FactSnapshot => ({
  ref: { learner: tx.learner, id: row.id, rev: row.currentRev as Revision },
  type: row.type, value: row.data as Json, purpose: row.purpose, accessEpoch: row.accessEpoch as Tick,
});

function isExpired(data: Record<string, unknown>, nowMs: number): boolean {
  const until = typeof data.valid_until === 'string' ? data.valid_until : data.ttl;
  return typeof until === 'string' && Date.parse(until) <= nowMs;
}

function activeBlock(type: string, data: Record<string, unknown>, nowMs: number, checkPlanDates: boolean): ContextBlockId | null {
  if (isExpired(data, nowMs)) return null;
  if (type === 'companion.carePause') return data.active === false || data.resumedAt ? null : 'B0';
  if (type === 'companion.claim') return claimBlock(data);
  if (type === 'companion.memoryAssertion' && data.kind === 'misconception') return null;
  if (type === 'companion.memoryAssertion')
    return asRec(data.belief).forgotten === true || data.cognitive_state === 'resolved' ? null : 'B7';
  if (checkPlanDates && type === 'plan.rule') {
    if (data.kind === 'exam' && typeof data.date === 'string') {
      const ms = Date.parse(`${data.date}T23:59:59.999Z`);
      if (ms < nowMs || ms - nowMs > 14 * DAY_MS) return null;
    }
    if (data.kind === 'session' && typeof data.expiresAt === 'string' && Date.parse(data.expiresAt) <= nowMs) return null;
  }
  return STATIC_BLOCKS[type] ?? null;
}

function personaText(d: Record<string, unknown>) {
  if (['addressAs', 'strictness', 'hintPacing', 'note'].some(key => key in d)) {
    const prompt = trySync(() => formatPersonaPrompt(d));
    if (prompt) return prompt;
  }
  const voice = firstText(d.voice, d.tone, d.name, d.summary, d.text);
  return voice ? voice + PERSONA_REDLINE_SUFFIX : '';
}

function assertionTier(d: Record<string, unknown>) {
  return inferConclusionTier({
    kind: typeof d.kind === 'string' ? d.kind : 'observation',
    sticky: d.sticky === true,
    ...(Array.isArray(d.evidence_refs) ? { evidence_refs: d.evidence_refs as { direction?: string }[] } : {}),
    ...(typeof d.conclusion_tier === 'string'
      ? { conclusion_tier: d.conclusion_tier as 'explicit' | 'deductive' | 'inductive' | 'contradiction' }
      : {}),
  });
}

function candidateFromFact(row: LiveFactRow, blockId: ContextBlockId): ContextCandidateItem | null {
  const d = asRec(row.data);
  const mk = (
    provenance: ContextCandidateItem['provenance'], text: string, sourceLabel: string, priority: number,
    extra: Partial<ContextCandidateItem> = {},
  ): ContextCandidateItem | null => text ? {
    blockId, factId: row.id, rev: row.currentRev, epoch: String(row.accessEpoch), factType: row.type,
    mode: 'following', provenance, text, sourceLabel, priority, ...extra,
  } : null;

  switch (row.type) {
    case 'companion.carePause':
      return mk('system_guard', asStr(d.reason) || '学习者处于关怀暂停状态，请保持温和并暂缓推送催促。', '关怀暂停', 1);
    case 'companion.persona':
      return mk('learner_declared', personaText(d), '同伴人格', 10, { conclusionTier: 'explicit' });
    case 'learner.preference': {
      const text = asStr(d.text);
      const scope = asRec(d.scope);
      const hint = recallTextList([scope.subject, scope.activity, scope.context]).join('/');
      const onboarding = asList(d.tags).includes('onboarding');
      return mk('learner_declared', text && hint ? `[${hint}] ${text}` : text, onboarding ? '引导偏好' : '学习偏好', 12, {
        conclusionTier: 'explicit', isStyleOnly: true,
      });
    }
    case 'companion.claim': {
      const text = asStr(d.text);
      if (blockId === 'B0') return mk('learner_declared', text, '明确拒绝边界', 2, { conclusionTier: 'explicit' });
      if (blockId === 'B2') return mk('turn_confirmed', text, '对话指令', 14, { conclusionTier: 'explicit', isStyleOnly: false });
      return mk('system_inferred', text, '认知假设', 35, { conclusionTier: 'inductive' });
    }
    case 'plan.goal':
    case 'activity.studyGoal': {
      if (d.status && d.status !== 'active') return null;
      const title = firstText(d.text, d.title, d.goal, d.name, d.target);
      const deadline = firstText(d.deadline, d.targetDate);
      return mk('learner_declared', title && deadline ? `${title}（截止 ${deadline}）` : title, '学习目标', 20);
    }
    case 'plan.rule':
      return mk('learner_declared', firstText(d.text, d.rule, d.title, d.summary), '计划规则', 22);
    case 'content.disciplineContext':
      const rubric = [firstText(d.title, d.subject, d.name), firstText(d.examSpec, d.rubric, d.summary, d.body)];
      return mk('learner_declared', rubric.filter(Boolean).join('：'), '考纲与评分规则', 19, { isLocalRubricOverlay: true });
    case 'content.studyMethodTemplate': {
      const steps = asList(d.steps).map(s => asStr(asRec(s).title || s, 80)).filter(Boolean).slice(0, 4);
      return mk('learner_declared', [firstText(d.name, d.title), steps.join(' → ')].filter(Boolean).join('：'), '具名学法模板', 30);
    }
    case 'companion.memoryAssertion': {
      const text = asStr(d.text);
      if (!text) return null;
      const tier = assertionTier(d);
      return mk('system_inferred', text, tier === 'contradiction' ? '待核验冲突' : '片段记忆', 42, { conclusionTier: tier });
    }
    case 'content.externalSource':
      const extText = [firstText(d.title, d.name), firstText(d.summary, d.excerpt)].filter(Boolean).join('：');
      return mk('external_source', extText, '外部学习来源', 46);
    default:
      return null;
  }
}

function contextExclusions(allLive: readonly LiveFactRow[], authorized: ReadonlySet<string>, nowMs: number) {
  const { counts, recordOmission } = createOmissionLedger();
  const claimTurns = new Set<string>();
  for (const row of allLive) {
    const data = asRec(row.data);
    // Do not reintroduce a forgotten, held, expired or corrected claim as a raw turn.
    if (row.type === 'companion.claim') {
      const source = Array.isArray(data.evidence_refs) ? data.evidence_refs[0] : data.source;
      const id = asRec(source).id;
      if (typeof id === 'string') claimTurns.add(id);
    }
    if (authorized.has(row.id)) continue;
    const blockId = activeBlock(row.type, data, nowMs, false);
    if (!blockId) continue;
    const cause = row.purpose.length === 1 && row.purpose[0] === 'storage' ? 'save_only' : 'purpose_denied';
    recordOmission(cause, blockId);
  }
  const preOmissions: OmissionLedgerEntry[] = [...counts.values()];
  return { preOmissions, claimTurns };
}

async function contextRows(tx: ReadTransaction, purposes: readonly string[], types: readonly string[], before?: bigint) {
  const [authorized, allLive] = await Promise.all([
    listLiveFactRows(tx, {
      types,
      purposes: purposes.length ? purposes : [teachingPurpose], order: 'changed_desc',
    }),
    listLiveFactRows(tx, { types: before === undefined ? [...CONTEXT_FACT_TYPES] : ['companion.claim'] }),
  ]);
  // A private correction must still suppress its predecessor. Use the current revision's tick, not its birth.
  const replaced = collectSupersededClaimIds(allLive);
  const rows: LiveFactRow[] = [];
  for (const row of authorized) {
    if (before !== undefined && BigInt(row.changedTick) >= before) continue;
    if (CONTEXT_FACT_TYPES.has(row.type) && !replaced.get(row.type)?.has(row.id)) rows.push(row);
    if (rows.length === (before === undefined ? 160 : 24)) break;
  }
  return { rows, authorized, allLive };
}

function contextWindow(
  authorized: readonly LiveFactRow[], allLive: readonly LiveFactRow[], nowMs: number,
  rawRecallAllowed: (row: LiveFactRow) => boolean,
  held?: ReadonlySet<string>,
) {
  // The watermark covers all authorized rows, including turns outside the context window.
  const authorizedIds = new Set<string>();
  let rawMax = 0n, consolidatedMax = 0n;
  for (const row of authorized) {
    const tick = BigInt(row.createdTick);
    if (WATERMARK_RAW_TYPES.has(row.type) && tick > rawMax) rawMax = tick;
    if (WATERMARK_CONSOLIDATED_TYPES.has(row.type) && tick > consolidatedMax) consolidatedMax = tick;
    if (!CONTEXT_FACT_TYPES.has(row.type)) continue;
    authorizedIds.add(row.id);
  }
  const { preOmissions, claimTurns } = contextExclusions(allLive, authorizedIds, nowMs);
  if (held?.size) {
    for (const row of allLive) {
      if (!held.has(row.id) || !MEMORY_TYPES.has(row.type)) continue;
      const data = asRec(row.data);
      for (const ref of [...asList(data.evidence_refs), ...asList(data.evidence), ...asList(data.sourceRefs)]) {
        if (typeof asRec(ref).id === 'string') claimTurns.add(asStr(asRec(ref).id));
      }
    }
  }
  const stale = rawMax > consolidatedMax;
  const watermark: StalenessWatermarkCheck = {
    scopeKey: 'learner_memory', consolidatedTick: String(consolidatedMax), latestRawTick: String(rawMax), stale,
  };
  const freshRaw = !stale ? [] : authorized
    .filter(r => (r.type === 'activity.studyTurn' || r.type === 'activity.workbookAttempt') &&
      !claimTurns.has(r.id) && BigInt(r.createdTick) > consolidatedMax && rawRecallAllowed(r))
    .sort((a, b) => compareTicksDesc(a.createdTick, b.createdTick) || compareAscii(a.id, b.id))
    .slice(0, 3);
  return { preOmissions, watermark, freshRaw };
}

function rawEvidenceText(row: LiveFactRow) {
  const data = asRec(row.data);
  if (row.type === 'activity.studyTurn') return asStr(data.answer, 140);
  return asList(data.feedback).map(asRec).filter(f => f.result === 'incorrect' || f.result === 'partial')
    .map(f => asStr(f.note || f.questionId, 60)).filter(Boolean).slice(0, 2).join('；');
}

export async function memoryBasis(
  tx: ReadTransaction, snapshot: FactSnapshot,
  input: Pick<AssembleLearnerContextInput, 'currentObject' | 'now' | 'recipientCheck'>, nowMs: number,
  purposes: readonly string[], held: ReadonlySet<string>, readers: FactReaders,
  allowRecall?: (fact: FactSnapshot) => boolean,
) {
  const current = input.currentObject?.id;
  const accepted = async (facts: readonly (FactSnapshot | undefined)[]) =>
    (await Promise.all(facts.map(f => f && (!allowRecall || allowRecall(f)) && input.recipientCheck(f)))).every(Boolean);
  if (snapshot.type === 'companion.claim') {
    const support = await activeClaimSupport(tx, snapshot, nowMs, current, held);
    if (!support || !purposes.some(p => [snapshot, ...support].every(f => purposeAllows(f.purpose, p)))) return;
    if (await accepted(support)) return support.map(f => toWitness(f, 'following'));
    return;
  }
  return firstForPurpose<ContextBasis>(purposes, async purpose => {
    if (!purposeAllows(snapshot.purpose, purpose)) return;
    const basis = await assertionSupport(tx, snapshot, purpose, current, input.now);
    if (!basis?.length || basis.some(ref => held.has(ref.id))) return;
    const reader = readers(purpose, () => true);
    const opened = await Promise.all(basis.map(ref => readAvailable(() => reader.reopen({ ...workspaceInput(ref), type: ref.type }))));
    return await accepted(opened) ? basis : undefined;
  });
}

async function firstForPurpose<T>(purposes: readonly string[], read: (purpose: string) => Promise<T | undefined>) {
  for (const purpose of purposes) {
    const result = await read(purpose);
    if (result !== undefined) return result;
  }
  return undefined;
}

export async function openAuthorizedWorkbookRecall(
  tx: ReadTransaction,
  submission: FactSnapshot,
  itemId: string | undefined,
  purposes: readonly string[],
  held: ReadonlySet<string>,
  recipientCheck: (fact: FactSnapshot) => boolean | Promise<boolean> = () => true,
  maySend?: WorkspaceSourceRecipient,
): Promise<{ readonly excerpt: string; readonly basis: ContextBasis } | undefined> {
  const targetItem = workbookRecallItemId(submission.value, itemId);
  if (!targetItem) return;
  const excerpt = workbookRecallExcerpt(submission.value, targetItem);
  if (!excerpt) return;
  const recipientId = maySend?.recipientId ?? (recipientCheck as WorkspaceSourceRecipient).recipientId;
  const recallMaySend: WorkspaceSourceRecipient = Object.assign(
    (fact: FactSnapshot) => (!maySend || maySend(fact)) && !held.has(fact.ref.id) && permitsRecallFact(fact),
    recipientId ? { recipientId } : {},
  );
  return firstForPurpose(purposes, async purpose => {
    if (!purposeAllows(submission.purpose, purpose)) return;
    const tracked: { fact: FactSnapshot; mode: 'pinned' | 'following' }[] = [];
    let opened: Awaited<ReturnType<typeof openWorkbookQuestionSources>>;
    try {
      opened = await openWorkbookQuestionSources(tx, submission, {
        purpose,
        maySend: recallMaySend,
        track: (fact, mode) => { tracked.push({ fact, mode: mode ?? 'following' }); },
      }, targetItem);
    } catch {
      return undefined;
    }
    if (!opened) return;
    for (const { fact } of tracked) {
      if (held.has(fact.ref.id) || !permitsRecallFact(fact) || !(await recipientCheck(fact))) return;
    }
    return { excerpt, basis: tracked.map(({ fact, mode }) => toWitness(fact, mode)) };
  });
}

async function liveAnchors(
  input: AssembleLearnerContextInput, purposes: readonly string[], readers: FactReaders, held: ReadonlySet<string>,
) {
  const anchors: ContextCandidateItem[] = [];
  if (input.currentObject && !held.has(input.currentObject.id)) {
    const { id, rev, kind } = input.currentObject;
    anchors.push({
      blockId: 'B4', provenance: 'learner_declared', factId: id, rev,
      text: `当前学习对象（${kind} · ${id}@v${rev}）`, sourceLabel: '当前对象', priority: 5,
    });
  }
  let matched = 0;
  for (const id of new Set(input.anchorIds)) {
    if (matched >= 8) break;
    if (held.has(id) || !ulidExact.test(id)) continue;
    const fact = await firstForPurpose(purposes, p => openFactWith(readers(p, () => true), id as FactId));
    if (!fact || MEMORY_TYPES.has(fact.type)) continue;
    matched += 1;
    if (!(await input.recipientCheck(fact))) continue;
    const d = asRec(fact.value);
    anchors.push({
      blockId: 'B4', provenance: 'learner_declared', factId: fact.ref.id, rev: fact.ref.rev,
      epoch: String(fact.accessEpoch), factType: fact.type,
      text: firstText(d.title, d.name) || asStr(d.text, 120) || fact.ref.id, sourceLabel: '锚定对象', priority: 6,
    });
  }
  return anchors;
}

function contextPlaybook(
  tx: ReadTransaction, snapshot: FactSnapshot, nowMs: number, purposes: readonly string[], held: ReadonlySet<string>,
  check: (fact: FactSnapshot) => boolean | Promise<boolean>, readers: FactReaders, trials?: readonly string[],
) {
  return readPlaybookRecall(snapshot, nowMs, async ref => {
    if (held.has(ref.id)) return;
    return firstForPurpose(purposes, async p => {
      const fact = await readAvailable(() => readers(p, () => true).reopen({ ...ref, mode: 'following' }));
      return fact && await check(fact) ? fact : undefined;
    });
  }, tx, trials, purposes.includes(teachingPurpose));
}

type PlaybookRecall = NonNullable<Awaited<ReturnType<typeof readPlaybookRecall>>>;
function playbookCandidate(row: LiveFactRow, recall: PlaybookRecall) {
  const { title, steps, counters, basis, antiPattern, pinned, legacy, verified } = recall;
  const caution = counters.length ? `反例注意：${counters.slice(0, 2).join('；')}` : '';
  return {
    blockId: 'B5', factId: row.id, rev: row.currentRev, epoch: String(row.accessEpoch), factType: row.type,
    provenance: 'system_inferred', conclusionTier: 'deductive', isAntiPattern: antiPattern, priority: antiPattern ? 23 : 28,
    basis: basis.map(f => toWitness(f, 'following')),
    text: [asStr(title, 64), steps.slice(0, 3).join('；'), caution].filter(Boolean).join(' · '),
    sourceLabel: pinned ? '你的偏好' : antiPattern ? '避坑经验' : verified ? '已验证学法' : recall.trial ? '试用教法' : '历史学法',
    antiPattern, pinned, legacy, trial: recall.trial,
  } as const;
}

export function createLearnerContextAssembler(
  tx: ReadTransaction, options: {
    readonly causes?: LearnerMisconceptions;
    readonly suppressedConceptIds?: ReadonlySet<string>;
    readonly candidates?: readonly ContextCandidateItem[];
    readonly companionRecall?: {
      readonly carePaused: boolean; readonly maySend?: WorkspaceSourceRecipient;
      readonly sessionId?: string; readonly turnId?: string; readonly workspace?: boolean;
      readonly trackGrade?: TrackGrade;
    };
    readonly pacing?: { readonly carePaused: boolean; readonly sameProblemStuckRounds: number };
    readonly externalCheck?: ExternalSourceCheck;
    readonly alreadyInPrompt?: readonly (AssembledLearnerContext['witnesses'][number] & { readonly text: string })[];
  } = {},
) {
  const snapshot = async (): Promise<ContextRead> => ({ tx, held: await listMemoryHolds(tx), readers: snapshotFactReaders(tx) });
  const assembler = {
    async firstTurn(request: FirstTurnRequest) {
      return firstTurnSlots(await snapshot(), request);
    },
    async recall(request: MemoryRequest) {
      return assembleRecall(await snapshot(), request);
    },
    async assemble(input: AssembleLearnerContextInput) {
      const { held, readers: factReaders } = await snapshot();
      const heldFactIds = options.suppressedConceptIds ? new Set([...held, ...options.suppressedConceptIds]) : held;
      const parsedNow = Date.parse(input.now);
      const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
      const purposes = input.purposeMask.length ? input.purposeMask : SURFACE_BLOCK_MASKS[input.surface].defaultPurposeMask;
      const effectivePurposeMask = [...new Set(purposes)];

      const companion = options.companionRecall;
      const profile = companion?.workspace && !companion.carePaused && input.surface === 'copilot' &&
        input.privacyProfile === 'standard' && effectivePurposeMask.includes('teaching') && !input.blindRehearsal;
      const types = profile ? [...ASSEMBLY_TYPES, ...companionOriginalTypes] : ASSEMBLY_TYPES;
      const { authorized, allLive, rows } = await contextRows(tx, effectivePurposeMask, types);
      const recallPaused = companion && (companion.carePaused || input.privacyProfile === 'ephemeral_24h');
      const soften = companion ? createRecallTimeHorizon(nowMs, input.timeZone) : undefined;
      const occurredAt = new Map<string, string | number>();
      const { watermark, freshRaw, preOmissions } = contextWindow(authorized, allLive, nowMs, row => {
        if (!companion) return true;
        if (recallPaused || heldFactIds.has(row.id) || !permitsCompanionRecall(row.type, row.data, row.purpose)) return false;
        return row.type === 'activity.studyTurn'
          ? isStudyRecollection(rawEvidenceText(row))
          : Boolean(workbookRecallExcerpt(row.data));
      }, companion ? heldFactIds : undefined);
      const candidates: ContextCandidateItem[] = [];
      const turns = new Map(authorized.filter(r => r.type === 'activity.studyTurn').map(r => [String(r.id), r]));
      if (profile) {
        const plans = authorized.filter(row => {
          const d = asRec(row.data);
          return !heldFactIds.has(row.id) && purposeAllows(row.purpose, 'teaching') && (
            (row.type === 'plan.rule' && d.kind === 'exam') ||
            (['plan.goal', 'activity.studyGoal'].includes(row.type) && (!d.status || d.status === 'active'))
          ) && activeBlock(row.type, d, nowMs, true) && permitsCompanionRecall(row.type, d, row.purpose);
        });
        const allowed = await Promise.all(plans.map(async row => {
          const fact = toSnapshot(tx, row);
          return await input.recipientCheck(fact) && (!companion.maySend || companion.maySend(fact)) ? fact : undefined;
        }));
        const goal = allowed.find(f => f && f.type !== 'plan.rule');
        const exam = allowed.filter(f => f?.type === 'plan.rule')
          .sort((a, b) => compareAscii(str(asRec(a?.value).date), str(asRec(b?.value).date)))[0];
        const inventory = await readCompanionInventory(
          tx, companion.maySend ?? (() => true), nowMs, companion.trackGrade, heldFactIds, authorized, input.recipientCheck,
        );
        candidates.push(companionProfile(inventory, goal, exam, companion.trackGrade));
      }
      const pacingBasis: ContextBasis[number][] = [];
      let hoursToExam: number | null = null;
      let overriddenByLearner = false;
      const playbooks: ReturnType<typeof playbookCandidate>[] = [];

      async function includeFact(row: LiveFactRow, blockId: ContextBlockId) {
        const omit = (cause: 'held' | 'purpose_denied') => { preOmissions.push({ cause, blockId, count: 1 }); };
        const snapshot = toSnapshot(tx, row);
        const history = companion && isRecallBlock(blockId);
        if (history && (recallPaused || !permitsRecallFact(snapshot))) return;
        if (history && heldFactIds.has(row.id)) return omit('held');
        if (!await input.recipientCheck(snapshot)) return omit('purpose_denied');
        if (options.pacing && !heldFactIds.has(row.id)) {
          const data = asRec(row.data);
          if (row.type === 'companion.persona') {
            overriddenByLearner = isTemporaryFullSupportActive({
              temporaryFullSupportUntil: asStr(data.temporaryFullSupportUntil),
            }, input.now);
          } else if (input.privacyProfile !== 'turn_only' && blockId === 'B3') {
            const exam = row.type === 'plan.rule' && data.kind === 'exam' ? data.date : data.examDate;
            const examAt = Date.parse(asStr(exam));
            const hours = (examAt - nowMs) / 3_600_000;
            if (hours >= 0 && hours <= 48 && (hoursToExam === null || hours < hoursToExam)) {
              hoursToExam = hours;
              pacingBasis.push(toWitness(snapshot, 'following'));
            }
          }
        }
        if (row.type === 'learner.playbook') {
          if (heldFactIds.has(row.id)) return omit('held');
          const recall = await contextPlaybook(
            tx, snapshot, nowMs, effectivePurposeMask, heldFactIds, input.recipientCheck, factReaders,
          );
          if (!recall) return omit('purpose_denied');
          playbooks.push(playbookCandidate(row, recall));
          return;
        }
        const candidate = companion && row.type === 'companion.carePause'
          ? candidateFromFact({ ...row, data: {} }, blockId)
          : candidateFromFact(row, blockId);
        if (!candidate && row.type !== 'companion.claim') return;
        let date = history ? recallDate(row.data) : undefined;
        const recallSupport = history ? (fact: FactSnapshot) => {
          date ??= recallDate(fact.value);
          return permitsRecallFact(fact);
        } : undefined;
        const basis = MEMORY_TYPES.has(row.type)
          ? await memoryBasis(tx, snapshot, input, nowMs, effectivePurposeMask, heldFactIds, factReaders, recallSupport)
          : [];
        if (!basis) return omit('purpose_denied');
        if (date !== undefined) occurredAt.set(row.id, date);
        if (candidate && history && companion.sessionId && row.type === 'companion.memoryAssertion') {
          const turnId = asStr(asRec(asRec(row.data).belief).turn);
          const origin = turns.get(turnId);
          if (origin && !basis.some(w => w.id === origin.id)) {
            const source = toSnapshot(tx, origin);
            if (heldFactIds.has(origin.id) || !permitsRecallFact(source) || !await input.recipientCheck(source) ||
                (companion.maySend && !companion.maySend(source))) return;
            candidates.push({ ...candidate, basis: [...basis, toWitness(source, 'following')] });
            return;
          }
        }
        if (candidate) candidates.push({ ...candidate, basis });
      }
      for (const row of rows) {
        const blockId = activeBlock(row.type, asRec(row.data), nowMs, true);
        if (blockId) await includeFact(row, blockId);
      }
      const selected = pickPlaybookRecall(playbooks);
      if (selected.length < playbooks.length)
        preOmissions.push({ cause: 'budget', blockId: 'B5', count: playbooks.length - selected.length });
      candidates.push(...selected, ...await liveAnchors(input, effectivePurposeMask, factReaders, heldFactIds));
      for (const row of freshRaw) {
        const snapshot = toSnapshot(tx, row);
        if (heldFactIds.has(row.id) || !(await input.recipientCheck(snapshot))) continue;
        let text = rawEvidenceText(row);
        let basis: ContextBasis = [];
        if (companion && row.type === 'activity.workbookAttempt') {
          const verified = await openAuthorizedWorkbookRecall(
            tx, snapshot, undefined, effectivePurposeMask, heldFactIds, input.recipientCheck, companion.maySend,
          );
          if (!verified) {
            preOmissions.push({ cause: 'purpose_denied', blockId: 'B7', count: 1 });
            continue;
          }
          text = asStr(verified.excerpt, 140);
          basis = verified.basis;
        }
        const date = companion ? recallDate(row.data) : undefined;
        if (date !== undefined) occurredAt.set(row.id, date);
        if (text) candidates.push({
          blockId: 'B7', provenance: 'learner_declared', factId: row.id, rev: row.currentRev, epoch: String(row.accessEpoch),
          factType: row.type, text, sourceLabel: companion ? '先前作答' : '最新原始证据（巩固未追平直读）',
          conclusionTier: 'explicit', priority: 36, ...(basis.length ? { basis } : {}),
        });
      }

      let consecutiveFailures = 0;
      if (input.privacyProfile !== 'turn_only' && !recallPaused) {
        if (input.surface === 'copilot' && options.externalCheck && effectivePurposeMask.includes('teaching') &&
            /跟读|连播|回听/u.test(input.query ?? '') && !options.pacing?.carePaused && !await shadowCarePaused(tx, nowMs)) {
          const observations = await readShadowEvidence(tx, input.now, { check: options.externalCheck, held: heldFactIds });
          for (const item of observations) {
            const basis = await shadowContextBasis(tx, item, input.recipientCheck);
            if (!basis) continue;
            const { evidence, fact } = item;
            candidates.push({
              blockId: 'B7', provenance: 'learner_declared', conclusionTier: 'explicit', priority: 31,
              factId: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, factType: fact.type, mode: 'following',
              sourceLabel: evidence.sourceLabel,
              text: `你上次跟读「${asStr(evidence.sentence, 140)}」时自评「${evidence.ratingLabel}」。`,
              basis,
            });
            break;
          }
        }
        if (effectivePurposeMask.includes('teaching') && allLive.some(r => r.type === 'learner.misconception' ||
            (r.type === 'companion.mistakeCrystal' && asRec(r.data).conceptId) || asRec(r.data).kind === 'misconception')) {
          const { items } = await readMisconceptions(tx,
            companion ? f => permitsRecallFact(f) && (!companion.maySend || companion.maySend(f)) : options.causes ?? (() => true),
            undefined, { check: async f => input.recipientCheck(f) });
          for (const item of items) {
            const [fact, ...sources] = misconceptionWitnesses(item);
            if (!fact || heldFactIds.has(item.value.conceptId)) continue;
            candidates.push({
              blockId: 'B6', provenance: 'system_inferred', conclusionTier: 'inductive', priority: 32,
              factId: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, factType: fact.type, mode: 'following',
              text: item.value.rule, sourceLabel: '错因结晶', basis: sources.map(s => toWitness(s, 'pinned')),
            });
          }
        }
        const cog = await collectCognitionB6Signals(tx, {
          effectivePurposeMask, heldFactIds, factReaders, recipientCheck: input.recipientCheck,
          ...(companion && { allowRecall: permitsRecallFact }),
          focusIds: new Set([...(input.currentObject ? [input.currentObject.id] : []), ...(input.anchorIds ?? [])]),
        });
        preOmissions.push(...cog.omissions);
        candidates.push(...cog.items);
        if (cog.failures.length === 2) {
          consecutiveFailures = 2;
          pacingBasis.push(...cog.failures.flat());
        }
      }

      candidates.push(...(options.candidates ?? []));

      // Compare whole entries before budgeting. A shared phrase, stale revision, or supporting witness is insufficient.
      const unique = candidates.filter(item => {
        if (item.blockId !== 'B2' && !(item.blockId === 'B7' && item.factType === 'activity.studyTurn')) return true;
        return !options.alreadyInPrompt?.some(w =>
          w.id === item.factId && w.rev === item.rev && w.epoch === item.epoch &&
          w.type === item.factType && w.mode === 'following' && w.text === item.text,
        );
      });
      const question = input.query?.replace(/^(?:\[[^\n]*\]\n)+/, '').trim() ?? '';
      const pacing = options.pacing && !input.blindRehearsal && !SURFACE_BLOCK_MASKS[input.surface].stripPersona
        ? resolveTurnPacing({
            ...options.pacing, nowMs, timeZone: input.timeZone, hoursToExam, consecutiveFailures, overriddenByLearner,
          }, question)
        : undefined;
      const visible = soften ? unique.flatMap(item => {
        if (!isRecallBlock(item.blockId)) return [item];
        if (recallPaused || !permitsCompanionRecall(item.factType ?? '', {}, [], item.text)) return [];
        const refs = [item.factId, ...(item.basis ?? []).map(w => w.id)];
        const origin = conversationOrigin(companion, refs.flatMap(id => {
          const row = id && turns.get(id);
          return row ? [{ id: row.id, sessionId: asRec(row.data).sessionId }] : [];
        }));
        const date = !origin || origin === '历史会话' ? occurredAt.get(item.factId ?? '') : undefined;
        const sourceLabel = (origin ? origin + '·' : '') + soften(item.sourceLabel);
        return [{ ...item, text: soften(item.text, date), sourceLabel }];
      }) : unique;
      const assembled = applySurfaceMask(input.surface, input.privacyProfile, visible, {
        ...(pacing && { pacing, pacingBasis }),
        heldFactIds, preOmissions, watermark: [watermark], staleFallbackUsed: watermark.stale, hashFn: sha256,
        ...(input.tokenBudgetOverride !== undefined ? { tokenBudgetOverride: input.tokenBudgetOverride } : {}),
        ...(input.blindRehearsal !== undefined ? { blindRehearsal: input.blindRehearsal } : {}),
      });
      if (!pacing || pacing.mode === 'leave_space' || !assembled.blocks.some(block => block.id === 'B1')) return assembled;
      return { ...assembled, dialoguePacing: pacing.mode, guard: pacing.guard };
    },
  };
  return assembler satisfies LearnerContextAssemblerPort;
}

export async function previewLearnerContext(
  db: Db, surfaceRaw: string | null | undefined, options?: { readonly privacyProfile?: PrivacyProfile; readonly query?: string },
): Promise<AssembledLearnerContext> {
  const surface = parseContextSurface(surfaceRaw);
  const mask = SURFACE_BLOCK_MASKS[surface];
  return db.snapshot({ learner: studioLearner }, tx =>
    createLearnerContextAssembler(tx).assemble({
      surface, privacyProfile: options?.privacyProfile ?? 'standard', purposeMask: mask.defaultPurposeMask,
      ...(options?.query ? { query: options.query } : {}), recipientCheck: async () => true,
      now: new Date().toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
      ...(mask.stripPersona ? { blindRehearsal: true } : {}),
    }),
  );
}

export type LoadAuthoringBasisInput = AuthoringBasisInput & {
  readonly surface?: ContextSurface; readonly includeCraftPlaybooks?: boolean; readonly allowUnverifiedPractice?: boolean;
};

export const assembleTeachingContext = (
  tx: ReadTransaction, surface: ContextSurface, maySend: (fact: FactSnapshot) => boolean,
  options: { readonly query?: string; readonly anchorIds?: readonly string[] },
) => createLearnerContextAssembler(tx).assemble({
  surface, privacyProfile: 'standard', purposeMask: ['teaching'],
  ...(options.query ? { query: options.query } : {}), ...(options.anchorIds?.length ? { anchorIds: options.anchorIds } : {}),
  recipientCheck: async fact => maySend(fact), now: new Date().toISOString(),
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
});

export async function loadAuthoringBasis(
  tx: ReadTransaction, input: LoadAuthoringBasisInput, maySend: (fact: FactSnapshot) => boolean,
) {
  const anchorIds = [...new Set([...(input.conceptId ? [input.conceptId] : []), ...(input.conceptIds ?? [])])];
  const heldFactIds = await listMemoryHolds(tx);
  const learningAsOfMs = Date.now();
  const [{ snap, snapshots, conceptsFor }, assembledContext, { items: crystals }, craft] = await Promise.all([
    questionBankSnapshot(tx, { purpose: 'teaching', maySend, learningAsOfMs }, heldFactIds),
    assembleTeachingContext(tx, input.surface ?? 'copilot', maySend, { ...(input.topic ? { query: input.topic } : {}), anchorIds }),
    readMisconceptions(tx, maySend, anchorIds),
    input.includeCraftPlaybooks
      ? collectCraftPlaybookSignals(tx, 'teaching', maySend, anchorIds) : Promise.resolve({ playbooks: [], facts: [] }),
  ]);
  const recent = input.mode === 'full' && anchorIds.length ? recentFlowFragments(snap, learningAsOfMs, heldFactIds) : undefined;
  const prioritySourceIds = anchorIds.flatMap(id => recent?.get(id)?.map(item => item.id) ?? []);
  const misconceptions = crystals.flatMap(item => {
    const [fact, ...sources] = misconceptionWitnesses(item);
    return fact ? [{ fact, sources, value: item.value }] : [];
  });
  const context = buildAuthoringBasis({
    ...input, snap, heldFactIds, misconceptions, prioritySourceIds,
    assembledContext,
  });
  const witnessIds = new Set(context.witnessFactIds);
  const candidateQuestions: AuthoringCandidateQuestion[] = [];
  if ((input.mode === 'full' || input.mode === 'cheatsheet') && context.conceptIds.length) {
    const read = purposeReader(tx, fact => !heldFactIds.has(fact.ref.id) && maySend(fact));
    for (const [questionId, fact] of snapshots) {
      if (fact.type !== assetType || heldFactIds.has(questionId) || asRec(fact.value).kind !== 'question') continue;
      const asset = trySync(() => questionAsset(fact.value));
      if (!asset) continue;
      // 题目已入库时，考查关系可能仍在待审。只补充题版直接引用的当前概念。
      const linked = new Set(conceptsFor(questionId));
      for (const source of asset.basis ?? []) {
        if (snapshots.get(source.id)?.ref.rev === source.rev) linked.add(source.id);
      }
      const conceptIds = context.conceptIds.filter(id => linked.has(id));
      if (!conceptIds.length) continue;
      const { id, rev } = fact.ref;
      const bank = await inspectQuestion(tx, id, rev, input.allowUnverifiedPractice);
      if (!bank?.public.practiceReady) continue;
      try {
        await checkQuestionTeachingSources(read, asset);
      } catch (error) {
        if (!(error instanceof AssetBasisError) && !isFactUnavailable(error)) throw error;
        continue;
      }
      const prompt = asStr(bank.public.prompt, 240).toWellFormed();
      if (!prompt) continue;
      candidateQuestions.push({ questionId, rev, prompt, conceptIds });
      witnessIds.add(questionId);
      if (candidateQuestions.length >= textbookQuestionLimit) break;
    }
  }
  const basis = new Map(snapshots);
  for (const { fact, sources } of misconceptions) {
    if (!witnessIds.has(fact.ref.id)) continue;
    for (const source of [fact, ...sources]) basis.set(source.ref.id, source);
  }
  for (const fact of craft.facts) basis.set(fact.ref.id, fact);
  return {
    context: candidateQuestions.length ? { ...context, candidateQuestions, witnessFactIds: [...witnessIds] } : context,
    snapshots: basis, craftPlaybooks: craft.playbooks,
  };
}

export async function readPlaybookEvidence(tx: ReadTransaction, snapshot: FactSnapshot, teaching = false) {
  const data = asRec(snapshot.value);
  if (typeof data.version !== 'number') return;
  const key = playbookLiftSlotKey(snapshot.ref.id, data.version);
  const load = (purpose: string) => readCurrentSlotOutcome<{
    playbookId: string; version: number; strategyId: string; polarity: unknown; summary?: unknown; verificationRefs?: unknown;
  }>(
    tx, { learner: tx.learner, type: interventionLiftType, key },
    playbookLiftMethod, purpose,
  );
  const slot = (teaching ? await load(teachingPurpose) : undefined) ?? await load('background-research');
  if (slot?.outcome.kind !== 'value') return;
  const v = slot.outcome.value;
  if (v.playbookId !== snapshot.ref.id || v.version !== data.version) return;
  if (v.strategyId !== data.strategyId || v.polarity !== data.polarity) return;
  if (!v.summary || !Array.isArray(v.verificationRefs) || !v.verificationRefs.length) return;
  return { id: slot.id, summary: asRec(v.summary), verificationRefs: v.verificationRefs.map(witness) };
}

function playbookPolicy(data: Record<string, unknown>, nowMs: number) {
  const { polarity, status } = data;
  if (polarity !== undefined && polarity !== 'effective' && polarity !== 'anti_pattern') return;
  const legacy = polarity === undefined;
  if (data.withdrawn === true || status === 'disputed' || status === 'retired' || (legacy && status === 'demoted')) return;
  const { learnerPin, sticky, ttlUntil } = asRec(data.governance);
  const pinned = learnerPin === true;
  const expires = typeof ttlUntil === 'string' ? Date.parse(ttlUntil) : Infinity;
  if (!pinned && sticky !== true && !(expires > nowMs)) return;
  const counters = recallTextList(data.counterexamples);
  const steps = recallTextList(data.action_how ?? data.strategy_steps);
  const antiPattern = polarity === 'anti_pattern' || (legacy && counters.length > 0);
  return { polarity, legacy, pinned, antiPattern, steps, counters } as const;
}

function matchesTrial(data: Record<string, unknown>, concepts: readonly string[], provisional: boolean) {
  if (!recallTextList(asRec(data.scope).triggerConcepts).some(concept => concepts.includes(concept))) return false;
  if (provisional) return true;
  if (data.status !== 'candidate' && data.status !== undefined) return false;
  return ['system_distilled', 'merged'].includes(String(asRec(data.dedup_meta).origin));
}

export async function readPlaybookRecall(
  snapshot: FactSnapshot, nowMs: number,
  reopen: (ref: ReturnType<typeof witness>) => Promise<FactSnapshot | undefined>,
  tx?: ReadTransaction, trialConcepts: readonly string[] = [], teaching = true,
) {
  const data = asRec(snapshot.value);
  const policy = playbookPolicy(data, nowMs);
  if (!policy) return;
  const { polarity, legacy, pinned, antiPattern, steps, counters } = policy;
  const evidence = !legacy && tx ? await readPlaybookEvidence(tx, snapshot, teaching) : undefined;
  const status = polarity === undefined ? data.status : statusFromLift(polarity, evidence?.summary.verdict);
  const verified = status === 'verified';
  const provisional = status === 'provisional_effective';
  const trial = !antiPattern && (status === 'candidate' || provisional) && matchesTrial(data, trialConcepts, provisional);
  if (!legacy && !pinned && !verified && !trial) return;
  if (!steps.length && !counters.length) return;
  const refs = asList(asRec(data.reflection).evidence_refs ?? data.evidence_refs);
  if (!legacy && !refs.length) return;
  const basis: FactSnapshot[] = [];
  for (const raw of [...refs, ...(evidence?.verificationRefs ?? [])]) {
    const ref = trySync(() => witness(raw));
    if (!ref) return;
    const fact = await readAvailable(() => reopen(ref));
    if (!fact || !matchesRef(fact, ref)) return;
    basis.push(fact);
  }
  const title = str(data.strategyId);
  const triggers = recallTextList(data.trigger_when);
  return { title, triggers, steps, counters, basis, antiPattern, verified, pinned, legacy, status, trial: trial && !pinned };
}

export async function collectCraftPlaybookSignals(
  tx: ReadTransaction, purpose: string, maySend: (fact: FactSnapshot) => boolean, trialConcepts: readonly string[] = [],
) {
  const held = await listMemoryHolds(tx);
  const readers = snapshotFactReaders(tx);
  const rows = await listLiveFactRows(tx, { types: ['learner.playbook'], purpose, order: 'changed_desc' });
  const items: (PlaybookRecall & { id: string })[] = [];
  for (const row of rows.slice(0, 32)) {
    if (held.has(row.id)) continue;
    const snap = toSnapshot(tx, row);
    if (!maySend(snap)) continue;
    const recall = await contextPlaybook(tx, snap, Date.now(), [purpose], held, maySend, readers, trialConcepts);
    if (!recall) continue;
    items.push({ ...recall, id: row.id, basis: [snap, ...recall.basis] });
  }
  const picked = pickPlaybookRecall(items);
  return {
    playbooks: picked.map(({ id, antiPattern, verified, title, triggers, steps, counters }) => ({
      id, polarity: antiPattern ? 'anti_pattern' as const : 'effective' as const, verified,
      title: title || id, triggerWhen: triggers, actionHow: steps, ...(counters.length ? { counterexamples: counters } : {}),
    })),
    facts: picked.flatMap(i => i.basis),
  };
}

const ENV_ACTION_PRIORITY: Readonly<Record<string, number>> = {
  counterexample: 5, representation_shift: 4, retrieval_cue: 3, micro_etude: 2, neutral_probe: 1, silent: 0,
};

type ContextBasis = NonNullable<ContextCandidateItem['basis']>;

function stoppingSignal(raw: unknown, basis: ContextBasis) {
  const s = asRec(raw);
  const reason = asStr(s.reason, 40);
  if (typeof s.stop_recommended !== 'boolean' || !reason) return;
  if (!s.stop_recommended && reason === 'no_observed_kcs') return { text: '', basis };
  const fatigueKind: ContextCandidateItem['fatigue_kind'] = s.stop_recommended && reason === 'fatigue_early_stop'
    && (s.fatigue_kind === 'rush' || s.fatigue_kind === 'slow') ? s.fatigue_kind : null;
  const counts = `(d=${Number(s.due_count) || 0} u=${Number(s.high_uncertainty_count) || 0} e=${Number(s.exam_urgent_count) || 0})`;
  const message = reason === 'fatigue_early_stop' ? 'fatigue_early_stop 疲惫早停: 建议收工'
    : s.stop_recommended ? `建议收工(${reason})` : `节奏(${reason})`;
  return { text: `${message} ${counts}`, basis, fatigueKind };
}

function interactionPolicy(raw: unknown) {
  const env = asRec(raw);
  const action = asStr(env.action, 28);
  const scale = asStr(env.local_scale, 20);
  const micro = asStr(env.micro_response, 20);
  if (!action && !scale && !micro) return;
  const parts = [action || 'neutral_probe', scale || 'expanded', micro || 'fast_lane', asStr(env.explanation_depth, 24)] as const;
  return { action: parts[0], text: parts.filter(Boolean).join('/') + (env.representation_shift === true ? ' shift=1' : '') };
}

async function collectCognitionB6Signals(
  tx: ReadTransaction,
  ctx: {
    readonly effectivePurposeMask: readonly string[]; readonly heldFactIds: ReadonlySet<string>;
    readonly factReaders: FactReaders;
    readonly recipientCheck: AssembleLearnerContextInput['recipientCheck']; readonly focusIds: ReadonlySet<string>;
    readonly allowRecall?: (fact: FactSnapshot) => boolean;
  },
): Promise<{
  readonly items: readonly ContextCandidateItem[];
  readonly omissions: readonly OmissionLedgerEntry[];
  readonly failures: ContextBasis[];
}> {
  const [forecasts, rawCognition] = await Promise.all([
    readCurrentValueDerivations<unknown>(tx, 'predict.forecast', 24).catch(() => []),
    readCurrentValueDerivations<unknown>(tx, 'learner.cognition', 8).catch(() => []),
  ]);
  const merged = [...forecasts, ...rawCognition].sort(
    (a, b) => compareTicksDesc(a.effective_tick, b.effective_tick) || compareAscii(a.id, b.id),
  );
  if (!merged.length) return { items: [], omissions: [], failures: [] };
  const observations = new Map<string, { at: string; failed: boolean; basis: ContextBasis }>();
  const omissions: OmissionLedgerEntry[] = [];
  async function openBasis(manifest: ReturnType<typeof parseManifest>) {
    const purpose = await firstForPurpose(ctx.effectivePurposeMask, async p =>
      (await revalidateManifest(tx, manifest, p)).kind === 'valid' ? p : undefined);
    if (!purpose) return 'purpose_denied';
    const inputs = await manifestFactInputs(tx, manifest.inputs);
    if (inputs.some(bi => ctx.heldFactIds.has(bi.id))) return 'held';
    const basis: ContextBasis[number][] = [];
    for (const { id, rev, accessEpoch, mode } of inputs) {
      const opened = await readAvailable(() => ctx.factReaders(purpose, () => true).reopen({ id, rev, accessEpoch, mode }));
      if (!opened || ctx.allowRecall?.(opened) === false || !await ctx.recipientCheck(opened)) return 'purpose_denied';
      basis.push(toWitness(opened, mode));
    }
    return basis;
  }
  let stopping: ReturnType<typeof stoppingSignal>;
  type Kc = { kcId: string; basis: ContextBasis };
  const cramming: Kc[] = [];
  const stages: (Kc & { stage: string })[] = [];
  const policies: (Kc & { action: string; text: string })[] = [];
  const seenKc = new Set<string>();
  const recordKc = (kcId: string, ctrlRaw: unknown, envRaw: unknown, basis: ContextBasis) => {
    if (!kcId || seenKc.has(kcId)) return;
    if (ctx.heldFactIds.has(kcId)) {
      omissions.push({ cause: 'held', blockId: 'B6', count: 1 });
      return;
    }
    seenKc.add(kcId);
    const ctrl = asRec(ctrlRaw);
    if (cramming.length < 3 && ctrl.cramming_risk === true) cramming.push({ kcId, basis });
    const stage = asStr(ctrl.dominant_error_stage, 24);
    if (stages.length < 3 && stage) stages.push({ kcId, stage, basis });
    const policy = interactionPolicy(envRaw);
    if (policy) policies.push({ kcId, ...policy, basis });
  };
  for (const row of merged) {
    if (row.value.kind !== 'value') continue;
    const val = asRec(row.value.value);
    const method = asRec(val.method);
    const isProjected = method.id === 'cognition' && (method.version === '6.1' || method.version === '6');
    const isRaw = val.method_version === 'cognition@6.1' || val.method_version === 'cognition@6';
    if (!isProjected && !isRaw) continue;
    const manifest = trySync(() => parseManifest(row.manifest));
    if (!manifest) continue;
    const basis = await openBasis(manifest);
    if (typeof basis === 'string') {
      omissions.push({ cause: basis, blockId: 'B6', count: 1 });
      continue;
    }
    if (isProjected) {
      const input = asRec(val.input);
      for (const raw of asList(input.observations)) {
        const obs = asRec(raw);
        if (asRec(obs.exposure).kind !== 'independent' || !['correct', 'incorrect'].includes(asStr(obs.result))) continue;
        const submission = asRec(obs.submission);
        const key = JSON.stringify([submission.id, submission.rev, asRec(input.target).itemId]);
        observations.set(key, { at: asStr(obs.submittedAt), failed: obs.result === 'incorrect', basis });
      }
      const est = asRec(val.estimate);
      stopping ??= stoppingSignal(est.stoppingSignal, basis);
      const dimKc = asStr(recordAt(val, 'input', 'target', 'dimensions')?.kcId);
      recordKc(dimKc || asStr(asRec(est.bucket).kcId), est.controlState, est.envPolicy, basis);
      continue;
    }
    stopping ??= stoppingSignal(val.stopping_signal, basis);
    for (const raw of asList(val.beliefs_v2)) {
      const b = asRec(raw);
      recordKc(asStr(b.kc_id, 64), b.control_state, b.env_policy, basis);
    }
  }
  const resolveLabel = memoAsync(async (kcId: string) => {
    const fallback = ctx.allowRecall ? '这个知识点' : kcId.slice(0, 12);
    if (!ulidExact.test(kcId) || ctx.heldFactIds.has(kcId)) return fallback;
    const snap = await firstForPurpose(ctx.effectivePurposeMask, async p => {
      const fact = await openFactWith(ctx.factReaders(p, () => true), kcId as FactId);
      return fact && await ctx.recipientCheck(fact) ? fact : undefined;
    });
    const data = asRec(snap?.value);
    return asStr(data.title, 20) || asStr(data.canonicalName, 20) || fallback;
  });
  const items: ContextCandidateItem[] = [];
  const pushB6 = (
    sourceLabel: string, priority: number, text: string, basis: ContextBasis, fatigueKind?: ContextCandidateItem['fatigue_kind'],
  ) => items.push({
    blockId: 'B6', provenance: 'system_inferred', sourceLabel, conclusionTier: 'deductive', priority, text, basis,
    ...(fatigueKind !== undefined ? { fatigue_kind: fatigueKind } : {}),
  });
  if (stopping?.text) pushB6('早停信号', 25, stopping.text, stopping.basis, stopping.fatigueKind);
  if (cramming[0]) {
    const names = await Promise.all(cramming.map(kc => resolveLabel(kc.kcId)));
    pushB6('防伪熟练', 26, `cramming_risk: ${names.join('、')} 伪熟练,换表征/复测`, cramming[0].basis);
  }
  if (stages[0]) {
    const pairs = await Promise.all(stages.map(async kc => `${await resolveLabel(kc.kcId)}=${kc.stage}`));
    pushB6('主错因', 27, `dominant_error_stage: ${pairs.join(';')}`, stages[0].basis);
  }
  const chosen = policies.sort((a, b) =>
    (Number(ctx.focusIds.has(b.kcId)) - Number(ctx.focusIds.has(a.kcId)))
    || ((ENV_ACTION_PRIORITY[b.action] ?? 0) - (ENV_ACTION_PRIORITY[a.action] ?? 0)) || compareAscii(a.kcId, b.kcId),
  )[0];
  if (chosen) pushB6('交互策略', 28, `env_policy(${await resolveLabel(chosen.kcId)}): ${chosen.text}`, chosen.basis);
  const recent = [...observations.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 2);
  return { items, omissions, failures: recent.filter(o => o.failed).map(o => o.basis) };
}

export type ContextRead = { tx: ReadTransaction; held: ReadonlySet<string>; readers: FactReaders };

async function recordedContext<T>(
  db: Db, request: Parameters<typeof recordLocalRead>[1] & { learner: ReadTransaction['learner'] },
  authorize: Access['authorize'],
  collect: (assembler: ReturnType<typeof createLearnerContextAssembler>) => Promise<T | undefined>,
  serialize: (result: T) => string,
) {
  let opened: T | undefined;
  const receipt = await recordLocalRead(db, request, async tx => {
    opened = await collect(createLearnerContextAssembler(tx));
    return opened === undefined ? '' : serialize(opened);
  }, authorize);
  if (!receipt) return;
  opened ??= await db.snapshot({ learner: request.learner }, async tx => {
    await authorize(tx);
    return collect(createLearnerContextAssembler(tx));
  });
  return opened !== undefined && serialize(opened) === receipt ? opened : undefined;
}

export type StudioJitCounter = FirstTurnJitRoute & {
  readonly id: string; readonly providerId: string; readonly tokenizer: FirstTurnJitTokenizer;
};
type RouteSettings = TeachingProvider & { activeProviderId: string; protocol: FirstTurnJitRoute['protocol']; model: string };
type Turn = ReturnType<typeof studyTurn>;
type Access = { maySend: WorkspaceSourceRecipient; authorize(tx: ReadTransaction): Promise<void> };
type FirstTurnRequest = {
  turn: string; submission: Turn; settings: RouteSettings; counter: StudioJitCounter; maySend: WorkspaceSourceRecipient;
};

const boundTokens = (t: string) => Math.max(1, Math.ceil([...t].reduce((n, c) => n + (c.charCodeAt(0) > 0x7f ? 1.5 : 0.35), 0)));
const defaultTokenizer: FirstTurnJitTokenizer = {
  countTextTokens: t => boundTokens(t) + 4,
  countInputTokens: f => f.reduce((s, m) => s + boundTokens(m.content) + 12, 8),
};
const jitCandidateTypes = ['learner.playbook', 'companion.claim', 'learner.preference'] as const;
export function studioJitCounter(counters: readonly StudioJitCounter[], settings: RouteSettings) {
  const endpoint = providerEndpoint(settings);
  return counters.length
    ? counters.find(c =>
        c.providerId === settings.activeProviderId && c.model === settings.model
        && c.protocol === settings.protocol && c.endpoint === endpoint)
    : {
        id: 'default-char-bound-v1', providerId: settings.activeProviderId, model: settings.model,
        protocol: settings.protocol, endpoint, tokenizer: defaultTokenizer,
      };
}

async function oldMistake(
  tx: ReadTransaction, turnTick: bigint, current: WorkspaceWitness, maySend: WorkspaceSourceRecipient,
  read: ReturnType<typeof purposeReader>, held: ReadonlySet<string>,
) {
  const open = (id: string, reader: ReturnType<typeof purposeReader>) => {
    const basis: WorkspaceWitness[] = [];
    return readAvailable(async () => {
      const fact = await reader.fact(factId(id), { mode: 'following' });
      if (fact.type !== workbookAttemptType) return;
      const source = await openWorkbookQuestionSources(tx, fact, { maySend, track: (ref, mode) => basis.push(toWitness(ref, mode)) });
      return source && { ...source, fact, basis: [toWitness(fact, 'following'), ...basis] };
    });
  };
  const attempt = await open(current.id, read);
  const question = attempt?.attempt.paper.questions[0];
  if (
    !attempt || attempt.fact.ref.rev !== current.rev || !question || attempt.attempt.paper.questions.length !== 1
    || attempt.attempt.paper.assessmentRelease || question.kind === 'rubric'
  ) return;
  const attemptTick = BigInt(attempt.birth.tick);
  const ids = (
    await listFactIds(tx, {
      types: [workbookAttemptType], purpose: teachingPurpose, jsonField: ['paperId', attempt.paper.id], order: 'created_desc',
    })
  ).filter(id => id !== current.id && !held.has(id));
  // A run of correct answers can span the whole history. Only cache the current attempt.
  const history = purposeReader(tx, maySend);
  let checked = 0;
  for (const id of ids) {
    const older = await open(id, history);
    if (!older || !permitsRecallFact(older.fact) || older.basis.some(ref => held.has(ref.id)) ||
        BigInt(older.birth.tick) >= attemptTick ||
        !older.attempt.feedback.some(i => i.questionId === question.id && i.result === 'incorrect')) continue;
    const revOrigin = await readFactOrigin(tx, older.fact.ref.id, older.fact.ref.rev);
    if (!revOrigin || BigInt(revOrigin.tick) >= turnTick) continue;
    const answer = older.birth.unchanged && older.paper.rev === attempt.paper.rev ? older.attempt.answers[question.id] : undefined;
    if (answer != null && String(answer).trim() !== '') {
      return {
        evidence: { ref: id, rev: older.fact.ref.rev, text: '同版题目旧答判错：' + textSlice(String(answer), 0, 36).content },
        basis: [...attempt.basis, ...older.basis],
      };
    }
    if (++checked >= 4) break;
  }
  return undefined;
}

const textLimits = { misconception: 36, refusal: 24, claimRule: 28, prefRule: 28 };

async function firstTurnSlots(
  { tx, readers, held }: ContextRead, { turn, submission, settings, counter, maySend }: FirstTurnRequest,
) {
  const selection = submission.currentObject;
  const current = selection && await readCurrentLearningObject(tx, selection, maySend);
  if (selection && (!current || current.basisDigest !== selection.basisDigest)) return;
  const origin = await readFactOrigin(tx, factId(turn));
  const turnTick = origin && BigInt(origin.tick);
  const read = readers(teachingPurpose, maySend);
  const extraBasis: WorkspaceWitness[] = [];
  const concepts = new Set(current?.basis.map(ref => ref.id) ?? []);
  async function collectAttempt(root: WorkspaceWitness) {
    const older = turnTick === undefined ? undefined : await oldMistake(tx, turnTick, root, maySend, read, held);
    const fact = await openFactWith(read, factId(root.id));
    if (fact?.type !== workbookAttemptType) return older;
    const attempt = workbookAttempt(fact.value);
    const evidence = studioWorkbookEvidence(teachingPurpose, maySend);
    const tracked = readers(teachingPurpose, maySend, { onRead: (item, mode) => extraBasis.push(toWitness(item, mode)) });
    const cutoff = await readLearnerClock(tx);
    for (const itemId of new Set(attempt.feedback.map(i => i.questionId))) {
      if (!itemId) continue;
      const ids = await readAvailable(async () => {
        const target = await evidence.openRetentionTarget(tx, tracked, factId(attempt.paperId), itemId);
        return evidence.readItemDimensions(tx, tracked, target.question.sourceQuestionRef, cutoff);
      });
      ids?.forEach(id => concepts.add(id));
    }
    return older;
  }
  const older = current && selection?.kind === 'attempt' ? await collectAttempt(current.root) : undefined;
  const rows = turnTick === undefined ? [] : (await contextRows(tx, [teachingPurpose], jitCandidateTypes, turnTick)).rows;
  const nowMs = Date.now();
  const input = {
    now: new Date(nowMs).toISOString(), recipientCheck: async (fact: FactSnapshot) => maySend(fact),
    ...(selection && { currentObject: { ...selection, kind: selection.kind ?? 'object' } }),
  };
  const captured: Partial<Record<keyof typeof textLimits, JitEvidence>> = {};
  const playbookCandidates = [];
  for (const row of rows) {
    const fact = toSnapshot(tx, row);
    const data = asRec(row.data);
    const block = activeBlock(row.type, data, nowMs, false);
    if (!block || (block !== 'B0' && held.has(row.id)) || !maySend(fact)) continue;
    // A source can be much larger than the slot. Keep only its witness between candidates.
    if (row.type === 'learner.playbook') {
      const recall = await contextPlaybook(tx, fact, nowMs, [teachingPurpose], held, maySend, snapshotFactReaders(tx), [...concepts]);
      if (recall) playbookCandidates.push({
        ...recall, root: toWitness(fact, 'following'), basis: recall.basis.map(s => toWitness(s, 'following')),
      });
      continue;
    }
    if (row.type === 'companion.claim' && (data.authority !== 'directive' || data.valid_until != null)) continue;
    const slot = block === 'B0' ? 'refusal' : row.type === 'learner.preference' ? 'prefRule' : 'claimRule';
    const raw = data.text;
    if (captured[slot] || typeof raw !== 'string' || !raw.trim()) continue;
    const support = MEMORY_TYPES.has(row.type) ? await memoryBasis(
      tx, fact, input, nowMs, [teachingPurpose], held, snapshotFactReaders(tx),
    ) : [];
    if (!support) continue;
    extraBasis.push(...support, toWitness(fact, 'following'));
    captured[slot] = { ref: row.id, rev: fact.ref.rev, text: textSlice(raw, 0, textLimits[slot]).content };
  }
  if (turnTick !== undefined) {
    const { items } = await readMisconceptions(tx, f => permitsRecallFact(f) && maySend(f), undefined, { before: turnTick });
    const hit = items.find(m => concepts.has(m.value.conceptId)) ?? items[0];
    const [root, ...sources] = hit ? misconceptionWitnesses(hit) : [];
    if (hit && root) {
      extraBasis.push(...sources.map(s => toWitness(s, 'pinned')), toWitness(root, 'following'));
      const text = textSlice(cleanRecallExcerpt(hit.value.rule), 0, textLimits.misconception).content;
      captured.misconception = { ref: root.ref.id, rev: root.ref.rev, text };
    }
  }
  const { misconception, refusal, prefRule, claimRule } = captured;
  const selected = pickPlaybookRecall(playbookCandidates);
  const exposedPlaybooks: JitEvidence[] = [];
  const playbooks = selected.map(({ root, pinned, trial, status, antiPattern, title, counters, steps, basis }) => {
    extraBasis.push(root, ...basis);
    const text = [
      pinned ? '你的偏好' : status === 'provisional_effective' ? '初步有效' : trial && '试用教法',
      antiPattern && '避免', title !== root.id && !ulidExact.test(title) && title,
      ...(antiPattern && counters.length ? counters : steps).slice(0, 2),
    ].filter(Boolean).join('：');
    const evidence = { ref: root.id, rev: root.rev, text: textSlice(text, 0, 28).content };
    if (!antiPattern) exposedPlaybooks.push(evidence);
    return evidence;
  });
  const rules = [prefRule, claimRule].filter(item => item !== undefined);
  const joined = textSlice(rules.map(item => item.text).join('；'), 0, 48);
  const rule = rules[0] && { ...rules[0], text: joined.content };
  const sentPreferences = (joined.nextOffset === null ? rules : rules.slice(0, 1)).flatMap(item => {
    const source = extraBasis.find(w => w.id === item.ref && w.rev === item.rev);
    return source ? [{ ...source, text: item.text }] : [];
  });
  const slots: FirstTurnJitSlots = {
    ...(current && { anchor: { version: {
      ref: current.root.id, rev: current.root.rev, text: current.view.alias + ' · ' + textSlice(current.view.title, 0, 40).content,
    } } }),
    ...(misconception && { misconception }),
    ...(older && { bridge: { oldMistake: older.evidence } }),
    ...((playbooks.length || refusal) && { pedagogy: { ...(playbooks.length && { playbooks }), ...(refusal && { refusal }) } }),
    ...(rule && { rules: { rule } }),
  };
  const witnesses = [...(current?.basis ?? []), ...(older?.basis ?? []), ...extraBasis];
  const basis = [...new Map(witnesses.map(item => [canonicalJsonString(workspaceInput(item)), item])).values()];
  const initial = { version: 1 as const, slots, tokenizer: counter.tokenizer };
  const context = current?.root.type === organizerNoteType ? fitSelectedNote(initial, settings, current.view) : initial;
  const messages = firstTurnJitMessages(context, settings);
  const digest = sha256(canonicalJsonString(messages));
  return {
    context, sentPreferences,
    receipt: JSON.stringify({ digest, basis }),
    basis,
    current,
    exposedPlaybooks,
  };
}

export async function prepareFirstTurnJit(
  db: Db, learner: ReadTransaction['learner'], turn: string, submission: Turn,
  settings: RouteSettings, counter: StudioJitCounter, access: Access,
) {
  return recordedContext(db, {
    learner,
    ownerKind: 'session',
    ownerId: turn,
    stepKey: 'jit-v1',
    label: 'local:first-turn-jit',
    input: {
      version: 1,
      purpose: teachingPurpose,
      providerId: settings.activeProviderId,
      endpoint: counter.endpoint,
      protocol: settings.protocol,
      model: settings.model,
      reasoningEffort: settings.reasoningEffort ?? 'high',
      workspaceRevision: submission.workspaceRevision!,
      accountRevision: submission.accountRevision!,
      counter: counter.id,
    },
  }, access.authorize, assembler =>
    assembler.firstTurn({ turn, submission, settings, counter, maySend: access.maySend }), jit => jit.receipt);
}

export const jitWitnessesCurrent = (tx: ReadTransaction, basis: readonly WorkspaceWitness[], maySend: WorkspaceSourceRecipient) =>
  readAvailable(async () => {
    const read = purposeReader(tx, maySend);
    for (const item of basis) await read.reopen({ ...workspaceInput(item), type: item.type });
    return true;
  }).then(Boolean);

export type { MemoryIntent, RegionPage };
export type MemoryPacket = NonNullable<Awaited<ReturnType<typeof recallLearnerMemory>>>;

export type MemoryRequest = {
  db: Db; owner: { kind: 'session' | 'derivation'; id: string; step: string }; scope: StudioMemoryScope; intent: MemoryIntent;
  maxBytes: number; expand?: RegionPage; maySend: WorkspaceSourceRecipient; authorize: (tx: ReadTransaction) => Promise<void>;
  trackGrade?: TrackGrade | undefined; sessionId?: string; ownTurn?: string; query?: string; beliefTools?: boolean;
  scene?: 'companion_turn' | 'classroom_prep';
  retrievalQuery?: string; retrievalAnchors?: readonly string[];
};

const memoryQuery = ({ beliefTools, ownTurn, query }: MemoryRequest) => ({
  ...(beliefTools && { beliefTools }), ...(ownTurn && { ownTurn }), ...(query && { query }),
});

export function recallLearnerMemory(options: MemoryRequest) {
  const { db, owner, scope, intent, maxBytes, expand, authorize } = options;
  return recordedContext(db, {
    learner: studioLearner, ownerKind: owner.kind, ownerId: owner.id, stepKey: owner.step, label: 'local:learning-memory',
    input: {
      purpose: teachingPurpose, intent, maxBytes, scope, ...memoryQuery(options),
      ...(options.scene ? { scene: options.scene, anchors: options.retrievalAnchors ?? [] } : {}),
      ...(expand ? { expand } : {}),
    },
  }, authorize, assembler => assembler.recall(options), result => JSON.stringify(result.audit));
}

async function assembleRecall(snapshot: ContextRead, options: MemoryRequest) {
  const { intent, maxBytes, expand } = options;
  const regions = recallRegions(intent, maxBytes, expand);
  const automatic = !expand && intent === 'tutoring';
  const collected = await collectRecallRegions(snapshot, options, regions, automatic);
  const assembled = recallPacket(
    intent, regions, collected.results, automatic ? Math.min(3200, maxBytes) : maxBytes,
    sha256, expand, collected.omissions, automatic, collected.inventoryNotice,
  );
  const packet = collected.packet;
  // Only the single keypoint group that survived packing will be visible in the automatic user message.
  const sentPreferences = automatic && assembled.bundle.data.keypoints?.length === 1
    ? (collected.keypoints ?? []).flatMap(point => {
        if (point.topic !== 'preference' || point.lane !== 'hard' || point.truncated || !point.factRef) return [];
        const ref = point.factRef;
        const source = assembled.receipt.sent.find(w => sameRevisionRef(w, ref));
        return source ? [{ ...source, text: point.text }] : [];
      })
    : [];
  if (!packet) return { ...assembled, sentPreferences };
  const recall = { receipt: packet.receipt, degraded: packet.degraded, omissions: packet.omissions };
  return { ...assembled, sentPreferences, receipt: { ...assembled.receipt, recall }, audit: { ...assembled.audit, recall } };
}
