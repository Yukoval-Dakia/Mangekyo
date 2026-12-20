import { isSpoilerMarkup } from '@mangekyo/kernel';
import {
  bindFactMemoryHolds, createAuthorizedFactReader, factId, isFactMemoryHeld, listLiveFactRows, manifestFactInputs,
  parseManifest, readAvailable, readCurrentSlotOutcome, readSlotDerivations, revalidateManifest,
  type ExternalSourceRecipient, type FactId, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { materialType, textMaterial } from '@mangekyo/module-activity/views/library-values';
import { organizerNote, organizerNoteType } from '@mangekyo/module-activity/views/organizer-note';
import { isOwnWordsClaim, ownWordsClaimTypes } from '@mangekyo/module-activity/views/takeaway-values';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, workbookQuestionsView,
  type WorkbookAttempt,
} from '@mangekyo/module-activity/views/workbook-values';
import { workspaceEntry, workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { captureSourceType, isExternalSourceData } from '@mangekyo/module-capture/views/source';
import { claimType } from '@mangekyo/module-companion/views/claim';
import type { Offering } from '@mangekyo/module-companion/views/offering';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import {
  assetType, publicQuestionBlocks, questionAsset, textbookPageType, type TextbookBlock,
} from '@mangekyo/module-content/views/asset-contract';
import { parseStudioProject, studioProjectType } from '@mangekyo/module-content/views/critique-project';
import { parseTextbookPage } from '@mangekyo/module-content/views/textbook-page';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { permitsExamTaperSuggestion, type ExamTaperPolicy } from '@mangekyo/module-plan/views/exam-taper';
import {
  buildCommuteAudioBriefing, buildPocketCheatSheetData, type CommuteAudioBriefing, type OfflineReviewTopic,
  type PocketCheatSheetData,
} from '@mangekyo/module-plan/views/offline-deliverables';
import { projectOfflineTopics } from '@mangekyo/module-plan/views/organizer-slice';
import type { PlanCandidate } from '@mangekyo/module-plan/views/today';
import type { SteadyStateConcept } from '@mangekyo/module-plan/views/transfer-bridge';
import { asRecord, dayDistance, localDay, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { mkxSummary, stripInline, stripMkxToFallback, validateMkxSource } from '@mangekyo/presentation-runtime/mkx';
import { lintTextbookBlocksPedagogy } from '@mangekyo/presentation-runtime/pedagogy-linter';
import { teachingRead } from '../core/identity.ts';
import { inspectQuestion } from '../knowledge/iqdb-read.ts';
import { reviewEvidence } from '../knowledge/organizer.ts';
import { openWorkbookQuestionSources, verifyPaperSources } from '../knowledge/source-read.ts';
import { probePreparedSpeechAudio, type PreparedSpeechProbe } from '../knowledge/tts-route.ts';
import { openTrackedSource, trySync } from './research-shared.ts';
import {
  isDraftTextbookValue, isIneligibleClassroomValue, isRestrictedBlackboardValue,
  verifyConceptualSurgeryPlan, verifyPreparedClassroomEligibility, verifyTextbookEligibility,
  type OfferingArtifactClass,
} from './wave-c-offering-eligibility.ts';

export type { OfferingArtifactClass };

export type OfferingArtifactMode = Offering['artifact']['primary']['kind'];
export type AudioReadinessProbe = (text: string, learnerId: string) => Promise<PreparedSpeechProbe>;

export type VerifiedMkxBlock = {
  readonly id: string;
  readonly title?: string;
  readonly source: string;
  readonly fallback: string;
};

export type OfferingFactRole =
  | 'textbook' | 'emergency_card' | 'concept' | 'question' | 'attempt' | 'correction'
  | 'draft' | 'paper' | 'classroom' | 'surgery_plan' | 'note' | 'material';

export type ProjectedOfferingFact = {
  readonly ref: FactId;
  readonly rev: Revision;
  readonly factType: string;
  readonly role: OfferingFactRole;
  readonly artifactClass?: OfferingArtifactClass;
  readonly title: string;
  readonly attribution: string;
  readonly summary: string;
  readonly compareBody: string;
  readonly mkxBlocks: readonly VerifiedMkxBlock[];
  readonly practiceReady?: boolean;
  readonly mastery?: Pick<SteadyStateConcept, 'state' | 'condition'>;
  readonly questionCount?: number;
  readonly paperId?: FactId;
  readonly questionKeys?: readonly string[];
  readonly conceptIds?: readonly FactId[];
  readonly targetAttemptId?: FactId;
  readonly updatedAt?: string;
};

export const PROJECTABLE_OFFERING_FACT_TYPES: readonly string[] = [
  textbookPageType,
  assetType,
  workspaceEntryType,
  workbookPaperType,
  workbookAttemptType,
  workbookCorrectionType,
  studioProjectType,
  classroomType,
  blackboardEntryType,
  organizerNoteType,
  materialType,
];

const EXPLICIT_RESTRICTED_TYPES: readonly string[] = [
  'activity.passageAnnotation',
  'activity.ownWordsTakeaway',
  'content.voiceHabit',
  'companion.claim',
  'companion.memoryAssertion',
  'companion.memoryHold',
  'companion.carePause',
  'companion.offering',
  'companion.surfaceActivity',
  'learner.preference',
];

const RESTRICTED_PRIVACY_MARKERS: readonly string[] = [
  'save_only', 'turn_only', 'ephemeral_24h', 'save-only', 'turn-only', 'ephemeral-24h',
  'private', 'curiosity',
];
const RESTRICTED_STATUSES: readonly string[] = [
  'withdrawn', 'retracted', 'revoked', 'deleted', 'archived', 'held',
];

const READ_ONLY_MODES: readonly OfferingArtifactMode[] = ['paper', 'audio', 'transcript'];
const READ_ONLY_ACTIONS: readonly Offering['artifact']['primary']['actions'][number]['kind'][] = [
  'source', 'print', 'play',
];

export const defaultAudioProbe: AudioReadinessProbe = (text, learnerId) =>
  probePreparedSpeechAudio(text, { learnerId });

function isRestrictedPrivacyMarker(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return RESTRICTED_PRIVACY_MARKERS.includes(normalized) ||
    normalized.startsWith('turn-only:') || normalized.startsWith('turn_only:');
}

function isExpiredBoundary(value: unknown, nowMs: number): boolean {
  if (value === undefined || value === null) return false;
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return !Number.isFinite(ms) || ms <= nowMs;
}

export function isRestrictedOfferingFact(
  fact: {
    readonly type: string;
    readonly purpose?: readonly string[];
    readonly value: unknown;
  },
  nowMs = Date.now(),
): boolean {
  if (ownWordsClaimTypes.includes(fact.type) || fact.type === claimType || isOwnWordsClaim(fact.value)) {
    return true;
  }
  if (EXPLICIT_RESTRICTED_TYPES.includes(fact.type)) return true;
  if (fact.type === captureSourceType && isExternalSourceData(fact.value)) return true;
  if (fact.type === textbookPageType && isDraftTextbookValue(fact.value)) return true;
  if (fact.type === classroomType && isIneligibleClassroomValue(fact.value)) return true;
  if (fact.type === blackboardEntryType && isRestrictedBlackboardValue(fact.value)) return true;
  if (isCuriosityIsolated(fact)) return true;
  if (Array.isArray(fact.purpose) && fact.purpose.some(isRestrictedPrivacyMarker)) return true;
  const raw = asRecord(fact.value);
  if (
    (raw.purposePreset !== undefined && raw.purposePreset !== 'learning') ||
    (raw.privacyPreset !== undefined && raw.privacyPreset !== 'learning') ||
    (raw.privacyProfile !== undefined && raw.privacyProfile !== 'standard') ||
    (raw.privacyScope !== undefined && raw.privacyScope !== 'standard')
  ) return true;
  if ([raw.retention, raw.d06Tier, raw.privacy, raw.purpose].flat().some(isRestrictedPrivacyMarker)) {
    return true;
  }
  if (
    raw.archived === true || raw.turnOnly === true || raw.withdrawn === true || raw.withdrawn === 'true' ||
    raw.retracted === true || raw.revoked === true || raw.deleted === true ||
    raw.tombstoned === true || raw.held === true
  ) return true;
  if (typeof raw.status === 'string' && RESTRICTED_STATUSES.includes(raw.status.trim().toLowerCase())) {
    return true;
  }
  const scope = asRecord(raw.scope);
  if ([raw.valid_until, scope.validUntil, raw.expiresAt, raw.ttl].some(v => isExpiredBoundary(v, nowMs))) {
    return true;
  }
  return false;
}

export function isPracticeEligibleEntry(entry: ProjectedOfferingFact): boolean {
  if (entry.role === 'question') return entry.practiceReady === true;
  return entry.role === 'paper' || entry.role === 'concept';
}

export function canPracticeEntries(entries: readonly ProjectedOfferingFact[]): boolean {
  return entries.some(isPracticeEligibleEntry) &&
    entries.every(e => e.role !== 'question' || e.practiceReady === true);
}

function safeExcerpt(raw: string, limit = 360): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean || isSpoilerMarkup(clean)) return '';
  return clean.length > limit ? clean.slice(0, limit).toWellFormed() + '…' : clean;
}

