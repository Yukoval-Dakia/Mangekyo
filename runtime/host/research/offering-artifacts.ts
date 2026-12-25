import {
  createCommandReadContext, factId, listLiveFactRows, readActiveMemoryHoldTargets, readAvailable, type Db,
  type ExternalSourceRecipient, type FactId, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  isVerifiedOffering, offeringSources, offeringType, prepareOffering, readOffering,
  type ActionRef, type Offering, type OfferingDraft, type OfferingSources, type VerifiedOffering,
} from '@mangekyo/module-companion/views/offering';
import { offeringHead, surfaceHistory } from '@mangekyo/module-companion/views/surface-activity';
import { computeDraftRevisionDiff } from '@mangekyo/module-content/views/critique-project';
import { classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { studioProjectType } from '@mangekyo/module-content/views/critique-project';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import {
  buildCommuteAudioBriefing, type CommuteAudioBriefing, type PocketCheatSheetData,
} from '@mangekyo/module-plan/views/offline-deliverables';
import type { PlanCandidate } from '@mangekyo/module-plan/views/today';
import { dayDistance, localDay } from '@mangekyo/module-plan/views/validation';
import { studioHost, toWitness } from '../core/identity.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import { backgroundBlock, examTaper } from './faculty-budget.ts';
import {
  checkOfferingAudioReady, computeAvailableOfferingModes, defaultAudioProbe, examPermitsOfferingArtifact,
  isPracticeEligibleEntry, isPreparedBeforeExamT2, isRestrictedOfferingFact, latestWitnessPreparedAt,
  projectVerifiedFact, validComparePair, type AudioReadinessProbe, type OfferingArtifactClass,
  type OfferingArtifactMode, type OfferingFactRole, type ProjectedOfferingFact, type VerifiedMkxBlock,
} from './offering-artifact-checks.ts';
import { openTrackedSource, recheckFactBasis } from './research-shared.ts';
import {
  isSurfaceAnchorLocked, observedSlot, permitsOffering, reviewObservation, surfaceBoundary, surfaceRhythm, type SurfaceRhythm,
} from './surface-policy.ts';

export type { AudioReadinessProbe, OfferingArtifactClass, OfferingArtifactMode, OfferingFactRole, VerifiedMkxBlock };

export type TemporaryViewEntry = {
  readonly ref: FactId;
  readonly rev: Revision;
  readonly factType: string;
  readonly role: OfferingFactRole;
  readonly artifactClass?: OfferingArtifactClass;
  readonly title: string;
  readonly attribution: string;
  readonly summary: string;
  readonly folded: boolean;
  readonly updatedAt?: string;
};

export type TemporaryCompareResult = {
  readonly leftRef: FactId;
  readonly rightRef: FactId;
  readonly addedLines: readonly string[];
  readonly removedLines: readonly string[];
  readonly unchangedCount: number;
  readonly summary: string;
};

export type TemporaryViewPayload =
  | { readonly kind: 'reminder'; readonly entries: readonly TemporaryViewEntry[] }
  | { readonly kind: 'evidence'; readonly entries: readonly TemporaryViewEntry[] }
  | {
      readonly kind: 'compare';
      readonly pairKind: 'attempt_pair' | 'draft_pair' | 'source_pair';
      readonly entries: readonly TemporaryViewEntry[];
      readonly comparison: TemporaryCompareResult;
    }
  | {
      readonly kind: 'mkx';
      readonly entries: readonly TemporaryViewEntry[];
      readonly blocks: readonly VerifiedMkxBlock[];
    }
  | {
      readonly kind: 'paper';
      readonly entries: readonly TemporaryViewEntry[];
      readonly sheet: PocketCheatSheetData;
    }
  | {
      readonly kind: 'audio';
      readonly entries: readonly TemporaryViewEntry[];
      readonly audioReady: true;
      readonly audioFormat: 'mp3' | 'opus' | 'wav';
      readonly audioBytes: number;
      readonly durationSec: null;
      readonly voiceConfigId: string;
      readonly briefing: CommuteAudioBriefing;
    }
  | {
      readonly kind: 'transcript';
      readonly entries: readonly TemporaryViewEntry[];
      readonly briefing: CommuteAudioBriefing;
    }
  | {
      readonly kind: 'practice';
      readonly entries: readonly TemporaryViewEntry[];
      readonly targetKind: 'question' | 'paper' | 'concept';
      readonly questionCount: number;
    };

export type TemporaryViewState = {
  readonly selectedMode?: OfferingArtifactMode;
  readonly order?: readonly FactId[];
  readonly folded?: readonly FactId[];
  readonly removed?: readonly FactId[];
  readonly compareRefs?: readonly [FactId, FactId];
};

export type TemporaryViewOperation =
  | { readonly op: 'select'; readonly mode: OfferingArtifactMode }
  | { readonly op: 'reorder'; readonly order: readonly FactId[] }
  | { readonly op: 'compare'; readonly refs: readonly [FactId, FactId] }
  | { readonly op: 'fold'; readonly ref: FactId; readonly folded?: boolean }
  | { readonly op: 'remove'; readonly ref: FactId }
  | { readonly op: 'restore' };

export type ComposedOfferingArtifact = {
  readonly id: FactId;
  readonly revision: number;
  readonly intentKey: string;
  readonly goal: FactId;
  readonly target: FactId;
  readonly intent: Offering['intent'];
  readonly preparedAt: number | null;
  readonly rendition: Offering['artifact']['primary'];
  readonly availableModes: readonly OfferingArtifactMode[];
  readonly fallbackUsed: boolean;
  readonly actions: readonly ActionRef[];
  readonly view: TemporaryViewPayload;
  readonly state: {
    readonly selectedMode: OfferingArtifactMode;
    readonly order: readonly FactId[];
    readonly folded: readonly FactId[];
    readonly removed: readonly FactId[];
    readonly recoverable: true;
  };
};

export type ComposeOfferingRequest = {
  readonly target: FactId;
  readonly compareWith?: readonly FactId[];
  readonly intent?: Offering['intent'];
  readonly preferredMode?: OfferingArtifactMode;
  readonly anchor: Offering['placement']['anchor'];
  readonly hours?: number;
  readonly group?: number;
  readonly order?: number;
  readonly prominence?: Offering['placement']['prominence'];
  readonly density?: Offering['placement']['density'];
  readonly now?: number;
  readonly timeZone?: string;
  readonly background?: boolean;
  readonly maySend?: ExternalSourceRecipient;
  readonly reviewCandidate?: PlanCandidate;
  readonly probeAudio?: AudioReadinessProbe;
  readonly held?: ReadonlySet<string>;
  readonly track?: (fact: FactSnapshot) => void;
};

export type ComposedOfferingDraft = {
  readonly id: FactId;
  readonly intentKey: string;
  readonly goal: FactId;
  readonly goalTick: string;
  readonly target: FactId;
  readonly targetRev: Revision;
  readonly intent: Offering['intent'];
  readonly expectedRev: number;
  readonly canWithdraw: boolean;
  readonly watermark: string;
  readonly now: number;
  readonly sources: OfferingSources;
  readonly draft: OfferingDraft;
  readonly availableModes: readonly OfferingArtifactMode[];
  readonly preparedInput: Awaited<ReturnType<typeof prepareOffering>>;
};

export type ResolveOfferingOptions = {
  readonly now?: number;
  readonly timeZone?: string;
  readonly device: {
    readonly online: boolean;
    readonly supports: readonly OfferingArtifactMode[];
  };
  readonly manual?: boolean;
  readonly expectedRevision?: number;
  readonly expectedWatermark?: string;
  readonly rhythm?: SurfaceRhythm;
  readonly reviewCandidate?: PlanCandidate;
  readonly maySend?: ExternalSourceRecipient;
  readonly probeAudio?: AudioReadinessProbe;
  readonly held?: ReadonlySet<string>;
  readonly state?: TemporaryViewState;
  readonly operation?: TemporaryViewOperation;
};

const ALL_MODES: readonly OfferingArtifactMode[] = [
  'reminder', 'evidence', 'compare', 'mkx', 'audio', 'transcript', 'paper', 'practice',
];
const READ_ONLY_MODES: readonly OfferingArtifactMode[] = ['paper', 'audio', 'transcript'];
const HOST_ZONE = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function buildActions(mode: OfferingArtifactMode, entries: readonly ProjectedOfferingFact[]): ActionRef[] {
  const actions: ActionRef[] = [];
  const push = (kind: ActionRef['kind'], ref: FactId) => {
    if (actions.length >= 8) return;
    if (actions.some(a => a.kind === kind && a.ref === ref)) return;
    actions.push({ kind, ref });
  };
  const first = entries[0];
  if (!first) return actions;
  if (mode === 'audio') push('play', first.ref);
  else if (mode === 'paper') push('print', first.ref);
  else if (mode === 'practice') {
    const practiceTarget = entries.find(isPracticeEligibleEntry);
    if (practiceTarget) push('practice', practiceTarget.ref);
  }
  for (const entry of entries) {
    if (entry.role === 'classroom') push('classroom', entry.ref);
    push('source', entry.ref);
  }
  return actions;
}

function buildRendition(mode: OfferingArtifactMode, entries: readonly ProjectedOfferingFact[]) {
  const refs = entries.map(e => e.ref);
  return { kind: mode, refs, actions: buildActions(mode, entries) } satisfies Offering['artifact']['primary'];
}

function defaultIntentFor(
  primary: ProjectedOfferingFact,
  extras: readonly ProjectedOfferingFact[],
  preferredMode?: OfferingArtifactMode,
): Offering['intent'] | undefined {
  if (preferredMode === 'practice') return 'practice';
  if (preferredMode === 'compare' || extras.length > 0) return 'compare';
  if (primary.role === 'textbook' || primary.role === 'classroom') return 'resume';
  if (
    primary.role === 'emergency_card' || primary.role === 'surgery_plan' ||
    primary.role === 'concept' || primary.role === 'attempt' || primary.role === 'draft' ||
    primary.role === 'note' || primary.role === 'material' || primary.role === 'paper' ||
    primary.role === 'question'
  ) return 'review';
  return undefined;
}

function selectFallbackMode(
  primary: OfferingArtifactMode,
  available: readonly OfferingArtifactMode[],
): OfferingArtifactMode | undefined {
  const preference: Readonly<Record<OfferingArtifactMode, readonly OfferingArtifactMode[]>> = {
    audio: ['transcript', 'evidence', 'reminder'],
    mkx: ['evidence', 'reminder'],
    paper: ['transcript', 'evidence', 'reminder'],
    compare: ['evidence', 'reminder'],
    practice: ['evidence', 'reminder'],
    transcript: ['evidence', 'reminder'],
    evidence: ['reminder'],
    reminder: [],
  };
  return preference[primary].find(kind => kind !== primary && available.includes(kind));
}

function diffEntries(left: ProjectedOfferingFact, right: ProjectedOfferingFact): TemporaryCompareResult {
  const diff = computeDraftRevisionDiff(
    { version: 1, body: left.compareBody || left.summary, createdAt: left.updatedAt ?? '', annotations: [] },
    { version: 2, body: right.compareBody || right.summary, createdAt: right.updatedAt ?? '', annotations: [] },
  );
  return {
    leftRef: left.ref,
    rightRef: right.ref,
    addedLines: diff.added,
    removedLines: diff.removed,
    unchangedCount: diff.unchangedCount,
    summary: diff.summary,
  };
}

export function applyTemporaryViewOperation(
  current: TemporaryViewState | undefined,
  operation: TemporaryViewOperation | undefined,
  verifiedRefs: readonly FactId[],
): TemporaryViewState {
  const base: TemporaryViewState = current ?? {};
  if (!operation) return base;
  if (operation.op === 'restore') return {};
  const allowed = new Set(verifiedRefs);
  const folded = new Set((base.folded ?? []).filter(id => allowed.has(id)));
  const removed = new Set((base.removed ?? []).filter(id => allowed.has(id)));
  if (operation.op === 'select') {
    return { ...base, selectedMode: operation.mode };
  }
  if (operation.op === 'reorder') {
    const clean = [...new Set(operation.order.filter(id => allowed.has(id)))];
    const rest = verifiedRefs.filter(id => !clean.includes(id));
    return { ...base, order: [...clean, ...rest] };
  }
  if (operation.op === 'compare') {
    const [a, b] = operation.refs;
    if (!allowed.has(a) || !allowed.has(b) || a === b || removed.has(a) || removed.has(b)) return base;
    return { ...base, selectedMode: 'compare', compareRefs: [a, b] };
  }
  if (operation.op === 'fold') {
    if (!allowed.has(operation.ref)) return base;
    const nextFold = operation.folded ?? !folded.has(operation.ref);
    if (nextFold) folded.add(operation.ref);
    else folded.delete(operation.ref);
    return { ...base, folded: [...folded] };
  }
  if (operation.op === 'remove') {
    if (!allowed.has(operation.ref)) return base;
    removed.add(operation.ref);
    folded.delete(operation.ref);
    const { compareRefs: prevCompare, ...rest } = base;
    const keepCompare = prevCompare && !prevCompare.includes(operation.ref) ? { compareRefs: prevCompare } : {};
    return { ...rest, removed: [...removed], folded: [...folded], ...keepCompare };
  }
  return base;
}

const DIRECT_DOMAIN_TYPES: readonly string[] = [
  studioProjectType, classroomType, workbookCorrectionType, blackboardEntryType,
];

async function openOfferingFacts(
  tx: ReadTransaction,
  ids: readonly FactId[],
  purpose: string,
  maySend: ExternalSourceRecipient,
  excluded: (id: string, value: unknown) => boolean,
  nowMs: number,
  held?: ReadonlySet<string>,
): Promise<{
  readonly witnesses: Map<FactId, FactSnapshot>;
  readonly projected: ProjectedOfferingFact[];
} | undefined> {
  const witnesses = new Map<FactId, FactSnapshot>();
  const projected: ProjectedOfferingFact[] = [];
  const reader = createCommandReadContext(tx, purpose);
  const permitted = (fact: FactSnapshot) => {
    if (!maySend(fact) || isRestrictedOfferingFact(fact, nowMs) || excluded(fact.ref.id, fact.value)) return false;
    witnesses.set(fact.ref.id, fact);
    return true;
  };
  for (const id of ids) {
    const direct = await readAvailable(() => reader.fact(id, { mode: 'following' }));
    if (!direct || !permitted(direct)) return undefined;
    if (!DIRECT_DOMAIN_TYPES.includes(direct.type)) {
      const opened = await openTrackedSource(
        tx, id, purpose, permitted, fact => witnesses.set(fact.ref.id, fact), held,
      );
      if (!opened || opened.rev !== direct.ref.rev) return undefined;
    }
    const item = await readAvailable(() => projectVerifiedFact(
      tx, direct, purpose, permitted, witness => { witnesses.set(witness.ref.id, witness); }, nowMs, held,
    ));
    if (!item) return undefined;
    projected.push(item);
  }
  if (!witnesses.size || witnesses.size > 31) return undefined;
  for (const fact of witnesses.values()) {
    if (isRestrictedOfferingFact(fact, nowMs) || excluded(fact.ref.id, fact.value)) return undefined;
  }
  const basisOpts = held ? { held } : undefined;
  await recheckFactBasis(tx, 'teaching', witnesses.values(), maySend, basisOpts);
  if (purpose === researchPurpose) {
    await recheckFactBasis(tx, researchPurpose, witnesses.values(), maySend, basisOpts);
  }
  return { witnesses, projected };
}

function buildViewPayload(
  mode: OfferingArtifactMode,
  visible: readonly ProjectedOfferingFact[],
  folded: ReadonlySet<FactId>,
  artifacts: {
    readonly mkxBlocks: readonly VerifiedMkxBlock[];
    readonly sheet?: PocketCheatSheetData;
    readonly briefing?: CommuteAudioBriefing;
    readonly audio?: Extract<Awaited<ReturnType<typeof checkOfferingAudioReady>>, { ready: true }>;
    readonly pairKind?: 'attempt_pair' | 'draft_pair' | 'source_pair';
    readonly compareRefs?: readonly [FactId, FactId];
  },
): TemporaryViewPayload | undefined {
  const entries: TemporaryViewEntry[] = visible.map(e => ({
    ref: e.ref, rev: e.rev, factType: e.factType, role: e.role,
    ...(e.artifactClass ? { artifactClass: e.artifactClass } : {}),
    title: e.title, attribution: e.attribution, summary: e.summary, folded: folded.has(e.ref),
    ...(e.updatedAt ? { updatedAt: e.updatedAt } : {}),
  }));
  if (mode === 'reminder') return { kind: 'reminder', entries };
  if (mode === 'evidence') return { kind: 'evidence', entries };
  if (mode === 'compare') {
    const byId = new Map(visible.map(e => [e.ref, e]));
    const left = artifacts.compareRefs ? byId.get(artifacts.compareRefs[0]) : visible[0];
    const right = artifacts.compareRefs ? byId.get(artifacts.compareRefs[1]) : visible[1];
    if (!left || !right) return undefined;
    const pairKind = validComparePair(left, right);
    if (!pairKind) return undefined;
    return { kind: 'compare', pairKind, entries, comparison: diffEntries(left, right) };
  }
  if (mode === 'mkx') {
    return artifacts.mkxBlocks.length ? { kind: 'mkx', entries, blocks: artifacts.mkxBlocks } : undefined;
  }
  if (mode === 'paper') {
    return artifacts.sheet ? { kind: 'paper', entries, sheet: artifacts.sheet } : undefined;
  }
  if (mode === 'audio') {
    return artifacts.audio && artifacts.briefing ? {
      kind: 'audio', entries, audioReady: true, audioFormat: artifacts.audio.format,
      audioBytes: artifacts.audio.bytes, durationSec: null, voiceConfigId: artifacts.audio.voiceConfigId,
      briefing: artifacts.briefing,
    } : undefined;
  }
  if (mode === 'transcript') {
    return artifacts.briefing ? { kind: 'transcript', entries, briefing: artifacts.briefing } : undefined;
  }
  if (mode === 'practice') {
    const first = visible.find(isPracticeEligibleEntry);
    if (!first) return undefined;
    return {
      kind: 'practice', entries, targetKind: first.role as 'question' | 'paper' | 'concept',
      questionCount: first.questionCount ?? 1,
    };
  }
  return undefined;
}

/** Compose a single-identity Offering draft from already-prepared cross-domain objects (zero copies/mutations). */
export async function composeOfferingDraft(
  tx: ReadTransaction,
  request: ComposeOfferingRequest,
): Promise<ComposedOfferingDraft | undefined> {
  const now = request.now ?? Date.now();
  const timeZone = request.timeZone ?? HOST_ZONE();
  const maySend = request.maySend ?? (() => true);
  const purpose = request.background ? researchPurpose : 'teaching';
  const probeAudio = request.probeAudio ?? defaultAudioProbe;

  if (request.background) {
    const hostBlocked = await backgroundBlock(tx, now);
    const learnerTaper = timeZone === HOST_ZONE() ? null : await examTaper(tx, now, timeZone);
    if (hostBlocked || learnerTaper || !(await currentResearchSettings(tx))?.enabled) return undefined;
  }

  const rhythm = await surfaceRhythm(tx, now);
  if (rhythm.carePaused) return undefined;
  const taper = timeZone === rhythm.timeZone ? rhythm.taper : await examTaper(tx, now, timeZone);
  const day = localDay(new Date(now).toISOString(), timeZone);
  if (!day) return undefined;
  const daysToExam = taper ? dayDistance(day, taper.date) : null;
  if (taper && (taper.stage === 'exam_day' || taper.stage === 'quiet')) return undefined;
  const t2ReadOnly = Boolean(taper && daysToExam === 2 && taper.stage === 'steady');

  const boundary = await surfaceBoundary(tx, now, timeZone, request.held);
  if (!boundary) return undefined;
  if (rhythm.base.some(b => b.anchor === request.anchor && b.locked)) return undefined;

  const uniqueIds = [...new Set([request.target, ...(request.compareWith ?? [])])];
  if (!uniqueIds.length || uniqueIds.length > 8) return undefined;
  const opened = await openOfferingFacts(tx, uniqueIds, purpose, maySend, boundary.excluded, now, boundary.held);
  if (!opened) return undefined;

  const primaryFact = opened.projected[0]!;
  const extraFacts = opened.projected.slice(1);
  const intent = request.intent ?? defaultIntentFor(primaryFact, extraFacts, request.preferredMode);
  if (!intent) return undefined;
  if (intent === 'practice' && t2ReadOnly) return undefined;
  if (intent === 'compare' && opened.projected.length < 2) return undefined;

  const slot = primaryFact.role === 'concept' && (intent === 'review' || intent === 'practice')
    ? await observedSlot(tx, request.target, purpose, maySend) : undefined;
  const observation = primaryFact.role === 'concept' && intent === 'review' && !slot
    ? await reviewObservation(tx, request.target, purpose, maySend, boundary, now) : undefined;
  if (primaryFact.role === 'concept' && (intent === 'review' || intent === 'practice') && !slot && !observation)
    return undefined;
  if (observation) {
    const { held } = boundary;
    await recheckFactBasis(tx, 'teaching', observation.facts.values(), maySend, { held });
    if (request.background) await recheckFactBasis(tx, researchPurpose, observation.facts.values(), maySend, { held });
    observation.facts.forEach(f => opened.witnesses.set(f.ref.id, f));
  }

  const head = await offeringHead(tx, boundary.goal, request.target, intent);
  if (boundary.refused(head.intentKey)) return undefined;

  const t3AllowsPractice = !taper || daysToExam !== 3 || (
    request.reviewCandidate?.open?.id === request.target &&
    examPermitsOfferingArtifact({
      taper, now, timeZone, intent: 'practice', target: request.target, manual: false,
      reviewCandidate: request.reviewCandidate,
      artifact: {
        primary: { kind: 'practice', refs: [request.target], actions: [{ kind: 'practice', ref: request.target }] },
        fallback: null, preparedAt: now,
      },
    })
  );

  const computed = await computeAvailableOfferingModes(opened.projected, {
    learnerId: tx.learner, day, now, timeZone, intent, readOnlyOnly: t2ReadOnly,
    allowPractice: !t2ReadOnly && t3AllowsPractice,
    taper: t2ReadOnly ? taper : null,
    witnesses: opened.witnesses.values(),
    probeAudio,
  });
  if (!computed.modes.length) return undefined;

  let chosen: OfferingArtifactMode | undefined;
  if (request.preferredMode) {
    if (computed.modes.includes(request.preferredMode)) chosen = request.preferredMode;
    else if (request.preferredMode === 'audio' && computed.modes.includes('transcript')) chosen = 'transcript';
    else return undefined;
  } else if (intent === 'compare') {
    chosen = computed.modes.includes('compare') ? 'compare' : undefined;
  } else if (intent === 'practice') {
    chosen = computed.modes.includes('practice') ? 'practice' : undefined;
  } else if (t2ReadOnly) {
    chosen = computed.modes.find(m => READ_ONLY_MODES.includes(m));
  } else {
    chosen = computed.modes.includes('mkx') ? 'mkx'
      : computed.modes.includes('reminder') ? 'reminder' : computed.modes[0];
  }
  if (!chosen) return undefined;

  const fallbackKind = selectFallbackMode(chosen, computed.modes);
  let preparedAt: number | null;
  if (t2ReadOnly && taper) {
    const latestFactTs = latestWitnessPreparedAt(opened.witnesses.values());
    if (!isPreparedBeforeExamT2(latestFactTs, taper, now, timeZone)) return undefined;
    if (chosen === 'audio') {
      const audioTs = computed.audio?.mtimeMs;
      if (!isPreparedBeforeExamT2(audioTs, taper, now, timeZone)) return undefined;
      preparedAt = Math.max(latestFactTs, audioTs);
    } else {
      preparedAt = latestFactTs;
    }
    if (!isPreparedBeforeExamT2(preparedAt, taper, now, timeZone)) return undefined;
  } else {
    preparedAt = now;
  }

  const hours = request.hours ?? 24;
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) return undefined;
  const primaryRendition = buildRendition(chosen, opened.projected);
  const fallbackRendition = fallbackKind ? buildRendition(fallbackKind, opened.projected) : null;
  const artifact: Offering['artifact'] = { primary: primaryRendition, fallback: fallbackRendition, preparedAt };

  if (!examPermitsOfferingArtifact({
    taper, now, timeZone, intent, target: request.target, artifact, manual: false,
    ...(request.reviewCandidate ? { reviewCandidate: request.reviewCandidate } : {}),
  })) return undefined;

  const sources: OfferingSources = {
    facts: [...opened.witnesses.values()].map(f => toWitness(f)),
    slots: slot ? [slot] : observation?.slots ?? [],
  };
  const draft: OfferingDraft = {
    goal: boundary.goal,
    target: request.target,
    intent,
    validFrom: now,
    expiresAt: now + hours * 3600_000,
    artifact,
    placement: {
      anchor: request.anchor,
      group: request.group ?? 0,
      order: request.order ?? 0,
      prominence: request.prominence ?? 'normal',
      density: request.density ?? 'compact',
    },
  };
  const preparedInput = await readAvailable(() => prepareOffering(tx, draft, sources, head.expectedRev));
  if (!preparedInput) return undefined;
  if (request.track) opened.witnesses.forEach(request.track);

  return {
    id: head.id,
    intentKey: head.intentKey,
    goal: boundary.goal,
    goalTick: boundary.tick,
    target: request.target,
    targetRev: primaryFact.rev,
    intent,
    expectedRev: head.expectedRev,
    canWithdraw: head.canWithdraw,
    watermark: rhythm.watermark,
    now,
    sources,
    draft,
    availableModes: computed.modes,
    preparedInput,
  };
}

