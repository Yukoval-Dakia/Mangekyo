import type { MkxSlot } from '@mangekyo/contracts/presentation';
import { remember, remembered } from '../api';
import { bindDeletionWatermark, observedDeletionWatermark } from '../deletion-watermark';
import { enqueue, type OutboxReplayEvent } from '../offline-queue';
import { subscribeQueueChanged } from '../offline/client-store.ts';
import { isRecord, parseStructuredBankAnswerRows } from '../shared/safe-values.ts';
import type { ItemPacing } from '../workbook-pacing';
import { forgetSubmission, freezeSubmission, readFrozenSubmission, samePaperFocus } from '../workbook-submission';
import { ApiError, deletedSubmission, isNotFound, submitAttempt, type SubmitAttemptBody } from './api.ts';
import type {
  Confidence, FocusedQuestion, PendingAttachment, PreSubmitPitfall, QuestionAttachmentsPayload,
  WorkbookV2Attempt, WorkbookV2Detail,
} from './types';

export type ItemState = { answer: string; confidence: Confidence | null; scratch?: string };
export type ItemTiming = { ms: number; skipped?: boolean; returned?: boolean };
export type SittingDraft = {
  requestId: string; revision: number | null; items: Record<string, ItemState>;
  focusIds: string[]; flaggedIds: string[]; currentId: string | null; frozen: boolean;
  hadAttachments?: boolean; consentedIds?: string[]; assessmentExcludedIds?: string[];
  timing?: Record<string, ItemTiming>;
};
export type BankSchemaSlot = MkxSlot;

export const filterFocused = <T extends { id: string }>(list: readonly T[], ids?: readonly string[]) =>
  ids?.length ? list.filter(q => ids.includes(q.id)) : list;

export function focusedPitfalls(rows: readonly PreSubmitPitfall[], ids?: readonly string[]) {
  if (!ids?.length) return rows;
  return rows.flatMap(row => {
    if (!row.anchors.length) return [row];
    const anchors = row.anchors.filter(a => ids.includes(a.itemId));
    return anchors.length ? [{ ...row, anchors }] : [];
  });
}

function matchesSitting(draft: SittingDraft, receipt: {
  requestId: string; paperRev?: number; focusIds?: readonly string[];
}) {
  return receipt.requestId === draft.requestId &&
    (!draft.focusIds.length || receipt.paperRev === draft.revision) &&
    samePaperFocus(draft.focusIds.length ? draft.focusIds : undefined, receipt.focusIds);
}

export function subscribeSittingReplay(
  paperId: string, draft: SittingDraft, accept: (paper: WorkbookV2Detail, attempt: WorkbookV2Attempt) => void,
) {
  return subscribeQueueChanged(detail => {
    const ev = detail as Partial<OutboxReplayEvent> | null;
    if (ev?.kind !== 'replayed' || ev.commandKind !== 'paper' || ev.paperId !== paperId ||
        ev.requestId !== draft.requestId) return;
    const next = ev.receipt as unknown as WorkbookV2Detail | undefined;
    if (next?.id !== paperId || !Array.isArray(next.attempts)) return;
    const attempt = next.attempts.find(a => matchesSitting(draft, a));
    if (attempt) accept(next, attempt);
  });
}

function isAnswerKind(kind: unknown): kind is MkxSlot['fields'][number]['kind'] {
  return kind === 'numeric' || kind === 'text' || kind === 'structured' || kind === 'trace' || kind === 'attachment';
}

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;
const MAX_DURATION_MS = 86_400_000;
export const emptyItem = (): ItemState => ({ answer: '', confidence: null });
const draftKey = (paperId: string) => `workbook-v2:${paperId}:draft`;
export const draftStorageKey = (paperId: string) => 'mangekyo:' + draftKey(paperId);
export const draftRaw = (paperId: string) => remembered(draftKey(paperId));

export function sameGeneration(id: string) {
  try { return bindDeletionWatermark(id) === observedDeletionWatermark(); } catch { return false; }
}