function safeCompareText(raw: string, limit = 4000): string {
  const clean = raw.trim();
  if (!clean || isSpoilerMarkup(clean)) return '';
  return clean.length > limit ? clean.slice(0, limit).toWellFormed() : clean;
}

export function extractVerifiedMkxBlocks(blocks: readonly TextbookBlock[]): VerifiedMkxBlock[] {
  const lint = lintTextbookBlocksPedagogy(blocks);
  if (!lint.ok) return [];
  const verified: VerifiedMkxBlock[] = [];
  for (const block of lint.blocks) {
    const body = asRecord(block.body);
    if (body.kind !== 'mkx' || typeof body.source !== 'string') continue;
    const source = body.source;
    const fallback = typeof body.fallback === 'string' ? body.fallback : '';
    const title = typeof body.title === 'string' ? body.title : undefined;
    const checked = validateMkxSource(source, { mode: 'presentation' });
    if (!checked.ok || !checked.doc.children.some(n => n.kind === 'element')) continue;
    if (isSpoilerMarkup(source) || isSpoilerMarkup(stripInline(source, true))) continue;
    const cleanFallback = mkxSummary(fallback || stripMkxToFallback(source));
    if (!cleanFallback || isSpoilerMarkup(cleanFallback)) continue;
    const cleanTitle = title ? mkxSummary(title) : undefined;
    if (cleanTitle && isSpoilerMarkup(cleanTitle)) continue;
    verified.push({
      id: block.id,
      source,
      fallback: cleanFallback,
      ...(cleanTitle ? { title: cleanTitle } : {}),
    });
  }
  return verified;
}

