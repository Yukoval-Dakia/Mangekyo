import { createHash } from 'node:crypto';
import { estimateTokenCount } from '@mangekyo/contracts';
import {
  factId, isFactUnavailable, listFactIds, readFactOrigin, readLearnerClock, recordLocalRead,
  listLiveFactRows, readAvailable, readObjectCatalog, readSupersedingFacts, snapshotFactReaders,
  SURFACE_BLOCK_MASKS, type AssembleLearnerContextInput, type AssembledLearnerContext, type ContextBlockId,
  type ContextSurface, type Db, type FactId, type FactSnapshot, type Json, type LearnerContextAssemblerPort,
  type LiveFactRow, type OmissionLedgerEntry, type PrivacyProfile, type ReadTransaction, type Revision,
  type StalenessWatermarkCheck, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  compareAscii, compareTicksDesc, sameRevisionRef, isNonEmptyString, memoAsync,
} from '@mangekyo/module-activity/views/validation';
import { workspaceInput } from '@mangekyo/module-activity/views/workspace-entry-values';
import { organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { planRuleActiveOn, planRuleRecallText } from '@mangekyo/module-plan/views/rules';
import {
  selectSurfaceContext, ASSEMBLY_TYPES, CONTEXT_FACT_TYPES, createOmissionLedger, MEMORY_TYPES,
  STATIC_BLOCKS, WATERMARK_CONSOLIDATED_TYPES, WATERMARK_RAW_TYPES, claimBlock, type ContextCandidateItem,
} from '@mangekyo/module-companion/views/learner-context-assembler';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import { retrieveStudioContext } from './studio-retrieval.ts';
import { firstForPurpose, playbookTriggers, recallCandidates, relevantPlaybook, teachingFocus, teachingRecipient } from './context-focus.ts';
import { collectCognitionB6Signals, conceptLookup, firstTurnConcepts, isTeachingConcept, verifiedAnchors } from './context-cognition.ts';
import { shouldActivateConceptualSurgery, type TeachingCraftSignals } from '@mangekyo/teaching/teaching-skills';
import { misconceptionWitnesses, readMisconceptions, type LearnerMisconceptions } from './misconceptions.ts';
import { matchingCompetition } from '@mangekyo/module-learner/views/misconception';
import { isOnboardingMemo } from '@mangekyo/module-learner/views/understanding';
import { resolveTurnPacing, type TurnPacingInput } from '../core/dialogue-pacing.ts';
import { formatPersonaPrompt, isTemporaryFullSupportActive, PERSONA_REDLINE_SUFFIX } from '@mangekyo/module-companion/views/persona';
import { inferConclusionTier } from '@mangekyo/module-companion/views/understanding';
import {
  pickPlaybookRecall,
} from '@mangekyo/module-learner/views/playbook';
import {
  buildAuthoringBasis, recentFlowFragments, textbookQuestionLimit, type AuthoringBasisInput, type AuthoringCandidateQuestion,
} from '@mangekyo/module-learner/views/authoring-basis';
import { readPlaybookRecall } from './context-playbooks.ts';
export { readPlaybookRecall, readPlaybookEvidence } from './context-playbooks.ts';
import { arr as asList, DAY_MS, rec as asRec, str } from '@mangekyo/module-learner/views/mastery';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { assertionSupport } from './assertion-evidence.ts';
import { isOwnWordsClaim } from '@mangekyo/module-activity/views/takeaway-values';
import { activeClaimSupport, claimDeadline, openClaimScope, openFactWith, parseStoredClaim } from './claim-evidence.ts';
import { purpose as teachingPurpose, studioLearner, toWitness, ulidExact, purposeReader } from '../core/identity.ts';
import { purposeAllows, trySync } from '../core/read-support.ts';
import { companionOriginalTypes, companionProfile, readCompanionInventory, type TrackGrade } from './companion-inventory.ts';
import { AssetBasisError, assetType, checkQuestionTeachingSources, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { inspectQuestion, questionBankSnapshot } from './iqdb-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { openWorkbookQuestionSources, type WorkspaceSourceRecipient } from './source-read.ts';
import {
  carePauseRowActive, cleanRecallExcerpt, collectCitedEvidenceIds, conversationOrigin, createRecallTimeHorizon,
  isRecallCarePaused, permitsCompanionRecall, permitsRecallFact, recallDate, studyRecollection,
  workbookRecallExcerpt, workbookRecallItemId,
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
import {
  recallPacket, recallRegions, recallSections, type MemoryIntent, type RecallSection, type RegionPage,
} from '@mangekyo/module-companion/views/recall-packet';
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
  const until = typeof data.valid_until === 'string'
    ? data.valid_until
    : typeof data.ttl === 'string'
      ? data.ttl
      : typeof data.expiresAt === 'string' ? data.expiresAt : undefined;
  if (until === undefined) return false;
  const parsed = Date.parse(until);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

const localDayAt = (nowMs: number, timeZone: string) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(nowMs);

function activeBlock(
  type: string, data: Record<string, unknown>, nowMs: number, checkPlanDates: boolean, timeZone = 'UTC',
): ContextBlockId | null {
  if (type === 'companion.carePause') return carePauseRowActive(data, nowMs) ? 'B0' : null;
  if (isExpired(data, nowMs)) return null;
  if (type === 'learner.preference' && isOnboardingMemo(data)) return null;
  if (type === 'companion.claim') return isOwnWordsClaim(data) ? null : claimBlock(data);
  if (type === 'companion.memoryAssertion' && data.kind === 'misconception') return null;
  if (type === 'companion.memoryAssertion')
    return asRec(data.belief).forgotten === true || data.cognitive_state === 'resolved' ? null : 'B7';
  if (checkPlanDates && type === 'plan.rule' && !planRuleActiveOn(data, localDayAt(nowMs, timeZone), nowMs)) return null;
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
      return mk('learner_declared', text && hint ? `[${hint}] ${text}` : text, '学习偏好', 12, {
        conclusionTier: 'explicit', isStyleOnly: true,
      });
    }
    case 'companion.claim': {
      const text = asStr(d.text) || (blockId === 'B0' ? '既有拒绝边界' : '');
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
      return mk('learner_declared', firstText(planRuleRecallText(d), d.text, d.rule, d.title, d.summary), '计划规则', 22);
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

async function contextRows(
  tx: ReadTransaction, purposes: readonly string[], types: readonly string[], before?: bigint, includeHeld = false,
) {
  const scopePurposes = purposes.length ? purposes : [teachingPurpose];
  const [authorized, allLive] = await Promise.all([
    readObjectCatalog(tx, {
      types, purposes: scopePurposes, order: 'changed_desc',
      ...(before !== undefined && { beforeChangedTick: String(before) as Tick }),
    }),
    before === undefined
      // Misconception pointers are not claims or display rows. Their authorized heads still
      // participate in the watermark above and the evidence reader checks the complete history.
      ? readObjectCatalog(tx, {
          types: [...CONTEXT_FACT_TYPES].filter(t => includeHeld || t !== 'learner.misconception'), order: 'changed_desc',
        })
      : Promise.resolve([] as readonly LiveFactRow[]),
  ]);
  // A private correction must still suppress its predecessor. Use the current revision's tick, not its birth.
  const superseding = before === undefined
    ? allLive
    : await (async () => {
      const claimIds = authorized.filter(row => row.type === 'companion.claim').map(row => row.id);
      return claimIds.length ? readSupersedingFacts(tx, { types: ['companion.claim'], targets: claimIds }) : [];
    })();
  const replaced = collectSupersededClaimIds(superseding);
  const rows = authorized.filter(row => (before === undefined || BigInt(row.changedTick) < before) &&
    CONTEXT_FACT_TYPES.has(row.type) && !replaced.get(row.type)?.has(row.id));
  // Keep the original recency ordering within each class. A backlog cannot evict an active refusal.
  const priority = (row: LiveFactRow) => {
    const block = row.type === 'companion.claim' ? claimBlock(asRec(row.data)) : STATIC_BLOCKS[row.type];
    return row.type === 'companion.carePause' || block === 'B0' ? 0 : block === 'B1' || block === 'B2' ? 1 : 2;
  };
  rows.sort((a, b) => priority(a) - priority(b));
  return { rows: before === undefined ? rows : rows.slice(0, 24), authorized, allLive };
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
  input: Pick<AssembleLearnerContextInput, 'currentObject' | 'now' | 'recipientCheck'> & {
    readonly surface?: ContextSurface;
  },
  nowMs: number,
  purposes: readonly string[], held: ReadonlySet<string>, readers: FactReaders,
  allowRecall?: (fact: FactSnapshot) => boolean,
) {
  const current = input.currentObject?.id;
  const accepted = async (facts: readonly (FactSnapshot | undefined)[]) =>
    (await Promise.all(facts.map(f => f && (!allowRecall || allowRecall(f)) && input.recipientCheck(f)))).every(Boolean);
  if (snapshot.type === 'companion.claim') {
    const todaySurface = input.surface === 'today';
    const support = await activeClaimSupport(tx, snapshot, nowMs, current, held, todaySurface);
    if (support) {
      if (!purposes.some(p => [snapshot, ...support].every(f => purposeAllows(f.purpose, p)))) return;
      return await accepted(support) ? support.map(f => toWitness(f, 'following')) : undefined;
    }
    const raw = asRec(snapshot.value);
    if (!todaySurface || raw.category !== 'refusal' || held.has(snapshot.ref.id) ||
        !purposes.some(p => purposeAllows(snapshot.purpose, p))) return;
    const parsed = parseStoredClaim(snapshot.value);
    if (!parsed) return isExpired(raw, nowMs) ? undefined : [];
    if (parsed.version === 1 && parsed.origin === 'learner' && parsed.supersedes === null &&
        parsed.category === 'refusal' && parsed.action !== 'forget') {
      const deadline = claimDeadline(parsed);
      if (deadline && Date.parse(deadline) <= nowMs) return;
      const scopeBasis = await openClaimScope(parsed, id => openFactWith(readers(teachingPurpose, () => true), id));
      if (!scopeBasis || scopeBasis.some(f => held.has(f.ref.id)) ||
          !purposes.some(p => [snapshot, ...scopeBasis].every(f => purposeAllows(f.purpose, p)))) return;
      return await accepted(scopeBasis) ? scopeBasis.map(f => toWitness(f, 'following')) : undefined;
    }
    return;
  }
  return firstForPurpose<ContextBasis>(purposes, async purpose => {
    if (!purposeAllows(snapshot.purpose, purpose)) return;
    const basis = await assertionSupport(tx, snapshot, purpose, current, input.now, held);
    if (!basis?.length || basis.some(ref => held.has(ref.id))) return;
    const reader = readers(purpose, () => true);
    const opened = await Promise.all(basis.map(ref => readAvailable(() => reader.reopen({ ...workspaceInput(ref), type: ref.type }))));
    return await accepted(opened) ? basis : undefined;
  });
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
        ...(held ? { held } : {}),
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

function liveAnchors(input: AssembleLearnerContextInput, verified: ReadonlyMap<string, FactSnapshot>) {
  const anchors: ContextCandidateItem[] = [];
  if (input.currentObject && verified.get(input.currentObject.id)?.ref.rev === input.currentObject.rev) {
    const { id, rev, kind } = input.currentObject;
    anchors.push({
      blockId: 'B4', provenance: 'learner_declared', factId: id, rev,
      text: `当前学习对象（${kind} · ${id}@v${rev}）`, sourceLabel: '当前对象', priority: 5,
    });
  }
  let matched = 0;
  for (const id of new Set(input.anchorIds)) {
    if (matched >= 8) break;
    const fact = verified.get(id);
    if (!fact) continue;
    matched += 1;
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
function playbookCandidate(row: LiveFactRow, recall: PlaybookRecall, support: ContextBasis, canOpen: boolean) {
  const { title, steps, counters, basis, antiPattern, pinned, legacy, verified } = recall;
  const catalog = canOpen && verified && !pinned && !antiPattern && !!title && !ulidExact.test(title);
  const caution = counters.length ? `反例注意：${counters.slice(0, 2).join('；')}` : '';
  return {
    blockId: 'B5', factId: row.id, rev: row.currentRev, epoch: String(row.accessEpoch), factType: row.type,
    provenance: 'system_inferred', conclusionTier: 'deductive', isAntiPattern: antiPattern, priority: antiPattern ? 23 : 28,
    basis: [...basis.map(f => toWitness(f, 'following')), ...support],
    text: catalog ? asStr(title, 64)
      : [asStr(title, 64), steps.slice(0, 3).join('；'), caution].filter(Boolean).join(' · '),
    sourceLabel: pinned ? '你的偏好' : antiPattern ? '避坑经验' : verified ? '已验证学法' : recall.trial ? '试用教法' : '历史学法',
    antiPattern, pinned, legacy, trial: recall.trial, catalog,
  } as const;
}

export function createLearnerContextAssembler(
  tx: ReadTransaction, options: {
    readonly causes?: LearnerMisconceptions;
    readonly preloadedHeld?: ReadonlySet<string>;
    readonly suppressedConceptIds?: ReadonlySet<string>;
    readonly candidates?: readonly ContextCandidateItem[];
    readonly companionRecall?: {
      readonly methodCatalog?: boolean;
      readonly carePaused: boolean; readonly maySend?: WorkspaceSourceRecipient;
      readonly sessionId?: string; readonly turnId?: string; readonly workspace?: boolean;
      readonly scene?: 'companion_turn' | 'classroom_prep';
      readonly concepts?: readonly string[];
      readonly trackGrade?: TrackGrade;
    };
    readonly pacing?: Pick<
      TurnPacingInput,
      'carePaused' | 'sameProblemStuckRounds' | 'explorationEntry' | 'questionType' | 'frustrationSignal'
    >;
    readonly alreadyInPrompt?: readonly (AssembledLearnerContext['witnesses'][number] & { readonly text: string })[];
  } = {},
) {
  const snapshot = async (): Promise<ContextRead> => ({
    tx, held: options.preloadedHeld ?? await listMemoryHolds(tx), readers: snapshotFactReaders(tx),
  });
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
      const carePausedStore = await isRecallCarePaused(tx, nowMs);
      const profile = companion?.workspace && !companion.carePaused && !carePausedStore &&
        input.surface === 'copilot' && input.privacyProfile === 'standard' &&
        effectivePurposeMask.includes('teaching') && !input.blindRehearsal;
      const types = profile ? [...ASSEMBLY_TYPES, ...companionOriginalTypes] : ASSEMBLY_TYPES;
      const { authorized, allLive, rows } = await contextRows(tx, effectivePurposeMask, types, undefined,
        Boolean(companion && heldFactIds.size));
      const hasActiveCarePause = carePausedStore || allLive.some(r =>
        r.type === 'companion.carePause' && activeBlock(r.type, asRec(r.data), nowMs, false) === 'B0');
      const recallPaused = Boolean(
        hasActiveCarePause || (companion && (companion.carePaused || input.privacyProfile === 'ephemeral_24h')),
      );
      const recallPurposes = effectivePurposeMask.filter(p => p === 'teaching' || p === 'background-research');
      const recallPolicy = companion ? undefined : { allowShortTermState: true, requiredPurposes: recallPurposes };
      const question = input.query?.replace(/^(?:\[[^\n]*\]\n)+/, '').trim() ?? '';
      const live = await verifiedAnchors(input, {
        effectivePurposeMask, heldFactIds, factReaders, recipientCheck: input.recipientCheck,
        ...(companion?.maySend && { allowRecall: companion.maySend }),
      });
      const anchors = [...new Set([...live.keys(), ...companion?.concepts ?? []])]
        .filter(id => !heldFactIds.has(id));
      const accepts = memoAsync(async (ref: ContextBasis[number]) => {
        if (heldFactIds.has(ref.id)) return false;
        const reader = factReaders(teachingPurpose, () => true);
        const snapshot = await readAvailable(() => reader.reopen({ ...workspaceInput(ref), type: ref.type }));
        if (!snapshot || !permitsRecallFact(snapshot) || (companion?.maySend && !companion.maySend(snapshot))) return false;
        return input.recipientCheck(snapshot);
      });
      const recall = companion?.scene && companion.workspace && !recallPaused && companion.maySend &&
        input.privacyProfile === 'standard' && effectivePurposeMask.includes('teaching') && !input.blindRehearsal
        ? await retrieveStudioContext(tx, {
            scene: companion.scene, query: question, anchors, maxBytes: 4096, requireRelevance: true,
            acceptsBasis: async refs => (await Promise.all(refs.map(accepts))).every(Boolean),
          }, teachingRecipient(companion.maySend), recallStudy, [], new Date(nowMs), heldFactIds, companion.turnId)
        : undefined;
      const focus = teachingFocus(question, anchors, recall?.packet);
      const concepts = new Set([...focus.direct, ...focus.related]);
      const signals = new Map<string, { concept?: string; craft: TeachingCraftSignals }>();
      const soften = companion ? createRecallTimeHorizon(nowMs, input.timeZone) : undefined;
      const occurredAt = new Map<string, string | number>();
      const { watermark, freshRaw, preOmissions } = contextWindow(authorized, allLive, nowMs, row => {
        if (recallPaused || heldFactIds.has(row.id) || (companion && row.id === companion.turnId)) return false;
        if (!permitsCompanionRecall(row.type, row.data, row.purpose, recallPolicy)) return false;
        if (!companion) {
          return row.type === 'activity.studyTurn' ? Boolean(studyRecollection(row.data)) : true;
        }
        if (row.type === 'activity.studyTurn') {
          if (!profile) return false;
          const quote = studyRecollection(row.data);
          // Cross-session discussion is only opened by an explicit history read.
          return !!quote && !quote.object && Boolean(question) && focus.relevance(row.id, quote.text) !== undefined;
        }
        return (!recall || focus.relevance(row.id, rawEvidenceText(row)) !== undefined) &&
          Boolean(workbookRecallExcerpt(row.data));
      }, companion ? heldFactIds : undefined);
      const candidates: ContextCandidateItem[] = [];
      const turns = new Map(authorized.filter(r => r.type === 'activity.studyTurn').map(r => [String(r.id), r]));
      if (profile) {
        const plans = authorized.filter(row => {
          const d = asRec(row.data);
          return !heldFactIds.has(row.id) && purposeAllows(row.purpose, 'teaching') && (
            (row.type === 'plan.rule' && d.kind === 'exam') ||
            (['plan.goal', 'activity.studyGoal'].includes(row.type) && (!d.status || d.status === 'active'))
          ) && activeBlock(row.type, d, nowMs, true, input.timeZone) && permitsCompanionRecall(row.type, d, row.purpose);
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
        if (isRecallBlock(blockId) && (recallPaused || !permitsRecallFact(snapshot, recallPolicy))) return;
        const directivePolicy = { allowShortTermState: true, requiredPurposes: recallPurposes };
        if ((blockId === 'B2' || blockId === 'B5') && !permitsRecallFact(snapshot, directivePolicy)) return;
        if ((history || blockId === 'B2' || blockId === 'B3') && heldFactIds.has(row.id)) return omit('held');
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
          if (heldFactIds.has(row.id) || playbookTriggers(row.data).some(id => heldFactIds.has(id))) return omit('held');
          if (recallPaused || !permitsRecallFact(snapshot, { requiredPurposes: recallPurposes })) return;
          if (companion && !relevantPlaybook(row.data, concepts)) return;
          const recall = await contextPlaybook(
            tx, snapshot, nowMs, effectivePurposeMask, heldFactIds,
            async f =>
              permitsRecallFact(f, { requiredPurposes: recallPurposes, allowCitedTurnSource: true }) &&
              await input.recipientCheck(f),
            factReaders, [...concepts],
          );
          if (!recall) return omit('purpose_denied');
          playbooks.push(playbookCandidate(row, recall, focus.supportFor(playbookTriggers(row.data)), !!companion?.methodCatalog));
          return;
        }
        let candidate = companion && row.type === 'companion.carePause'
          ? candidateFromFact({ ...row, data: {} }, blockId)
          : candidateFromFact(row, blockId);
        if (!candidate && row.type !== 'companion.claim') return;
        let support: ContextBasis = [];
        if (candidate && history && recall) {
          const concept = str(asRec(asRec(row.data).scope).object);
          const relevance = focus.relevance(row.id, candidate.text, concept);
          if (relevance === undefined) return;
          if (relevance === 4) support = focus.supportFor([concept, row.id]);
          candidate = { ...candidate, priority: 30 + relevance };
        }
        let date = history ? recallDate(row.data) : undefined;
        const recallSupport = isRecallBlock(blockId)
          ? (fact: FactSnapshot) => {
              if (history) date ??= recallDate(fact.value);
              return permitsRecallFact(fact, { ...recallPolicy, allowCitedTurnSource: true });
            }
          : blockId === 'B2'
            ? (fact: FactSnapshot) => permitsRecallFact(fact, { ...directivePolicy, allowCitedTurnSource: true })
            : undefined;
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
            if (heldFactIds.has(origin.id) || !permitsRecallFact(source, { allowCitedTurnSource: true }) ||
                !await input.recipientCheck(source) || (companion.maySend && !companion.maySend(source))) return;
            candidates.push({ ...candidate, basis: [...basis, ...support, toWitness(source, 'following')] });
            return;
          }
        }
        if (candidate) candidates.push({ ...candidate, basis: [...basis, ...support] });
      }
      const rankedRows = recall ? rows.toSorted((a, b) =>
        (focus.rank.get(a.id) ?? 10) - (focus.rank.get(b.id) ?? 10)) : rows;
      const guards = rankedRows.filter(r => ['companion.carePause', 'companion.persona'].includes(r.type) ||
        (r.type === 'companion.claim' && claimBlock(asRec(r.data)) === 'B0'));
      for (const row of new Set([...guards, ...rankedRows.slice(0, 160)])) {
        const blockId = activeBlock(row.type, asRec(row.data), nowMs, true, input.timeZone);
        if (blockId) await includeFact(row, blockId);
      }
      const selected = pickPlaybookRecall(playbooks);
      if (selected.length < playbooks.length)
        preOmissions.push({ cause: 'budget', blockId: 'B5', count: playbooks.length - selected.length });
      candidates.push(...selected, ...liveAnchors(input, live));
      for (const row of freshRaw) {
        const snapshot = toSnapshot(tx, row);
        if (heldFactIds.has(row.id) || !(await input.recipientCheck(snapshot))) continue;
        let text = rawEvidenceText(row);
        let basis: ContextBasis = [];
        if (companion?.maySend && !companion.maySend(snapshot)) continue;
        if (companion && row.type === 'activity.studyTurn' &&
            (await readFactOrigin(tx, snapshot.ref.id, snapshot.ref.rev))?.author !== 'learner') continue;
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
      const currentCauses = new Map<string, FactSnapshot>();
      if (input.privacyProfile !== 'turn_only' && !recallPaused) {
        const access = {
          effectivePurposeMask, heldFactIds, factReaders, recipientCheck: input.recipientCheck,
          ...(companion && { allowRecall: companion.maySend ? teachingRecipient(companion.maySend) : permitsRecallFact }),
          ...(recall && { openNode: recall.openNode }),
        };
        const lookup = conceptLookup(access);
        // Text, source matches and recall links can select other concepts. Narrow only a proven
        // concept-only request. An empty explicit scope is never a request for the global ledger.
        const explicit = input.anchorIds !== undefined || input.currentObject !== undefined;
        const onlyConcepts = live.size === anchors.length && [...live.values()].every(isTeachingConcept);
        const scope = explicit && (!anchors.length || (!question && !recall && onlyConcepts)) ? anchors : undefined;
        if (scope?.length !== 0 && effectivePurposeMask.includes('teaching') && authorized.some(r =>
            r.type === 'learner.misconception' ||
            (r.type === 'companion.mistakeCrystal' && asRec(r.data).conceptId) || asRec(r.data).kind === 'misconception')) {
          const causeReader = companion
            ? (f: FactSnapshot) => permitsRecallFact(f) && (!companion.maySend || companion.maySend(f))
            : options.causes ?? ((f: FactSnapshot) => permitsRecallFact(f, recallPolicy));
          const items = recall ? await recall.allCauses() : (await readMisconceptions(tx,
            causeReader, scope, { check: input.recipientCheck, held, scopeRootsToConcepts: true,
              onCurrent: fact => currentCauses.set(fact.ref.id, fact) })).items;
          const conceptIds = new Set(items.map(item => item.value.conceptId));
          const labels = [...conceptIds].flatMap(id => !heldFactIds.has(id) && ulidExact.test(id) ? [factId(id)] : []);
          for (const purpose of effectivePurposeMask) await factReaders(purpose, () => true).preloadFollowing(labels);
          for (const item of items) {
            const { value } = item;
            const [fact, ...sources] = misconceptionWitnesses(item);
            if (!fact || heldFactIds.has(value.conceptId) || sources.some(s => s.ref.id === companion?.turnId)) continue;
            if (recall && !(await Promise.all([fact, ...sources].map(f => input.recipientCheck(f)))).every(Boolean)) continue;
            const concept = await lookup(value.conceptId);
            const relevance = focus.relevance(fact.ref.id, value.rule, value.conceptId, sources.map(s => s.ref.id))
              ?? (concept && focus.matches(concept.label) ? 2 : undefined);
            if ((focus.scoped && relevance === undefined) || (recall && !concept && ulidExact.test(value.conceptId))) continue;
            const selectionKey = 'cause/' + value.id;
            const competition = matchingCompetition(value);
            const active = competition && shouldActivateConceptualSurgery(competition);
            signals.set(selectionKey, {
              concept: value.conceptId, craft: {
                ...(value.status !== 'suspected' && { hasMisconception: true, hasOldMistake: true }),
                ...(active && { hasCompetingModel: true, conceptualSurgery: {
                  conceptTitle: concept?.label ?? '当前概念', competition, anchor: value.inhibitionAnchor.check,
                } }),
              },
            });
            candidates.push({
              blockId: 'B6', provenance: 'system_inferred', conclusionTier: 'inductive', priority: 26 + (relevance ?? 5),
              factId: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, factType: fact.type, mode: 'following',
              text: companion && concept ? concept.label + ' · ' + value.rule : value.rule,
              sourceLabel: value.status === 'suspected' ? '待核对的错因' : '错因结晶', selectionKey,
              basis: [
                ...sources.map(s => toWitness(s, 'pinned')), ...concept?.basis ?? [],
                ...relevance === 4 ? focus.supportFor([value.conceptId]) : [],
              ],
            });
          }
        }
        const cog = await collectCognitionB6Signals(tx, access, focus, lookup, nowMs);
        for (const [key, cue] of cog.signals) signals.set(key, cue);
        preOmissions.push(...cog.omissions);
        candidates.push(...cog.items);
        if (cog.failureBasis) {
          consecutiveFailures = 2;
          pacingBasis.push(...cog.failureBasis);
        }
      }

      if (recall) candidates.push(...recallCandidates(focus, candidates));
      candidates.push(...(options.candidates ?? []));

      // Compare whole entries before budgeting. A shared phrase, stale revision, or supporting witness is insufficient.
      const unique = candidates.filter(item => {
        if (item.blockId !== 'B2' && !(item.blockId === 'B7' && item.factType === 'activity.studyTurn')) return true;
        return !options.alreadyInPrompt?.some(w =>
          w.id === item.factId && w.rev === item.rev && w.epoch === item.epoch &&
          w.type === item.factType && w.mode === 'following' && w.text === item.text,
        );
      });
      const pacing = options.pacing && !input.blindRehearsal && !SURFACE_BLOCK_MASKS[input.surface].stripPersona
        ? resolveTurnPacing({
            ...options.pacing, nowMs, timeZone: input.timeZone, hoursToExam, consecutiveFailures, overriddenByLearner,
          })
        : undefined;
      const authorizedById = new Map(authorized.map(row => [String(row.id), row]));
      // Only reuse a teaching read for an exact pin. Historical pins and storage indexes still go through reopen.
      const currentPin = (ref: ContextBasis[number]) => {
        const fact = ref.mode === 'pinned' ? currentCauses.get(ref.id) : undefined;
        return fact && fact.ref.rev === ref.rev && fact.accessEpoch === ref.epoch && fact.type === ref.type ? fact : undefined;
      };
      const recallBasis = unique.flatMap(item => !recallPaused && isRecallBlock(item.blockId) ? item.basis ?? [] : [])
        .filter(ref => !heldFactIds.has(ref.id) && !currentPin(ref)).map(workspaceInput);
      const recallReaders: ReadonlyMap<string, ReturnType<FactReaders>> =
        new Map(effectivePurposeMask.map(p => [p, factReaders(p, () => true)]));
      for (const read of recallReaders.values()) {
        await read.preloadFollowing(recallBasis.filter(ref => ref.mode !== 'pinned' && !authorizedById.has(ref.id))
          .map(ref => ref.id));
        await read.preloadPinned(recallBasis.filter(ref => ref.mode === 'pinned'));
      }
      const openRecallWitness = memoAsync(async (ref: ContextBasis[number]): Promise<FactSnapshot | undefined> => {
        if (heldFactIds.has(ref.id)) return;
        const cached = ref.mode !== 'pinned' ? authorizedById.get(ref.id) : undefined;
        const fact = cached && cached.currentRev === ref.rev &&
            String(cached.accessEpoch) === ref.epoch && cached.type === ref.type
          ? toSnapshot(tx, cached)
          : currentPin(ref) ?? await firstForPurpose(effectivePurposeMask, async p =>
              readAvailable(() => recallReaders.get(p)!.reopen({ ...workspaceInput(ref), type: ref.type })));
        if (!fact) return;
        if (companion?.maySend && !companion.maySend(fact)) return;
        return await input.recipientCheck(fact) ? fact : undefined;
      });
      const verifyRecallWitness = async (ref: ContextBasis[number], allowCitedTurnSource = false) => {
        const fact = await openRecallWitness(ref);
        if (!fact) return;
        const policy = allowCitedTurnSource ? { ...recallPolicy, allowCitedTurnSource: true } : recallPolicy;
        return permitsRecallFact(fact, policy) ? fact : undefined;
      };
      const visible: ContextCandidateItem[] = [];
      for (const item of unique) {
        if (!isRecallBlock(item.blockId)) {
          visible.push(item);
          continue;
        }
        if (recallPaused) continue;
        const selfRef = item.factId && item.rev !== undefined && item.epoch !== undefined && item.factType
          ? { id: item.factId, rev: item.rev, epoch: item.epoch, type: item.factType, mode: item.mode ?? 'following' }
          : undefined;
        const basisRefs = item.basis ?? [];
        if (!selfRef && !basisRefs.length) continue;
        const allowCited = Boolean(selfRef && selfRef.type !== 'activity.studyTurn');
        const checkedSelf = selfRef ? await verifyRecallWitness(selfRef, false) : undefined;
        if (selfRef && !checkedSelf) continue;
        const checkedBasis = await Promise.all(basisRefs.map(ref => verifyRecallWitness(ref, allowCited)));
        if (checkedBasis.some(fact => !fact)) continue;
        if (selfRef?.type === 'activity.studyTurn' && !studyRecollection(checkedSelf!.value)) continue;
        if (!soften) {
          visible.push(item);
          continue;
        }
        const refs = [item.factId, ...(item.basis ?? []).map(w => w.id)];
        const origin = conversationOrigin(companion, refs.flatMap(id => {
          const row = id && turns.get(id);
          return row ? [{ id: row.id, sessionId: asRec(row.data).sessionId }] : [];
        }));
        const date = !origin || origin === '历史会话' ? occurredAt.get(item.factId ?? '') : undefined;
        const recorded = date === undefined ? undefined : soften.occurred(date) + '记录';
        const sourceLabel = [origin, recorded, soften(item.sourceLabel)].filter(Boolean).join('·');
        visible.push({ ...item, text: soften(item.text), sourceLabel });
      }
      const { context: assembled, selected: kept, recalledIds } = selectSurfaceContext(input.surface, input.privacyProfile, visible, {
        ...(pacing && { pacing, pacingBasis }),
        heldFactIds, preOmissions, watermark: [watermark], staleFallbackUsed: watermark.stale, hashFn: sha256,
        ...(input.tokenBudgetOverride !== undefined ? { tokenBudgetOverride: input.tokenBudgetOverride } : {}),
        ...(input.blindRehearsal !== undefined ? { blindRehearsal: input.blindRehearsal } : {}),
      });
      const chosen = kept.flatMap(key => signals.get(key) ?? []);
      const first = chosen.find(cue => cue.concept)?.concept;
      const craft = chosen.filter(cue => !cue.concept || cue.concept === first)
        .reduce<TeachingCraftSignals>((acc, cue) => ({ ...cue.craft, ...acc }), {});
      const packet = recall?.packet;
      const listed = new Set<string>(playbooks.filter(p => p.catalog).map(p => p.factId));
      const methodRefs = assembled.blocks.filter(b => b.id === 'B5' && b.renderedText)
        .flatMap(b => b.items.flatMap(item => item.factId && listed.has(item.factId) ? [item.factId] : []));
      return {
        ...assembled,
        ...(methodRefs.length && { methodRefs }),
        ...(companion && { craft }),
        ...(packet && { recalledIds, recall: { receipt: packet.receipt, degraded: packet.degraded, omissions: packet.omissions } }),
        ...(pacing && pacing.mode !== 'leave_space' && assembled.blocks.some(block => block.id === 'B1') &&
          { dialoguePacing: pacing.mode, guard: pacing.guard }),
      };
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
  options: {
    readonly query?: string; readonly anchorIds?: readonly string[];
    readonly preloadedHeld?: ReadonlySet<string>;
  },
) => createLearnerContextAssembler(
  tx, options.preloadedHeld ? { preloadedHeld: options.preloadedHeld } : {},
).assemble({
  surface, privacyProfile: 'standard', purposeMask: ['teaching'],
  ...(options.query ? { query: options.query } : {}), ...(options.anchorIds && { anchorIds: options.anchorIds }),
  recipientCheck: async fact => maySend(fact), now: new Date().toISOString(),
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
});

export async function loadAuthoringBasis(
  tx: ReadTransaction, input: LoadAuthoringBasisInput, maySend: (fact: FactSnapshot) => boolean,
) {
  const anchorIds = [...new Set([...(input.conceptId ? [input.conceptId] : []), ...(input.conceptIds ?? [])])];
  const scoped = input.conceptIds !== undefined || anchorIds.length > 0;
  const heldFactIds = await listMemoryHolds(tx);
  const learningAsOfMs = Date.now();
  const [{ snap, snapshots, conceptsFor }, assembledContext, { items: crystals }, craft] = await Promise.all([
    questionBankSnapshot(tx, { purpose: 'teaching', maySend, learningAsOfMs }, heldFactIds),
    assembleTeachingContext(tx, input.surface ?? 'copilot', maySend, {
      ...(input.topic ? { query: input.topic } : {}), ...(scoped && { anchorIds }), preloadedHeld: heldFactIds,
    }),
    scoped && !anchorIds.length ? Promise.resolve({ items: [] })
      : readMisconceptions(tx, maySend, scoped ? anchorIds : undefined, { held: heldFactIds, scopeRootsToConcepts: true }),
    input.includeCraftPlaybooks
      ? collectCraftPlaybookSignals(tx, 'teaching', maySend, anchorIds, heldFactIds)
      : Promise.resolve({ playbooks: [], facts: [] }),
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

export async function collectCraftPlaybookSignals(
  tx: ReadTransaction, purpose: string, maySend: (fact: FactSnapshot) => boolean,
  trialConcepts: readonly string[] = [], preloadedHeld?: ReadonlySet<string>,
) {
  if (await isRecallCarePaused(tx)) return { playbooks: [], facts: [] };
  const held = preloadedHeld ?? await listMemoryHolds(tx);
  const readers = snapshotFactReaders(tx);
  const rows = await listLiveFactRows(tx, { types: ['learner.playbook'], purpose, order: 'changed_desc', limit: 32 });
  const items: (PlaybookRecall & { id: string })[] = [];
  const allow = (fact: FactSnapshot) => permitsRecallFact(fact, { requiredPurposes: [purpose] }) && maySend(fact);
  const allowSource = (fact: FactSnapshot) =>
    permitsRecallFact(fact, { requiredPurposes: [purpose], allowCitedTurnSource: true }) && maySend(fact);
  for (const row of rows) {
    if (held.has(row.id)) continue;
    const snap = toSnapshot(tx, row);
    if (!allow(snap)) continue;
    const recall = await contextPlaybook(tx, snap, Date.now(), [purpose], held, allowSource, readers, trialConcepts);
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

type ContextBasis = NonNullable<ContextCandidateItem['basis']>;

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
type Access = {
  maySend: WorkspaceSourceRecipient; authorize(tx: ReadTransaction): Promise<void>;
  assembled?: boolean; carePaused?: boolean;
};
type FirstTurnRequest = {
  turn: string; submission: Turn; settings: RouteSettings; counter: StudioJitCounter; maySend: WorkspaceSourceRecipient;
  assembled?: boolean; carePaused?: boolean;
};

const defaultTokenizer: FirstTurnJitTokenizer = {
  countTextTokens: t => estimateTokenCount(t) + 4,
  countInputTokens: f => f.reduce((s, m) => s + estimateTokenCount(m.content) + 12, 8),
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
      const source = await openWorkbookQuestionSources(tx, fact, {
        maySend, ...(held ? { held } : {}), track: (ref, mode) => basis.push(toWitness(ref, mode)),
      });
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
  const recallMaySend: WorkspaceSourceRecipient = Object.assign(
    (fact: FactSnapshot) => maySend(fact) && permitsRecallFact(fact),
    maySend.recipientId ? { recipientId: maySend.recipientId } : {},
  );
  const history = purposeReader(tx, recallMaySend);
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

function jitExcerpt(ref: string, rev: number, raw: string, limit: number): JitEvidence {
  const { content, nextOffset } = textSlice(raw, 0, limit);
  return { ref, rev, text: content, ...(nextOffset !== null && { truncated: true }) };
}

async function firstTurnSlots(
  { tx, readers, held }: ContextRead, { turn, submission, settings, counter, maySend, assembled, carePaused }: FirstTurnRequest,
) {
  const paused = Boolean(carePaused || await isRecallCarePaused(tx));
  const selection = submission.currentObject;
  const current = selection
    && await readCurrentLearningObject(tx, selection, maySend, undefined, undefined, undefined, held);
  if (selection && (!current || current.basisDigest !== selection.basisDigest)) return;
  const origin = await readFactOrigin(tx, factId(turn));
  const turnTick = origin && BigInt(origin.tick);
  const read = readers(teachingPurpose, maySend);
  const extraBasis: WorkspaceWitness[] = [];
  const candidates = new Set<string>(current?.conceptIds);
  for (const ref of current?.basis ?? []) candidates.add(ref.id);
  async function collectAttempt(root: WorkspaceWitness) {
    const older = turnTick === undefined ? undefined : await oldMistake(tx, turnTick, root, maySend, read, held);
    const fact = await openFactWith(read, factId(root.id));
    if (fact?.type !== workbookAttemptType) return older;
    const attempt = workbookAttempt(fact.value);
    const evidence = studioWorkbookEvidence(teachingPurpose, maySend, undefined, held);
    const tracked = readers(teachingPurpose, maySend, { onRead: (item, mode) => extraBasis.push(toWitness(item, mode)) });
    const cutoff = await readLearnerClock(tx);
    for (const itemId of new Set(attempt.feedback
      .filter(i => !attempt.focusIds || attempt.focusIds.includes(i.questionId)).map(i => i.questionId))) {
      if (!itemId) continue;
      const ids = await readAvailable(async () => {
        const target = await evidence.openRetentionTarget(tx, tracked, factId(attempt.paperId), itemId);
        return evidence.readItemDimensions(tx, tracked, target.question.sourceQuestionRef, cutoff);
      });
      ids?.forEach(id => candidates.add(id));
    }
    return older;
  }
  const older = current && !paused && selection?.kind === 'attempt' ? await collectAttempt(current.root) : undefined;
  const { concepts, basis: conceptBasis } = await firstTurnConcepts(candidates, read, held);
  extraBasis.push(...conceptBasis);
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
      if (assembled || paused || playbookTriggers(data).some(id => held.has(id)) || !permitsRecallFact(fact) ||
          !relevantPlaybook(data, concepts)) continue;
      const recall = await contextPlaybook(tx, fact, nowMs, [teachingPurpose], held,
        async f => permitsRecallFact(f, { allowCitedTurnSource: true }) && maySend(f),
        readers, [...concepts]);
      if (recall) playbookCandidates.push({
        ...recall, root: toWitness(fact, 'following'), basis: recall.basis.map(s => toWitness(s, 'following')),
      });
      continue;
    }
    if (row.type === 'companion.claim' && (data.authority !== 'directive' || data.valid_until != null)) continue;
    if (block !== 'B0' && !permitsRecallFact(fact, { allowShortTermState: true })) continue;
    const slot = block === 'B0' ? 'refusal' : row.type === 'learner.preference' ? 'prefRule' : 'claimRule';
    const raw = data.text;
    if (captured[slot] || typeof raw !== 'string' || !raw.trim()) continue;
    const support = MEMORY_TYPES.has(row.type) ? await memoryBasis(
      tx, fact, input, nowMs, [teachingPurpose], held, readers,
      block === 'B0' ? undefined : f => permitsRecallFact(f, { allowShortTermState: true, allowCitedTurnSource: true }),
    ) : [];
    if (!support) continue;
    extraBasis.push(...support, toWitness(fact, 'following'));
    captured[slot] = jitExcerpt(row.id, fact.ref.rev, raw, textLimits[slot]);
  }
  if (!assembled && !paused && current && turnTick !== undefined) {
    const causes = (ids?: readonly string[]) =>
      readMisconceptions(tx, f => permitsRecallFact(f) && maySend(f), ids, {
        before: turnTick, held, scopeRootsToConcepts: true,
      });
    const scoped = concepts.size ? (await causes([...concepts])).items : [];
    const hit = scoped.find(m => !held.has(m.value.conceptId) && concepts.has(m.value.conceptId))
      ?? (await causes()).items.find(m => !held.has(m.value.conceptId));
    const [root, ...sources] = hit ? misconceptionWitnesses(hit) : [];
    if (hit && root && ![root, ...sources].some(s => held.has(s.ref.id) || !permitsRecallFact(s))) {
      extraBasis.push(...sources.map(s => toWitness(s, 'pinned')), toWitness(root, 'following'));
      captured.misconception = jitExcerpt(
        root.ref.id, root.ref.rev, cleanRecallExcerpt(hit.value.rule), textLimits.misconception,
      );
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
    const evidence = jitExcerpt(root.id, root.rev, text, 28);
    if (!antiPattern && !evidence.truncated) exposedPlaybooks.push(evidence);
    return evidence;
  });
  const rules = [prefRule, claimRule].filter(item => item !== undefined);
  const joined = textSlice(rules.map(item => item.text).join('；'), 0, 48);
  const rule = rules[0] && { ref: rules[0].ref, rev: rules[0].rev, text: joined.content };
  const sentPreferences = (joined.nextOffset === null ? rules : rules.slice(0, 1)).flatMap(item => {
    if (item.truncated) return [];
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
    context, sentPreferences, concepts: [...concepts],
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
    assembler.firstTurn({ turn, submission, settings, counter, ...access }), jit => jit.receipt);
}

export const jitWitnessesCurrent = (
  tx: ReadTransaction,
  basis: readonly WorkspaceWitness[],
  maySend: WorkspaceSourceRecipient,
) =>
  readAvailable(async () => {
    const read = purposeReader(tx, maySend);
    const opened: FactSnapshot[] = [];
    for (const item of basis) opened.push(await read.reopen({ ...workspaceInput(item), type: item.type }));
    const citedIds = new Set<string>();
    const other: FactSnapshot[] = [];
    for (const fact of opened) {
      if (!MEMORY_TYPES.has(fact.type) && fact.type !== 'learner.playbook') {
        other.push(fact);
        continue;
      }
      const isRefusal = fact.type === 'companion.claim' && asRec(fact.value).category === 'refusal';
      if (!isRefusal && !permitsRecallFact(fact, { allowShortTermState: true })) return false;
      for (const refId of collectCitedEvidenceIds(fact.value)) citedIds.add(refId);
    }
    for (const fact of other) {
      const allowCitedTurnSource = fact.type === 'activity.studyTurn' && citedIds.has(fact.ref.id);
      if (!permitsRecallFact(fact, { allowShortTermState: true, allowCitedTurnSource })) return false;
    }
    return true;
  }).then(Boolean);

export type { MemoryIntent, RegionPage };
export type MemoryPacket = NonNullable<Awaited<ReturnType<typeof recallLearnerMemory>>>;

export type MemoryRequest = {
  db: Db; owner: { kind: 'session' | 'derivation'; id: string; step: string }; scope: StudioMemoryScope; intent: MemoryIntent;
  maxBytes: number; expand?: RegionPage; cursor?: string; maySend: WorkspaceSourceRecipient;
  authorize: (tx: ReadTransaction) => Promise<void>;
  trackGrade?: TrackGrade | undefined; sessionId?: string; ownTurn?: string; query?: string; beliefTools?: boolean;
  scene?: 'companion_turn' | 'classroom_prep';
  retrievalQuery?: string; retrievalAnchors?: readonly string[];
  method?: Pick<WorkspaceWitness, 'id' | 'rev' | 'epoch'>;
  methodCatalog?: boolean;
  toolRead?: boolean;
  section?: RecallSection;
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
      ...(options.toolRead && { toolRead: true, queryDigest: sha256(options.retrievalQuery ?? '') }),
      ...(options.section && { section: options.section }),
      ...(options.methodCatalog && { methodCatalog: true }), ...(options.method && { method: options.method }),
      ...(options.scene ? { scene: options.scene, anchors: options.retrievalAnchors ?? [] } : {}),
      ...(expand ? { expand } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {}),
    },
  }, authorize, assembler => assembler.recall(options), result => JSON.stringify(result.audit));
}

async function assembleRecall(snapshot: ContextRead, options: MemoryRequest) {
  const { intent, maxBytes, expand } = options;
  const target = options.section && recallSections[options.section];
  if (target && (!options.toolRead || options.method || intent !== target[0] || (expand && expand.region !== target[1])))
    throw new Error('所选区域与读取方式不匹配。');
  const regions = recallRegions(intent, maxBytes, expand)
    .filter(region => !target || region === target[1])
    .filter(region => options.method ? region === 'verified_playbooks'
      : intent !== 'history' || !options.query || region === 'chronicle');
  const automatic = !options.toolRead && !expand && intent === 'tutoring';
  const collected = await collectRecallRegions(snapshot, options, regions, automatic);
  if ('cursorError' in collected && collected.cursorError) {
    const empty = recallPacket(
      intent, [], collected.results, maxBytes, sha256, undefined, [], false, undefined, options.toolRead,
    );
    const omitted = [{ region: regions[0] ?? 'chronicle', reason: 'basis_stale' as const }];
    const bundle = { ...empty.bundle, omitted };
    return {
      ...empty,
      bundle,
      sentPreferences: [],
      cursorError: collected.cursorError,
      audit: { ...empty.audit, cursorError: collected.cursorError },
    };
  }
  const assembled = recallPacket(
    intent, regions, collected.results, automatic ? Math.min(3200, maxBytes) : maxBytes,
    options.toolRead ? text => sha256(JSON.stringify([
      intent, options.query, options.retrievalQuery, ...(options.section ? [options.section] : []), text,
    ])) : sha256,
    expand, collected.omissions, automatic,
    'inventoryNotice' in collected ? collected.inventoryNotice : undefined, options.toolRead,
  );
  if ('cursorMeta' in collected && collected.cursorMeta) {
    Object.assign(assembled.bundle, collected.cursorMeta);
  }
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