export function readDraft(raw: string | null, paper: WorkbookV2Detail): SittingDraft | null {
  if (!raw) return null;
  try {
    const ids = new Set(paper.questions.map(q => q.id));
    const draft = JSON.parse(raw) as SittingDraft;
    if (
      !isRecord(draft) || typeof draft.requestId !== 'string' || !REQUEST_ID_RE.test(draft.requestId) ||
      draft.revision !== (paper.revision ?? null) || !sameGeneration(draft.requestId) ||
      typeof draft.frozen !== 'boolean' ||
      (draft.hadAttachments !== undefined && typeof draft.hadAttachments !== 'boolean') ||
      !Array.isArray(draft.focusIds) || !Array.isArray(draft.flaggedIds) ||
      new Set(draft.focusIds).size !== draft.focusIds.length ||
      (draft.focusIds.length && (paper.sealedPractice || !paper.revision)) ||
      (draft.consentedIds !== undefined && (!Array.isArray(draft.consentedIds) || draft.consentedIds.some(id => !ids.has(id)))) ||
      !isRecord(draft.items) || !draft.focusIds.every(id => ids.has(id)) || !draft.flaggedIds.every(id => ids.has(id)) ||
      (draft.currentId !== null && !ids.has(draft.currentId))
    ) return null;
    for (const [id, v] of Object.entries(draft.items)) {
      if (
        !ids.has(id) || !isRecord(v) || typeof v.answer !== 'string' ||
        (v.scratch !== undefined && typeof v.scratch !== 'string') ||
        (v.confidence !== null && ![1, 2, 3, 4, 5].includes(v.confidence as number))
      ) return null;
    }
    if (draft.timing !== undefined) {
      if (!isRecord(draft.timing)) return null;
      for (const [id, entry] of Object.entries(draft.timing)) {
        if (!ids.has(id) || !isRecord(entry) || typeof entry.ms !== 'number' || !Number.isFinite(entry.ms) || entry.ms < 0) return null;
      }
    }
    return draft;
  } catch { return null; }
}

export function assessmentConsentFor(requiresConsent: readonly string[], consented: ReadonlySet<string>): string[] | undefined {
  const ids = requiresConsent.filter(id => consented.has(id));
  return ids.length ? ids : undefined;
}

export function priorScratch(paperId: string, itemId: string) {
  if (observedDeletionWatermark() !== '0') return '';
  try { return localStorage.getItem(`wbv2-scratch:${paperId}:${itemId}`) ?? ''; } catch { return ''; }
}

export function writeDraft(paperId: string, expected: string | null, value: SittingDraft) {
  if (draftRaw(paperId) !== expected) throw new Error('另一窗口已更新作答。请重新打开试卷。');
  if (!sameGeneration(value.requestId)) throw new Error('删除状态已变化，请重新打开试卷。');
  const next = JSON.stringify(value);
  remember(draftKey(paperId), next);
  if (draftRaw(paperId) !== next) throw new Error('无法保存草稿，请检查浏览器存储。');
  return next;
}

export function retireDraft(paperId: string, raw: string, knownId?: string) {
  if (draftRaw(paperId) === raw) remember(draftKey(paperId), null);
  let requestId = knownId;
  if (!requestId) {
    try {
      const value = JSON.parse(raw)?.requestId;
      if (typeof value === 'string' && REQUEST_ID_RE.test(value)) requestId = value;
    } catch { /* A malformed local draft carries no recoverable identity. */ }
  }
  if (requestId) void forgetSubmission(paperId, requestId).catch(() => {});
}

export function extractBankSchemaSlots(responseSchema: unknown): {
  readonly rootSchemaVersion?: string; readonly slots: readonly BankSchemaSlot[];
} {
  const rawSlots = Array.isArray(responseSchema)
    ? responseSchema
    : isRecord(responseSchema) ? (Array.isArray(responseSchema.slots) ? responseSchema.slots : [responseSchema]) : [];
  const slots: BankSchemaSlot[] = [];
  for (const entry of rawSlots) {
    if (!isRecord(entry) || typeof entry.slotId !== 'string' || !entry.slotId || !Array.isArray(entry.fields)) continue;
    const fields = entry.fields.flatMap(f =>
      isRecord(f) && typeof f.path === 'string' && isAnswerKind(f.kind)
        ? [{ path: f.path, kind: f.kind, ...(f.hostTextFallback === true && { hostTextFallback: true }) }] : [],
    );
    if (fields.length) {
      const schemaVersion = typeof entry.schemaVersion === 'string' ? entry.schemaVersion : undefined;
      slots.push({ slotId: entry.slotId, ...(schemaVersion ? { schemaVersion } : {}), fields });
    }
  }
  const rootSchemaVersion = isRecord(responseSchema) && typeof responseSchema.schemaVersion === 'string'
    ? responseSchema.schemaVersion : undefined;
  return { ...(rootSchemaVersion ? { rootSchemaVersion } : {}), slots };
}