function textbookSummary(blocks: readonly TextbookBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.body.kind === 'text') parts.push(block.body.text);
    else if (block.body.kind === 'mkx') parts.push(block.body.fallback || stripMkxToFallback(block.body.source));
    else if (block.body.kind === 'formula') parts.push(block.body.latex);
    if (parts.join(' ').length >= 360) break;
  }
  return safeExcerpt(parts.join(' '));
}

function attemptFocusQuestions(attempt: WorkbookAttempt) {
  return attempt.focusIds
    ? attempt.paper.questions.filter(q => attempt.focusIds!.includes(q.id))
    : attempt.paper.questions;
}

function attemptCompareBody(attempt: WorkbookAttempt): string {
  const lines: string[] = [];
  for (const q of attemptFocusQuestions(attempt)) {
    const prompt = safeExcerpt(q.prompt, 160);
    const ans = attempt.answers[q.id];
    const formatted = ans === null || ans === undefined ? '未作答' : safeExcerpt(String(ans), 240);
    if (prompt) lines.push(`${q.id}: ${prompt} => ${formatted}`);
  }
  return safeCompareText(lines.join('\n'));
}

export function authenticFactTimestamp(fact: FactSnapshot): number | null {
  const raw = asRecord(fact.value);
  let latest: number | null = null;
  for (const key of [
    'updatedAt', 'submittedAt', 'correctedAt', 'savedAt', 'finishedAt', 'createdAt', 'recordedAt', 'preparedAt',
  ]) {
    const val = raw[key];
    const ms = typeof val === 'number' ? val : typeof val === 'string' ? Date.parse(val) : NaN;
    if (Number.isFinite(ms) && ms >= 0) latest = latest === null ? ms : Math.max(latest, ms);
  }
  return latest;
}

export function isPreparedBeforeExamT2(
  ts: number | null | undefined,
  taper: ExamTaperPolicy,
  now: number,
  timeZone: string,
): ts is number {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0 || ts > now) return false;
  const readyDay = localDay(new Date(ts).toISOString(), timeZone);
  return Boolean(readyDay && dayDistance(readyDay, taper.date) >= 3);
}

export function latestWitnessPreparedAt(witnesses: Iterable<FactSnapshot>): number | null {
  let latest: number | null = null;
  for (const fact of witnesses) {
    const ts = authenticFactTimestamp(fact);
    if (ts === null) return null;
    latest = latest === null ? ts : Math.max(latest, ts);
  }
  return latest;
}

async function observedConceptMastery(
  tx: ReadTransaction,
  conceptId: FactId,
  purpose: string,
  maySend: ExternalSourceRecipient,
  nowMs: number,
): Promise<Pick<SteadyStateConcept, 'state' | 'condition'>> {
  const rows = await readSlotDerivations(tx, {
    slotTypes: ['learner.cognition', 'predict.forecast'],
    onlyLive: true,
    currentOnly: true,
    order: 'effective_desc',
  });
  candidate: for (const row of rows) {
    const { slotType, slotKey, id, value } = row;
    if (row.error) continue;
    const mastery = indexRecordFlowSnapshot([], [{ slotType, slotKey, id, value }])
      .masteryByConcept?.get(conceptId);
    if (mastery?.beliefState !== 'observed') continue;
    const ref = { learner: tx.learner, type: slotType, key: slotKey };
    const current = await readCurrentSlotOutcome(tx, ref, row.deriver, purpose);
    if (!current || current.id !== id || current.outcome.kind !== 'value') continue;
    const manifest = parseManifest(row.manifest);
    const verdict = await revalidateManifest(tx, manifest, purpose);
    if (verdict.kind !== 'valid' || verdict.freshness !== 'current') continue;
    const reader = createAuthorizedFactReader(tx, purpose, maySend);
    for (const inputRef of await manifestFactInputs(tx, manifest.inputs)) {
      const input = await readAvailable(() => reader.fact(inputRef.id, { mode: 'following' }));
      if (
        !input || input.ref.rev !== inputRef.rev || input.accessEpoch !== inputRef.accessEpoch ||
        isRestrictedOfferingFact(input, nowMs)
      ) continue candidate;
    }
    const independentCount = mastery.independentCount ?? mastery.evidenceCount;
    return reviewEvidence({ independentCount, status: mastery.level });
  }
  return { state: 'unknown' };
}