/** Re-verify an existing Offering on a live snapshot and project its recoverable temporary view. */
export async function resolveOfferingArtifact(
  tx: ReadTransaction,
  offeringOrId: VerifiedOffering | FactId,
  options: ResolveOfferingOptions,
): Promise<ComposedOfferingArtifact | undefined> {
  const now = options.now ?? Date.now();
  const timeZone = options.timeZone ?? HOST_ZONE();
  const maySend = options.maySend ?? (() => true);
  const probeAudio = options.probeAudio ?? defaultAudioProbe;
  if (!options.device.online) return undefined;

  const rhythm = options.rhythm ?? await surfaceRhythm(tx, now, timeZone);
  if (rhythm.carePaused) return undefined;
  if (options.expectedWatermark !== undefined && rhythm.watermark !== options.expectedWatermark) return undefined;

  const value = typeof offeringOrId === 'string'
    ? await readOffering(tx, offeringOrId, now)
    : (isVerifiedOffering(offeringOrId, now) ? await readOffering(tx, offeringOrId.id, now) : undefined);
  if (!value) return undefined;
  if (isSurfaceAnchorLocked(rhythm, value.placement.anchor)) return undefined;
  if (typeof offeringOrId !== 'string' && value.revision !== offeringOrId.revision) return undefined;
  if (options.expectedRevision !== undefined && value.revision !== options.expectedRevision) return undefined;

  const taper = timeZone === rhythm.timeZone ? rhythm.taper : await examTaper(tx, now, timeZone);
  const boundary = await surfaceBoundary(tx, now, timeZone, options.held);
  if (
    !boundary ||
    !await permitsOffering(tx, value, boundary, {
      skipAudioProbe: true, timeZone, now, taper, held: boundary.held,
    })
  ) return undefined;

  const day = localDay(new Date(now).toISOString(), timeZone);
  if (!day) return undefined;

  let subscribedBeforeToday = false;
  if (taper?.stage === 'quiet' && options.manual && value.placement.anchor === 'inline') {
    const [sub] = await surfaceHistory(tx, 'subscription', value.id);
    const subDay = sub ? localDay(new Date(sub.at).toISOString(), timeZone) : undefined;
    subscribedBeforeToday = Boolean(
      sub?.action === 'subscribe' && sub.revision === value.revision &&
      sub.watermark === rhythm.watermark && sub.at >= 0 && sub.at < now && subDay && subDay < day,
    );
  }
  if (!examPermitsOfferingArtifact({
    taper, now, timeZone, intent: value.intent, target: value.target, artifact: value.artifact,
    manual: Boolean(options.manual && value.placement.anchor === 'inline'),
    ...(options.reviewCandidate ? { reviewCandidate: options.reviewCandidate } : {}),
    subscribedBeforeToday,
  })) return undefined;

  // Step 1: Re-open and verify EVERY manifested source fact before considering any rendition or fallback.
  const sourceFacts = offeringSources(value.manifest).facts;
  const rows = await listLiveFactRows(tx, { ids: sourceFacts.map(f => f.id), purpose: 'teaching' });
  if (rows.length !== sourceFacts.length) return undefined;
  const rowById = new Map(rows.map(r => [r.id, r]));
  const refIds = new Set<FactId>([
    value.target,
    ...value.artifact.primary.refs,
    ...(value.artifact.fallback?.refs ?? []),
  ]);
  const projectedById = new Map<FactId, ProjectedOfferingFact>();
  const sourceSnaps: FactSnapshot[] = [];
  for (const basis of sourceFacts) {
    const row = rowById.get(basis.id);
    if (!row || row.currentRev !== basis.rev || row.accessEpoch !== basis.epoch) return undefined;
    if (boundary.excluded(row.id, row.data)) return undefined;
    const snap: FactSnapshot = {
      ref: { learner: tx.learner, id: row.id, rev: row.currentRev as Revision },
      type: row.type, purpose: row.purpose, accessEpoch: row.accessEpoch,
      value: row.data as FactSnapshot['value'],
    };
    if (isRestrictedOfferingFact(snap, now) || !snap.purpose.includes('teaching') || !maySend(snap)) {
      return undefined;
    }
    sourceSnaps.push(snap);
    if (!refIds.has(row.id)) continue;
    const item = await readAvailable(() =>
      projectVerifiedFact(tx, snap, 'teaching', maySend, undefined, now, boundary.held),
    );
    if (!item) return undefined;
    projectedById.set(row.id, item);
  }
  for (const id of refIds) {
    if (!projectedById.has(id)) return undefined;
  }

  // Step 2: Only after ALL sources are verified, apply device/capability readiness and temporary view operations.
  const baseRefs = [...new Set([
    ...value.artifact.primary.refs,
    ...(value.artifact.fallback?.refs ?? []),
  ])].filter(id => projectedById.has(id));
  if (!baseRefs.length) return undefined;

  const daysToExam = taper ? dayDistance(day, taper.date) : null;
  const readOnlyOnly = Boolean(taper && (daysToExam === 2 || daysToExam === 1));
  if (readOnlyOnly && taper && !isPreparedBeforeExamT2(latestWitnessPreparedAt(sourceSnaps), taper, now, timeZone)) {
    return undefined;
  }

  const nextState = applyTemporaryViewOperation(options.state, options.operation, baseRefs);
  const removedSet = new Set((nextState.removed ?? []).filter(id => baseRefs.includes(id)));
  const foldedSet = new Set((nextState.folded ?? []).filter(id => baseRefs.includes(id) && !removedSet.has(id)));
  const baseOrder = nextState.order ?? baseRefs;
  const orderedRefs = [
    ...baseOrder.filter(id => baseRefs.includes(id) && !removedSet.has(id)),
    ...baseRefs.filter(id => !removedSet.has(id) && !baseOrder.includes(id)),
  ];
  const visibleEntries = orderedRefs
    .map(id => projectedById.get(id))
    .filter((e): e is ProjectedOfferingFact => Boolean(e));

  const allEntries = baseRefs
    .map(id => projectedById.get(id))
    .filter((e): e is ProjectedOfferingFact => Boolean(e));

  const computed = await computeAvailableOfferingModes(visibleEntries.length ? visibleEntries : allEntries, {
    learnerId: tx.learner, day, now, timeZone, intent: value.intent, readOnlyOnly,
    allowPractice: !readOnlyOnly && value.intent === 'practice',
    taper: readOnlyOnly ? taper : null,
    witnesses: sourceSnaps,
    probeAudio,
  });

  const supportedSet = new Set(options.device.supports.filter(m => ALL_MODES.includes(m)));
  const availableModes = computed.modes.filter(m => supportedSet.has(m));
  if (!availableModes.length) return undefined;

  const primaryReady = availableModes.includes(value.artifact.primary.kind);
  const fallbackReady = Boolean(value.artifact.fallback && availableModes.includes(value.artifact.fallback.kind));
  let selectedMode: OfferingArtifactMode | undefined;
  let fallbackUsed = false;

  if (nextState.selectedMode && availableModes.includes(nextState.selectedMode)) {
    selectedMode = nextState.selectedMode;
    fallbackUsed = selectedMode !== value.artifact.primary.kind;
  } else if (primaryReady) {
    selectedMode = value.artifact.primary.kind;
  } else if (fallbackReady && value.artifact.fallback) {
    selectedMode = value.artifact.fallback.kind;
    fallbackUsed = true;
  } else if (removedSet.size > 0) {
    selectedMode = (['evidence', 'reminder', 'transcript'] as const).find(m => availableModes.includes(m));
    fallbackUsed = Boolean(selectedMode && selectedMode !== value.artifact.primary.kind);
  }
  if (!selectedMode) return undefined;

  if (!visibleEntries.length) {
    if (readOnlyOnly) {
      if (!availableModes.includes('transcript')) return undefined;
      const emptyBriefing = buildCommuteAudioBriefing({ day, reviewTopics: [] });
      const rendition: Offering['artifact']['primary'] = { kind: 'transcript', refs: [], actions: [] };
      return {
        id: value.id, revision: value.revision, intentKey: value.intentKey, goal: value.goal,
        target: value.target, intent: value.intent, preparedAt: value.artifact.preparedAt,
        rendition, availableModes, fallbackUsed: value.artifact.primary.kind !== 'transcript',
        actions: [], view: { kind: 'transcript', entries: [], briefing: emptyBriefing },
        state: {
          selectedMode: 'transcript', order: [], folded: [], removed: [...removedSet], recoverable: true,
        },
      };
    }
    const emptyMode = (['evidence', 'reminder'] as const).find(m => availableModes.includes(m)) ?? 'evidence';
    const emptyView: TemporaryViewPayload = emptyMode === 'reminder'
      ? { kind: 'reminder', entries: [] }
      : { kind: 'evidence', entries: [] };
    const rendition: Offering['artifact']['primary'] = { kind: emptyView.kind, refs: [], actions: [] };
    return {
      id: value.id, revision: value.revision, intentKey: value.intentKey, goal: value.goal,
      target: value.target, intent: value.intent, preparedAt: value.artifact.preparedAt,
      rendition, availableModes, fallbackUsed: emptyView.kind !== value.artifact.primary.kind,
      actions: [], view: emptyView,
      state: {
        selectedMode: emptyView.kind, order: [], folded: [], removed: [...removedSet], recoverable: true,
      },
    };
  }

  const view = buildViewPayload(selectedMode, visibleEntries, foldedSet, {
    mkxBlocks: computed.mkxBlocks,
    ...(computed.sheet ? { sheet: computed.sheet } : {}),
    ...(computed.briefing ? { briefing: computed.briefing } : {}),
    ...(computed.audio ? { audio: computed.audio } : {}),
    ...(computed.pairKind ? { pairKind: computed.pairKind } : {}),
    ...(nextState.compareRefs ? { compareRefs: nextState.compareRefs } : {}),
  });
  if (!view) return undefined;

  const rendition = buildRendition(selectedMode, visibleEntries);
  return {
    id: value.id,
    revision: value.revision,
    intentKey: value.intentKey,
    goal: value.goal,
    target: value.target,
    intent: value.intent,
    preparedAt: value.artifact.preparedAt,
    rendition,
    availableModes,
    fallbackUsed,
    actions: rendition.actions,
    view,
    state: {
      selectedMode,
      order: orderedRefs,
      folded: [...foldedSet],
      removed: [...removedSet],
      recoverable: true,
    },
  };
}