export function replaceBankAnswerRow(existingRaw: string, slotId: string, path: string, value: Record<string, unknown> | null): string {
  const kept = (parseStructuredBankAnswerRows(existingRaw, true) ?? []).filter(r => r.slotId !== slotId || r.path !== path);
  if (value) kept.push({ slotId, path, value });
  return kept.length ? JSON.stringify(kept) : '';
}

export function findIncompleteNumericIndex(questions: readonly FocusedQuestion[], items: Record<string, ItemState>): number {
  return questions.findIndex(q => q.kind === 'bank' &&
    parseStructuredBankAnswerRows(items[q.id]?.answer ?? '')?.some(({ value }) =>
      value.kind === 'numeric' && typeof value.value === 'string' &&
      /(?:[eE]|\^)\s*\{?\s*[+\-−]?\s*$/.test(value.value.normalize('NFKC'))));
}

export function cloneTiming(timing: Readonly<Record<string, ItemTiming>>): Record<string, ItemTiming> {
  return Object.fromEntries(Object.entries(timing).map(([id, entry]) => [id, { ...entry }]));
}

export function sameTiming(
  a: Readonly<Record<string, ItemTiming>> | undefined, b: Readonly<Record<string, ItemTiming>>,
): boolean {
  const bKeys = Object.keys(b);
  if ((a ? Object.keys(a).length : 0) !== bKeys.length) return false;
  return bKeys.every(id => {
    const left = a?.[id];
    const right = b[id];
    return Boolean(left && right && left.ms === right.ms &&
      Boolean(left.skipped) === Boolean(right.skipped) && Boolean(left.returned) === Boolean(right.returned));
  });
}

export function resolveTimingDraftUpdate(
  paperId: string, pending: SittingDraft | null, current: SittingDraft | null, expectedRaw: string | null,
  timing: Readonly<Record<string, ItemTiming>>, locked: boolean,
): { action: 'noop' } | { action: 'conflict' } | { action: 'write'; next: SittingDraft } {
  const base = pending ?? current;
  if (!base || base.frozen || locked || !sameGeneration(base.requestId)) return { action: 'noop' };
  const snapshot = cloneTiming(timing);
  const hasTiming = Object.keys(snapshot).length > 0;
  if (!pending && !(hasTiming && !sameTiming(base.timing, snapshot))) return { action: 'noop' };
  if (draftRaw(paperId) !== expectedRaw) return { action: 'conflict' };
  return { action: 'write', next: hasTiming ? { ...base, timing: snapshot } : base };
}

export function buildAttemptTiming(
  paper: WorkbookV2Detail, active: SittingDraft, liveTiming?: Readonly<Record<string, ItemTiming>>,
): { effectiveDurationMs?: number; pacing?: ItemPacing } {
  const source = liveTiming ?? active.timing ?? {};
  const canPace = paper.sealedPractice !== true && paper.revision !== undefined && paper.questions.length > 0;
  const questions = filterFocused(paper.questions, active.focusIds);
  const items = questions.map(q => {
    const entry = source[q.id];
    const skipped = Boolean(entry?.skipped);
    return {
      questionId: q.id, skipped, returned: skipped && Boolean(entry?.returned),
      effectiveDurationMs: Math.min(MAX_DURATION_MS, Math.max(0, Math.round(entry?.ms ?? 0))),
    };
  });
  const total = items.reduce((sum, item) => sum + item.effectiveDurationMs, 0);
  const hasSkipped = items.some(item => item.skipped);
  const cappedTotal = Math.min(MAX_DURATION_MS, total);
  if (canPace && (cappedTotal > 0 || hasSkipped)) {
    if (total > MAX_DURATION_MS) {
      const scale = MAX_DURATION_MS / total;
      for (const item of items) item.effectiveDurationMs = Math.floor(item.effectiveDurationMs * scale);
    }
    const finalSum = items.reduce((sum, item) => sum + item.effectiveDurationMs, 0);
    return { effectiveDurationMs: Math.max(finalSum, cappedTotal), pacing: { version: 1, items } };
  }
  return cappedTotal >= 1 ? { effectiveDurationMs: cappedTotal } : {};
}

export function buildSubmissionBody(
  paper: WorkbookV2Detail, questions: readonly FocusedQuestion[], active: SittingDraft,
  itemsByQuestion: Record<string, readonly PendingAttachment[]>, checkSnapshot: ReadonlyMap<string, string> | null,
  consentedIds: readonly string[], liveTiming?: Readonly<Record<string, ItemTiming>>,
) {
  const answers: Record<string, string | null> = {};
  const confidence: Record<string, number> = {};
  const questionAttachments: QuestionAttachmentsPayload = {};
  for (const q of questions) {
    const item = active.items[q.id];
    const raw = item?.answer ?? '';
    answers[q.id] = raw.trim() ? (q.kind === 'bank' || q.kind === 'rubric' ? raw.replace(/\s+$/, '') : raw.trim()) : null;
    if (item?.confidence) confidence[q.id] = item.confidence;
    const done = (itemsByQuestion[q.id] ?? [])
      .flatMap(entry => (entry.state.phase === 'done' ? [{ originalId: entry.state.originalId, rev: entry.state.rev }] : []));
    if (done.length) questionAttachments[q.id] = done;
  }
  const requiresConsent = questions.filter(q =>
    q.kind === 'rubric' || (q.kind === 'bank' && q.requiresAssessmentConsent === true)).map(q => q.id);
  const preSubmitRevisions = checkSnapshot && paper.revision !== undefined
    ? questions.flatMap(q => {
        const orig = checkSnapshot.get(q.id);
        return orig !== undefined && orig.trim() !== (active.items[q.id]?.answer ?? '').trim()
          ? [{ draftRequestId: active.requestId, paperRev: paper.revision as number, itemId: q.id, originalAnswer: orig || null }] : [];
      })
    : [];
  const assessmentConsent = assessmentConsentFor(requiresConsent, new Set(consentedIds));
  const focusIds = active.focusIds.length ? active.focusIds : undefined;
  if (focusIds && (paper.sealedPractice || !paper.revision || active.revision !== paper.revision ||
      !samePaperFocus(focusIds, questions.map(q => q.id)))) throw new Error('重做题位已变化，请重新打开试卷。');
  return {
    requestId: active.requestId, answers,
    ...(focusIds && { focusIds }),
    ...(Object.keys(confidence).length ? { confidence } : {}),
    ...(Object.keys(questionAttachments).length ? { questionAttachments } : {}),
    ...(paper.sealedPractice !== true && paper.revision !== undefined ? { paperRev: paper.revision } : {}),
    ...buildAttemptTiming(paper, active, liveTiming),
    ...(preSubmitRevisions.length ? { preSubmitRevisions } : {}),
    ...(requiresConsent.length ? { assessmentConsent: assessmentConsent ?? [] } : {}),
  };
}

export async function recoverPaperDraft(
  paperId: string, paper: WorkbookV2Detail, deletionGeneration: string, isActive: () => boolean,
): Promise<{
  recoverable: SittingDraft | null; expectedRaw: string | null;
  receivedAttempt: NonNullable<WorkbookV2Detail['attempts']>[number] | undefined; invalidNotice: boolean;
}> {
  const raw = draftRaw(paperId);
  const stored = readDraft(raw, paper);
  const receivedAttempt = paper.attempts?.find(a => a.requestId === stored?.requestId);
  if (stored && receivedAttempt && !matchesSitting(stored, receivedAttempt))
    throw new Error('交卷回执与本次选题范围不一致。');
  let recoverable = stored && !receivedAttempt ? stored : null;
  let expectedRaw = raw;
  let invalidNotice = false;
  if (recoverable?.frozen) {
    const id = recoverable.requestId;
    const isCurrent = () => isActive() && draftRaw(paperId) === raw && sameGeneration(id);
    const body = await readFrozenSubmission(paperId, id, isCurrent);
    if (!isActive()) return { recoverable: null, expectedRaw, receivedAttempt, invalidNotice };
    if (!isCurrent()) throw new Error('草稿或删除状态已变化。');
    if (body && (!matchesSitting(recoverable, body) || body.deletionWatermark !== deletionGeneration))
      throw new Error('无法核对原交卷请求。');
    if (!body) {
      recoverable = { ...recoverable, frozen: false };
      expectedRaw = writeDraft(paperId, raw, recoverable);
    }
  } else if (raw && (!stored || receivedAttempt)) {
    retireDraft(paperId, raw, stored?.requestId);
    expectedRaw = draftRaw(paperId);
    if (!stored) invalidNotice = true;
  }
  return { recoverable, expectedRaw, receivedAttempt, invalidNotice };
}

export type SubmitDispatchResult =
  | { kind: 'ok'; paper: WorkbookV2Detail; attempt: WorkbookV2Attempt }
  | { kind: 'stale' } | { kind: 'deleted' } | { kind: 'unfreeze'; message: string }
  | { kind: 'queued' } | { kind: 'error'; message: string; cause?: unknown };

export async function dispatchFrozenAttempt(args: {
  settleDisplays: () => Promise<void[]>;
  paperId: string; paper: WorkbookV2Detail; questions: readonly FocusedQuestion[]; active: SittingDraft;
  itemsByQuestion: Readonly<Record<string, readonly PendingAttachment[]>>; checkSnapshot: ReadonlyMap<string, string> | null;
  consentedIds: readonly string[]; frozenRaw: string | null; isCurrentSitting: () => boolean;
  liveTiming?: Readonly<Record<string, ItemTiming>>;
  assessmentDestination?: SubmitAttemptBody['assessmentDestination'];
}): Promise<SubmitDispatchResult> {
  const { paperId, paper, questions, active, itemsByQuestion, checkSnapshot, consentedIds, frozenRaw, isCurrentSitting, liveTiming } = args;
  let immutablePayload: Awaited<ReturnType<typeof freezeSubmission>> | undefined;
  try {
    const body = buildSubmissionBody(paper, questions, active, itemsByQuestion, checkSnapshot, consentedIds, liveTiming);
    const immutable = active.frozen
      ? await readFrozenSubmission(paperId, active.requestId, isCurrentSitting)
      : await freezeSubmission(paperId, active.requestId, isCurrentSitting, () => ({
          ...body, ...(args.assessmentDestination && { assessmentDestination: args.assessmentDestination }),
          deletionWatermark: bindDeletionWatermark(active.requestId),
        }));
    if (!immutable || !isCurrentSitting() || !matchesSitting(active, immutable))
      throw new Error('无法核对原交卷请求，请重新打开试卷。');
    immutablePayload = immutable;
    await args.settleDisplays();
    if (!isCurrentSitting()) throw new Error('无法核对原交卷请求，请重新打开试卷。');
    const next = await submitAttempt(paperId, immutable);
    const received = next?.attempts?.find(a => matchesSitting(active, a));
    if (!received || next.id !== paperId ||
        (immutable.paperRev !== undefined && received.paperRev !== immutable.paperRev)) {
      throw new Error('还不能确认交卷是否成功，可以重试。');
    }
    const stillCurrent = isCurrentSitting();
    if (frozenRaw) retireDraft(paperId, frozenRaw, active.requestId);
    return stillCurrent ? { kind: 'ok', paper: next, attempt: received } : { kind: 'stale' };
  } catch (caught: unknown) {
    if (!isCurrentSitting()) return { kind: 'stale' };
    if (isNotFound(caught)) return { kind: 'error', message: '当前试卷无法接收作答，请重新打开试卷。' };
    if (deletedSubmission(caught)) return { kind: 'deleted' };
    if (caught instanceof ApiError && caught.status === 400 && frozenRaw) return { kind: 'unfreeze', message: caught.message };
    if ((!navigator.onLine || !(caught instanceof ApiError)) && immutablePayload) {
      try {
        await enqueue({ kind: 'paper', id: active.requestId, paperId, submission: immutablePayload });
        return isCurrentSitting() ? { kind: 'queued' } : { kind: 'stale' };
      } catch {
        return isCurrentSitting() ? { kind: 'error', message: '交卷失败，请重试。', cause: caught } : { kind: 'stale' };
      }
    }
    return { kind: 'error', message: '交卷失败，请重试。', cause: caught };
  }
}