export async function projectVerifiedFact(
  tx: ReadTransaction,
  fact: FactSnapshot,
  purpose: string,
  maySend: ExternalSourceRecipient,
  track?: (witness: FactSnapshot) => void,
  nowMs = Date.now(),
  held?: ReadonlySet<string>,
): Promise<ProjectedOfferingFact | undefined> {
  if (!PROJECTABLE_OFFERING_FACT_TYPES.includes(fact.type)) return undefined;
  if (isRestrictedOfferingFact(fact, nowMs) || !fact.purpose.includes('teaching') || !maySend(fact)) {
    return undefined;
  }
  const guardedSend: ExternalSourceRecipient = f => !isRestrictedOfferingFact(f, nowMs) && maySend(f);
  const { id: ref, rev } = fact.ref;

  if (fact.type === textbookPageType) {
    const page = trySync(() => parseTextbookPage(fact.value));
    if (!page || page.archived) return undefined;
    const checked = await openTrackedSource(tx, ref, purpose, guardedSend, w => track?.(w), held);
    if (!checked || checked.rev !== rev) return undefined;
    const artifactClass = await verifyTextbookEligibility(
      tx, fact, page, purpose, guardedSend, snap => isRestrictedOfferingFact(snap, nowMs), track, held,
    );
    if (!artifactClass) return undefined;
    const title = safeExcerpt(page.title, 120);
    if (!title) return undefined;
    const mkxBlocks = extractVerifiedMkxBlocks(page.blocks);
    const summary = textbookSummary(page.blocks) || title;
    const isCard = artifactClass === 'emergency_card';
    return {
      ref, rev, factType: fact.type, role: isCard ? 'emergency_card' : 'textbook', artifactClass, title,
      attribution: `${isCard ? '急救卡' : '活教材'} · ${title}`, summary, compareBody: safeCompareText(summary),
      mkxBlocks, ...(page.updatedAt ? { updatedAt: page.updatedAt } : {}),
    };
  }

  if (fact.type === assetType) {
    const raw = asRecord(fact.value);
    if (raw.kind === 'concept') {
      if (raw.merged_into != null || raw.mergedInto != null) return undefined;
      const title = safeExcerpt(trimmedStr(raw.title) || trimmedStr(raw.canonicalName), 120);
      if (!title) return undefined;
      const summary = safeExcerpt(trimmedStr(raw.summary) || trimmedStr(raw.definition)) || title;
      const mastery = await observedConceptMastery(tx, ref, purpose, guardedSend, nowMs);
      return {
        ref, rev, factType: fact.type, role: 'concept', title,
        attribution: `概念 · ${title}`, summary, compareBody: safeCompareText(summary), mkxBlocks: [],
        conceptIds: [ref], mastery,
      };
    }
    if (raw.kind === 'question') {
      const verified = await inspectQuestion(tx, ref);
      if (
        !verified || verified.public.rev !== rev ||
        verified.public.status !== 'release_ready' ||
        verified.public.verificationStatus !== 'verified'
      ) return undefined;
      const asset = trySync(() => questionAsset(fact.value));
      if (!asset) return undefined;
      const publicBlocks = publicQuestionBlocks(asset);
      const texts = publicBlocks.flatMap(b => b.body.kind === 'text' ? [b.body.text]
        : b.body.kind === 'mkx' ? [b.body.fallback] : []);
      const title = safeExcerpt(asset.title, 120) || safeExcerpt(texts[0] ?? '', 120);
      const summary = safeExcerpt(texts.join(' ')) || title;
      if (!title || !summary) return undefined;
      return {
        ref, rev, factType: fact.type, role: 'question', title,
        attribution: `题库题 · ${title}`, summary, compareBody: safeCompareText(summary),
        mkxBlocks: [], practiceReady: verified.public.practiceReady === true,
        questionCount: 1, questionKeys: [ref],
      };
    }
    return undefined;
  }

  if (fact.type === workspaceEntryType) {
    const raw = asRecord(fact.value);
    if (raw.merged_into != null || raw.mergedInto != null) return undefined;
    const entry = trySync(() => workspaceEntry(fact.value));
    if (!entry || (entry.kind !== 'concept' && entry.kind !== 'page')) return undefined;
    const checked = await openTrackedSource(tx, ref, purpose, guardedSend, w => track?.(w), held);
    if (!checked || checked.rev !== rev) return undefined;
    const title = safeExcerpt(entry.title, 120);
    const body = safeCompareText(entry.body);
    if (!title || !body) return undefined;
    if (entry.kind === 'concept') {
      const mastery = await observedConceptMastery(tx, ref, purpose, guardedSend, nowMs);
      return {
        ref, rev, factType: fact.type, role: 'concept', title,
        attribution: `概念 · ${title}`, summary: safeExcerpt(body), compareBody: body, mkxBlocks: [],
        conceptIds: [ref], mastery,
      };
    }
    return {
      ref, rev, factType: fact.type, role: 'note', title,
      attribution: `笔记 · ${title}`, summary: safeExcerpt(body), compareBody: body, mkxBlocks: [],
    };
  }

  if (fact.type === workbookPaperType) {
    const paper = trySync(() => workbookPaper(fact.value));
    if (!paper || !paper.questions.length) return undefined;
    const ok = await verifyPaperSources(tx, paper, {
      recipient: 'workspace', purpose, maySend: guardedSend, ...(track ? { track } : {}), ...(held ? { held } : {}),
    });
    if (!ok) return undefined;
    const title = safeExcerpt(paper.title, 120);
    if (!title) return undefined;
    const publicViews = workbookQuestionsView(paper);
    const summary = safeExcerpt(publicViews.map(q => q.prompt).join('；')) || title;
    return {
      ref, rev, factType: fact.type, role: 'paper', title,
      attribution: `练习卷 · ${title}`, summary, compareBody: safeCompareText(summary),
      mkxBlocks: [], questionCount: publicViews.length, paperId: ref,
      updatedAt: paper.savedAt,
    };
  }

  if (fact.type === workbookAttemptType) {
    const attempt = trySync(() => workbookAttempt(fact.value));
    if (!attempt) return undefined;
    const opened = await openWorkbookQuestionSources(tx, fact, {
      purpose, maySend: guardedSend, track: w => track?.(w), ...(held ? { held } : {}),
    });
    if (!opened) return undefined;
    const questions = attemptFocusQuestions(attempt);
    if (!questions.length) return undefined;
    const title = safeExcerpt(attempt.paper.title, 120) || '作答记录';
    const body = attemptCompareBody(attempt);
    if (!body) return undefined;
    const keys = questions.map(q => q.sourceQuestionRef?.id ?? `${attempt.paperId}:${q.id}`);
    const rawConcepts = [...new Set(questions.flatMap(q => q.conceptIds ?? []))];
    const concepts = rawConcepts.length
      ? (await listLiveFactRows(tx, { ids: rawConcepts, purpose: 'teaching' })).map(r => r.id)
      : [];
    return {
      ref, rev, factType: fact.type, role: 'attempt', title,
      attribution: `作答 · ${title} (${attempt.submittedAt.slice(0, 10)})`,
      summary: safeExcerpt(body), compareBody: body, mkxBlocks: [],
      paperId: factId(attempt.paperId), questionKeys: keys, conceptIds: concepts,
      updatedAt: attempt.submittedAt,
    };
  }

  if (fact.type === workbookCorrectionType) {
    const corr = trySync(() => workbookCorrection(fact.value));
    if (!corr) return undefined;
    const attemptFact = await readAvailable(() => teachingRead(tx).fact(corr.attempt.id, { mode: 'following' }));
    if (
      !attemptFact || attemptFact.type !== workbookAttemptType ||
      attemptFact.ref.rev !== corr.attempt.rev || attemptFact.accessEpoch !== corr.accessEpoch ||
      isRestrictedOfferingFact(attemptFact, nowMs) || !guardedSend(attemptFact)
    ) return undefined;
    const opened = await openWorkbookQuestionSources(tx, attemptFact, {
      purpose, maySend: guardedSend, track: w => track?.(w), ...(held ? { held } : {}),
    });
    if (!opened) return undefined;
    track?.(attemptFact);
    const body = corr.correctedAnswer !== undefined
      ? safeCompareText(`${corr.itemId}: ${String(corr.correctedAnswer)}`)
      : '';
    if (!body) return undefined;
    const title = `订正 · ${corr.itemId}`;
    return {
      ref, rev, factType: fact.type, role: 'correction', title,
      attribution: `订正记录 · ${corr.correctedAt.slice(0, 10)}`,
      summary: safeExcerpt(body), compareBody: body, mkxBlocks: [],
      paperId: corr.paperId, targetAttemptId: corr.attempt.id,
      questionKeys: [`${corr.paperId}:${corr.itemId}`], updatedAt: corr.correctedAt,
    };
  }

  if (fact.type === studioProjectType) {
    const project = trySync(() => parseStudioProject(fact.value));
    if (!project) return undefined;
    const title = safeExcerpt(project.title, 120);
    const latestDraft = project.drafts.at(-1);
    const body = safeCompareText(latestDraft?.body || project.brief.goal);
    if (!title || !body) return undefined;
    return {
      ref, rev, factType: fact.type, role: 'draft', title,
      attribution: `草稿 · ${title}`, summary: safeExcerpt(body), compareBody: body,
      mkxBlocks: [], updatedAt: project.updatedAt,
    };
  }

  if (fact.type === classroomType) {
    const cls = trySync(() => classroomFact(fact.value));
    if (!cls || cls.status === 'archived') return undefined;
    const verified = await verifyPreparedClassroomEligibility(
      tx, fact, cls, purpose, guardedSend, snap => isRestrictedOfferingFact(snap, nowMs), track, held,
    );
    if (!verified) return undefined;
    const title = safeExcerpt(cls.topic, 120);
    if (!title) return undefined;
    const blocks = cls.handout?.blocks ?? [];
    const mkxBlocks: VerifiedMkxBlock[] = [];
    const parts: string[] = [];
    for (const block of blocks) {
      if (block.title) parts.push(block.title);
      if (block.kind === 'mkx') {
        const checked = validateMkxSource(block.source, { mode: 'presentation' });
        if (checked.ok && !isSpoilerMarkup(block.source) && !isSpoilerMarkup(stripInline(block.source, true))) {
          const fallback = mkxSummary(block.fallback || stripMkxToFallback(block.source) || block.title);
          if (fallback && !isSpoilerMarkup(fallback)) {
            mkxBlocks.push({ id: block.id, title: block.title, source: block.source, fallback });
          }
        }
      }
    }
    const summary = safeExcerpt(parts.join('；')) || title;
    return {
      ref, rev, factType: fact.type, role: 'classroom', artifactClass: verified.artifactClass, title,
      attribution: `${verified.artifactClass === 'prepared_classroom' ? '预备课堂' : '课堂'} · ${title}`,
      summary, compareBody: safeCompareText(summary), mkxBlocks,
      ...(verified.conceptIds.length ? { conceptIds: verified.conceptIds } : {}),
      ...(cls.finishedAt ? { updatedAt: cls.finishedAt } : {}),
    };
  }

  if (fact.type === blackboardEntryType) {
    const plan = await verifyConceptualSurgeryPlan(
      tx, fact, purpose, guardedSend, snap => isRestrictedOfferingFact(snap, nowMs), track, held,
    );
    if (!plan) return undefined;
    const title = safeExcerpt(plan.title, 120);
    const summary = safeExcerpt(plan.summary);
    const compareBody = safeCompareText(plan.detail);
    if (!title || !summary || !compareBody) return undefined;
    return {
      ref, rev, factType: fact.type, role: 'surgery_plan', artifactClass: 'conceptual_surgery_plan',
      title, attribution: `概念手术预案 · ${title}`, summary, compareBody, mkxBlocks: [],
      ...(plan.conceptIds.length ? { conceptIds: plan.conceptIds } : {}),
    };
  }

  if (fact.type === organizerNoteType) {
    const note = trySync(() => organizerNote(fact.value));
    if (!note) return undefined;
    const title = safeExcerpt(note.title, 120);
    const body = safeCompareText(note.markdown);
    if (!title || !body) return undefined;
    return {
      ref, rev, factType: fact.type, role: 'note', title,
      attribution: `笔记 · ${title}`, summary: safeExcerpt(body), compareBody: body, mkxBlocks: [],
    };
  }

  if (fact.type === materialType) {
    const mat = trySync(() => textMaterial(fact.value));
    if (!mat) return undefined;
    const checked = await openTrackedSource(tx, ref, purpose, guardedSend, w => track?.(w), held);
    if (!checked || checked.rev !== rev) return undefined;
    const title = safeExcerpt(mat.title, 120);
    const body = safeCompareText(mat.text);
    if (!title || !body) return undefined;
    return {
      ref, rev, factType: fact.type, role: 'material', title,
      attribution: `材料 · ${title}`, summary: safeExcerpt(body), compareBody: body,
      mkxBlocks: [], ...(mat.savedAt ? { updatedAt: mat.savedAt } : {}),
    };
  }

  return undefined;
}