type ListEligibleOptions = ResolveOfferingOptions & {
  readonly anchor?: Offering['placement']['anchor'];
  readonly limit?: number;
};

export function openOfferingArtifacts(
  db: Db,
  defaults?: { readonly probeAudio?: AudioReadinessProbe },
) {
  const host = studioHost(db, { actor: 'companion' });
  const probeAudio = defaults?.probeAudio ?? defaultAudioProbe;
  return {
    composeDraft: (request: ComposeOfferingRequest) =>
      host.snapshot(tx => composeOfferingDraft(tx, { probeAudio, ...request })),
    resolveOffering: (offeringOrId: VerifiedOffering | FactId, options: ResolveOfferingOptions) =>
      host.snapshot(tx => resolveOfferingArtifact(tx, offeringOrId, { probeAudio, ...options })),
    listEligible: (options: ListEligibleOptions) =>
      host.snapshot(async tx => {
        const now = options.now ?? Date.now();
        const maxItems = Math.max(1, Math.min(32, options.limit ?? 16));
        const rows = await listLiveFactRows(tx, {
          types: [offeringType], purpose: 'teaching', jsonField: ['status', 'active'],
          order: 'changed_desc', limit: 32,
        });
        const held = options.held ?? (rows.length ? await readActiveMemoryHoldTargets(tx) : undefined);
        const rhythm = options.rhythm ?? (rows.length ? await surfaceRhythm(tx, now, options.timeZone) : undefined);
        const items: ComposedOfferingArtifact[] = [];
        for (const row of rows) {
          if (items.length >= maxItems) break;
          const offering = await readOffering(tx, row.id, now);
          if (!offering || (options.anchor && offering.placement.anchor !== options.anchor)
              || (rhythm && isSurfaceAnchorLocked(rhythm, offering.placement.anchor))) continue;
          const resolved = await resolveOfferingArtifact(tx, offering, {
            probeAudio, ...options, ...(held ? { held } : {}), ...(rhythm ? { rhythm } : {}),
          });
          if (resolved) items.push(resolved);
        }
        return items;
      }),
  };
}

export type OfferingArtifactAdapter = ReturnType<typeof openOfferingArtifacts>;