export function validComparePair(left: ProjectedOfferingFact, right: ProjectedOfferingFact):
  'attempt_pair' | 'draft_pair' | 'source_pair' | undefined {
  if (left.ref === right.ref) return undefined;
  const attemptRoles: readonly OfferingFactRole[] = ['attempt', 'correction'];
  if (attemptRoles.includes(left.role) && attemptRoles.includes(right.role)) {
    const samePaper = Boolean(left.paperId && right.paperId && left.paperId === right.paperId);
    const linkedCorrection = left.targetAttemptId === right.ref || right.targetAttemptId === left.ref;
    const sharedKey = Boolean(
      left.questionKeys?.some(k => right.questionKeys?.includes(k)) ||
      left.conceptIds?.some(c => right.conceptIds?.includes(c)),
    );
    return samePaper || linkedCorrection || sharedKey ? 'attempt_pair' : undefined;
  }
  const draftRoles: readonly OfferingFactRole[] = ['draft', 'note', 'material'];
  if (draftRoles.includes(left.role) && draftRoles.includes(right.role)) return 'draft_pair';
  if (left.compareBody && right.compareBody) return 'source_pair';
  return undefined;
}

function offeringReviewTopics(entries: readonly ProjectedOfferingFact[]): OfflineReviewTopic[] {
  return entries.slice(0, 3).map(entry => {
    const mastery = entry.role === 'concept' ? entry.mastery : undefined;
    const [projected] = mastery
      ? projectOfflineTopics([{ conceptId: entry.ref, title: entry.title, ...mastery }], [], {})
      : [];
    return {
      id: entry.ref,
      title: entry.title,
      summary: entry.summary,
      ...(projected?.tag ? { tag: projected.tag } : {}),
    };
  });
}

export function buildOfferingPocketSheet(
  day: string,
  entries: readonly ProjectedOfferingFact[],
): PocketCheatSheetData | undefined {
  const reviewTopics = offeringReviewTopics(entries);
  if (!reviewTopics.length) return undefined;
  // Never pass ownWordsByConcept into teaching offering deliverables.
  const sheet = buildPocketCheatSheetData({ day, reviewTopics });
  return sheet.totalItems > 0 ? sheet : undefined;
}

export function buildOfferingBriefing(
  day: string,
  nowMs: number,
  timeZone: string,
  entries: readonly ProjectedOfferingFact[],
): CommuteAudioBriefing | undefined {
  const reviewTopics = offeringReviewTopics(entries);
  if (!reviewTopics.length) return undefined;
  const briefing = buildCommuteAudioBriefing({
    day, now: new Date(nowMs).toISOString(), timeZone, reviewTopics,
  });
  return briefing.segments.some(s => s.kind === 'crystal_walkthrough') ? briefing : undefined;
}

export async function checkOfferingAudioReady(
  briefing: CommuteAudioBriefing,
  learnerId: string,
  probeAudio: AudioReadinessProbe = defaultAudioProbe,
): Promise<Extract<PreparedSpeechProbe, { ready: true }> | undefined> {
  const walkthroughs = briefing.segments.filter(s => s.kind === 'crystal_walkthrough');
  if (!walkthroughs.length) return undefined;
  let totalBytes = 0;
  let latestMtime: number | undefined;
  let missingMtime = false;
  let format: 'mp3' | 'opus' | 'wav' = 'mp3';
  let voiceConfigId = '';
  for (const segment of walkthroughs) {
    const probed = await probeAudio(segment.spokenText, learnerId);
    if (!probed.ready) return undefined;
    totalBytes += probed.bytes;
    format = probed.format;
    voiceConfigId = probed.voiceConfigId;
    if (probed.mtimeMs === undefined) missingMtime = true;
    else latestMtime = latestMtime === undefined ? probed.mtimeMs : Math.max(latestMtime, probed.mtimeMs);
  }
  return {
    ready: true, format, bytes: totalBytes, voiceConfigId,
    ...(!missingMtime && latestMtime !== undefined ? { mtimeMs: latestMtime } : {}),
  };
}

export async function computeAvailableOfferingModes(
  entries: readonly ProjectedOfferingFact[],
  options: {
    readonly learnerId: string;
    readonly day: string;
    readonly now: number;
    readonly timeZone: string;
    readonly intent: Offering['intent'];
    readonly readOnlyOnly: boolean;
    readonly allowPractice: boolean;
    readonly taper?: ExamTaperPolicy | null;
    readonly witnesses?: Iterable<FactSnapshot>;
    readonly probeAudio: AudioReadinessProbe;
  },
) {
  if (options.readOnlyOnly && options.taper && options.witnesses) {
    const witnessTs = latestWitnessPreparedAt(options.witnesses);
    if (!isPreparedBeforeExamT2(witnessTs, options.taper, options.now, options.timeZone)) {
      return {
        modes: [] as OfferingArtifactMode[], mkxBlocks: [] as VerifiedMkxBlock[],
        sheet: undefined, briefing: undefined, audio: undefined, pairKind: undefined,
      };
    }
  }
  const modes: OfferingArtifactMode[] = [];
  const mkxBlocks = entries.flatMap(e => e.mkxBlocks);
  const sheet = buildOfferingPocketSheet(options.day, entries);
  const briefing = buildOfferingBriefing(options.day, options.now, options.timeZone, entries);
  const rawAudio = briefing
    ? await checkOfferingAudioReady(briefing, options.learnerId, options.probeAudio)
    : undefined;
  const audio = rawAudio && (
    !options.readOnlyOnly || !options.taper ||
    isPreparedBeforeExamT2(rawAudio.mtimeMs, options.taper, options.now, options.timeZone)
  ) ? rawAudio : undefined;
  const pairKind = entries.length >= 2 ? validComparePair(entries[0]!, entries[1]!) : undefined;
  const canPractice = options.allowPractice && options.intent === 'practice' && canPracticeEntries(entries);

  if (options.readOnlyOnly) {
    if (sheet) modes.push('paper');
    if (audio) modes.push('audio');
    if (briefing) modes.push('transcript');
  } else {
    if (pairKind) modes.push('compare');
    if (mkxBlocks.length) modes.push('mkx');
    if (canPractice) modes.push('practice');
    if (sheet) modes.push('paper');
    if (audio) modes.push('audio');
    if (briefing) modes.push('transcript');
    modes.push('evidence', 'reminder');
  }
  return { modes, mkxBlocks, sheet, briefing, audio, pairKind };
}

export function examPermitsOfferingArtifact(options: {
  readonly taper: ExamTaperPolicy | null;
  readonly now: number;
  readonly timeZone: string;
  readonly intent: Offering['intent'];
  readonly target: FactId;
  readonly artifact: Offering['artifact'];
  readonly manual: boolean;
  readonly reviewCandidate?: PlanCandidate;
  readonly subscribedBeforeToday?: boolean;
}): boolean {
  const {
    taper, now, timeZone, intent, target, artifact, manual, reviewCandidate, subscribedBeforeToday,
  } = options;
  if (!taper) return true;
  const today = localDay(new Date(now).toISOString(), timeZone);
  if (!today || taper.stage === 'exam_day') return false;
  const days = dayDistance(today, taper.date);
  if (days === 3 && taper.stage === 'steady') {
    if (intent !== 'practice') return true;
    return reviewCandidate?.open?.id === target && permitsExamTaperSuggestion(taper, reviewCandidate);
  }
  if (intent === 'practice' || !isPreparedBeforeExamT2(artifact.preparedAt, taper, now, timeZone)) {
    return false;
  }
  const readOnly = [artifact.primary, artifact.fallback].every(r =>
    !r || (READ_ONLY_MODES.includes(r.kind) && r.actions.every(a => READ_ONLY_ACTIONS.includes(a.kind))),
  );
  if (!readOnly) return false;
  if (days === 2 && taper.stage === 'steady') return true;
  return days === 1 && taper.stage === 'quiet' && manual && subscribedBeforeToday === true;
}

export async function verifyOfferingArtifactIntegrity(
  tx: ReadTransaction,
  value: Offering,
  rows: readonly {
    readonly id: FactId; readonly type: string; readonly currentRev: number;
    readonly accessEpoch: string; readonly purpose: readonly string[]; readonly data: unknown;
  }[],
  options: {
    readonly now: number;
    readonly timeZone: string;
    readonly taper?: ExamTaperPolicy | null;
    readonly probeAudio?: AudioReadinessProbe;
    readonly skipAudioProbe?: boolean;
    readonly maySend?: ExternalSourceRecipient;
    readonly held?: ReadonlySet<string>;
  },
): Promise<boolean> {
  const byId = new Map(rows.map(r => [r.id, r]));
  const holdRead = options.held ? undefined : bindFactMemoryHolds({}, tx);
  const maySend = options.maySend ?? (() => true);
  const refIds = new Set<FactId>([
    value.target,
    ...value.artifact.primary.refs,
    ...(value.artifact.fallback?.refs ?? []),
  ]);
  const projected = new Map<FactId, ProjectedOfferingFact>();
  const sourceSnaps: FactSnapshot[] = [];
  for (const row of rows) {
    if (options.held ? options.held.has(row.id) : await isFactMemoryHeld(holdRead, row.id)) return false;
    const snap: FactSnapshot = {
      ref: { learner: tx.learner, id: row.id, rev: row.currentRev as Revision },
      type: row.type,
      purpose: row.purpose,
      accessEpoch: row.accessEpoch as FactSnapshot['accessEpoch'],
      value: row.data as FactSnapshot['value'],
    };
    if (isRestrictedOfferingFact(snap, options.now) || !snap.purpose.includes('teaching') || !maySend(snap)) {
      return false;
    }
    sourceSnaps.push(snap);
    if (!refIds.has(row.id)) continue;
    const item = await readAvailable(() =>
      projectVerifiedFact(tx, snap, 'teaching', maySend, undefined, options.now, options.held),
    );
    if (!item) return false;
    projected.set(row.id, item);
  }
  for (const id of refIds) {
    if (!projected.has(id)) return false;
  }

  const day = localDay(new Date(options.now).toISOString(), options.timeZone);
  if (!day) return false;
  const days = options.taper ? dayDistance(day, options.taper.date) : null;
  const readOnlyExamWindow = Boolean(options.taper && (days === 2 || days === 1));
  if (
    readOnlyExamWindow && options.taper &&
    !isPreparedBeforeExamT2(latestWitnessPreparedAt(sourceSnaps), options.taper, options.now, options.timeZone)
  ) return false;

  const checkRendition = async (r: Offering['artifact']['primary']): Promise<boolean> => {
    const entries = r.refs.map(id => projected.get(id)).filter((e): e is ProjectedOfferingFact => Boolean(e));
    if (entries.length !== r.refs.length) return false;
    for (const action of r.actions) {
      const target = projected.get(action.ref);
      if (action.kind === 'classroom' && target?.role !== 'classroom') return false;
      if (
        action.kind === 'practice' &&
        (value.intent !== 'practice' || r.kind !== 'practice' || !target || !isPracticeEligibleEntry(target))
      ) return false;
    }
    if (r.kind === 'mkx') return entries.some(e => e.mkxBlocks.length > 0);
    if (r.kind === 'compare') {
      if (entries.length < 2) return false;
      return Boolean(validComparePair(entries[0]!, entries[1]!));
    }
    if (r.kind === 'practice') {
      return value.intent === 'practice' && canPracticeEntries(entries);
    }
    if (r.kind === 'paper') return Boolean(buildOfferingPocketSheet(day, entries));
    if (r.kind === 'transcript') return Boolean(buildOfferingBriefing(day, options.now, options.timeZone, entries));
    if (r.kind === 'audio') {
      const briefing = buildOfferingBriefing(day, options.now, options.timeZone, entries);
      if (!briefing) return false;
      if (options.skipAudioProbe) return true;
      const probed = await checkOfferingAudioReady(briefing, tx.learner, options.probeAudio);
      if (!probed) return false;
      if (readOnlyExamWindow && options.taper) {
        return isPreparedBeforeExamT2(probed.mtimeMs, options.taper, options.now, options.timeZone);
      }
      return true;
    }
    return entries.every(e => byId.has(e.ref));
  };

  if (!(await checkRendition(value.artifact.primary))) return false;
  if (value.artifact.fallback && !(await checkRendition(value.artifact.fallback))) return false;
  return true;
}
