import { AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT } from '../api';
import type { CurrentObject } from '../current-record';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import { defineWindowEvent } from '../ui/event-bus';

export type DeskLensSlot = 'companion' | 'reference' | 'backtrace';
export type TeachingAnchor =
  | { kind: 'page'; pageId: string; blockId: string; rev: number }
  | { kind: 'question'; paperId: string; itemId: string };
export type TextbookAsk = {
  kind: 'ink_ask' | 'voice_ask' | 'text_ask'; pageId: string; rev: number; accessEpoch: string; blockId: string;
};
export type MotifAnchor = { edgeId: string; day: string; pageId?: string | undefined };
export type SourceAsk = { id: string; materialRev: number; intakeRev?: number; start: number; quote: string };
export type BacktraceLensPayload = {
  sourceAsk?: SourceAsk;
  curiosity?: boolean;
  motif?: MotifAnchor;
  teachingAnchor?: TeachingAnchor | undefined;
  textbookAsk?: TextbookAsk;
  currentObject?: CurrentObject | undefined;
  title: string; conceptId?: string | undefined; conceptTitle?: string | undefined; prompt?: string | undefined;
  summary?: string | undefined; paperId?: string | undefined; itemId?: string | undefined; attemptId?: string | undefined;
  mistakeSummary?: string | undefined; anchorText?: string | undefined;
};
export type PendingCompanionDraft = {
  readonly title: string;
  readonly topic?: string | undefined;
  readonly draft: string;
  readonly direct?: boolean | undefined;
};
export type FocusCompanionComposerDetail = {
  readonly prompt?: string | undefined;
  readonly quote?: string | undefined;
  readonly quoteTitle?: string | undefined;
  readonly target?: 'page' | 'lens' | 'any' | undefined;
};
export type FocusClassroomCopilotDetail = {
  readonly prompt?: string | undefined;
  readonly quote?: string | undefined;
};
export type ScratchAskContext = {
  readonly textbookAsk?: TextbookAsk;
  readonly route: string; readonly title: string;
  readonly questionId?: string | undefined; readonly paperId?: string | undefined; readonly blockId?: string | undefined;
};
export type ScratchAskBounds = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
export type ScratchAskMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/svg+xml';
export type ScratchAskPayload = {
  readonly id: string; readonly imageDataUrl: string; readonly mimeType: ScratchAskMimeType;
  readonly cropMode: 'lasso' | 'ink'; readonly strokeCount: number; readonly bounds: ScratchAskBounds;
  readonly context: ScratchAskContext; readonly userBubble: string; readonly persisted: false;
};
type LensExtras = {
  readonly backtrace?: BacktraceLensPayload | undefined;
  readonly scratchAsk?: ScratchAskPayload | undefined;
  readonly margin?: ((element: HTMLDivElement | null) => void) | undefined;
};
export type OpenDeskLensDetail = LensExtras & { readonly slot: DeskLensSlot };
export type SpoilerShieldState = { active: boolean; label?: string | undefined; reason?: string | undefined };
export type ClassroomRoomIdentity = { readonly roomKey: string; readonly isPrint: boolean };
export type ClassroomCuriosityEligibility = { readonly roomKey: string; readonly allowed: boolean };
export const OPEN_DESK_LENS_EVENT = 'mangekyo:open-desk-lens';
export const FOCUS_COMPANION_COMPOSER_EVENT = 'mangekyo:focus-companion-composer';
export const FOCUS_CLASSROOM_COPILOT_EVENT = 'mangekyo:focus-classroom-copilot';
export const UPDATE_SPOILER_SHIELD_EVENT = 'mangekyo:spoiler-shield';
export const OPEN_PEN_SCRATCH_EVENT = 'mangekyo:open-pen-scratch';
export const PEN_SCRATCH_STATE_EVENT = 'mangekyo:pen-scratch-state';
export const CLASSROOM_CURIOSITY_STATE_EVENT = 'mangekyo:classroom-curiosity-state';
export const companionReferenceInvalidated = defineWindowEvent('mangekyo:companion-reference-invalidated');
const openDeskLensEvent = defineWindowEvent<OpenDeskLensDetail>(OPEN_DESK_LENS_EVENT);
const focusCompanionComposerEvent = defineWindowEvent<FocusCompanionComposerDetail>(FOCUS_COMPANION_COMPOSER_EVENT);
const focusClassroomCopilotEvent = defineWindowEvent<FocusClassroomCopilotDetail>(FOCUS_CLASSROOM_COPILOT_EVENT);
const updateSpoilerShieldEvent = defineWindowEvent<SpoilerShieldState>(UPDATE_SPOILER_SHIELD_EVENT);
const openPenScratchEvent = defineWindowEvent<{ open?: boolean | undefined }>(OPEN_PEN_SCRATCH_EVENT);
const penScratchStateEvent = defineWindowEvent<{ open: boolean; writing: boolean }>(PEN_SCRATCH_STATE_EVENT);
const classroomCuriosityEvent = defineWindowEvent<ClassroomCuriosityEligibility | null>(
  CLASSROOM_CURIOSITY_STATE_EVENT,
);
const CLASSROOM_ID_PATH_RE = /^\/classroom\/([0-9A-HJKMNP-TV-Z]{26})(\/print)?(?:\/|$)/;
export function classroomRoomIdentity(route: string): ClassroomRoomIdentity | null {
  const noHash = route.split('#')[0] ?? route;
  const qIndex = noHash.indexOf('?');
  const path = qIndex >= 0 ? noHash.slice(0, qIndex) : noHash;
  const search = qIndex >= 0 ? noHash.slice(qIndex + 1) : '';
  const idMatch = CLASSROOM_ID_PATH_RE.exec(path);
  if (idMatch) return { roomKey: idMatch[1]!, isPrint: Boolean(idMatch[2]) };
  if (path === '/classroom/session' || path.startsWith('/classroom/session/')) {
    const id = new URLSearchParams(search).get('id')?.trim() ?? '';
    return { roomKey: id || 'session:', isPrint: false };
  }
  if (path === '/classroom') {
    const session = new URLSearchParams(search).get('session')?.trim() ?? '';
    if (session) return { roomKey: `legacy:${session}`, isPrint: false };
  }
  return null;
}
function createPendingSlot<T>() {
  let value: T | null = null;
  return {
    set: (next: T) => { value = next; },
    consume: () => {
      const next = value;
      value = null;
      return next;
    },
    clear: () => { value = null; },
  };
}
const pendingScratchSlot = createPendingSlot<ScratchAskPayload>();
const pendingBacktraceSlot = createPendingSlot<BacktraceLensPayload>();
const pendingDraftSlot = createPendingSlot<PendingCompanionDraft>();
const pendingDirectDraftSlot = createPendingSlot<PendingCompanionDraft>();
let pendingDraftGuardWindow: Window | undefined;
function ensurePendingDraftGuards() {
  if (typeof window === 'undefined' || pendingDraftGuardWindow === window) return;
  pendingDraftGuardWindow = window;
  const clear = () => {
    pendingDraftSlot.clear();
    pendingDirectDraftSlot.clear();
  };
  subscribeDeletionWatermark(clear, true);
  window.addEventListener(AUTH_REQUIRED_EVENT, clear);
  window.addEventListener(AUTH_RESTORED_EVENT, clear);
}
ensurePendingDraftGuards();
let classroomCuriosityState: ClassroomCuriosityEligibility | null = null;
export function setClassroomCuriosityAllowed(roomKey: string, allowed: boolean | null) {
  if (allowed === null) {
    if (classroomCuriosityState?.roomKey !== roomKey) return;
    classroomCuriosityState = null;
  } else {
    classroomCuriosityState = { roomKey, allowed };
  }
  classroomCuriosityEvent.dispatch(classroomCuriosityState);
}
export function isClassroomCuriosityAllowed(roomKey: string): boolean | undefined {
  return classroomCuriosityState?.roomKey === roomKey ? classroomCuriosityState.allowed : undefined;
}
export const consumePendingScratchAsk = pendingScratchSlot.consume;
export const clearPendingScratchAsk = pendingScratchSlot.clear;
export const consumePendingCompanionBacktrace = pendingBacktraceSlot.consume;
export const clearPendingCompanionBacktrace = pendingBacktraceSlot.clear;
export function setPendingCompanionDraft(next: PendingCompanionDraft) {
  ensurePendingDraftGuards();
  if (next.direct) pendingDirectDraftSlot.set(next);
  else pendingDraftSlot.set(next);
}
export const consumePendingCompanionDraft = pendingDraftSlot.consume;
export const consumeDirectPendingCompanionDraft = pendingDirectDraftSlot.consume;
export function clearPendingCompanionDraft() {
  pendingDraftSlot.clear();
  pendingDirectDraftSlot.clear();
}
export function openDeskLens(slot: DeskLensSlot, payload?: BacktraceLensPayload | LensExtras) {
  const detail: OpenDeskLensDetail = payload && 'title' in payload ? { slot, backtrace: payload } : { slot, ...payload };
  if (detail.scratchAsk) pendingScratchSlot.set(detail.scratchAsk);
  if (slot === 'companion' && detail.backtrace) pendingBacktraceSlot.set(detail.backtrace);
  openDeskLensEvent.dispatch(detail);
}
export const focusCompanionComposer = (detail: FocusCompanionComposerDetail = {}) =>
  focusCompanionComposerEvent.dispatch(detail);
export const focusClassroomCopilot = (detail: FocusClassroomCopilotDetail = {}) =>
  focusClassroomCopilotEvent.dispatch(detail);
export const setDeskLensSpoilerShield = (state: SpoilerShieldState) =>
  updateSpoilerShieldEvent.dispatch(state);
export const togglePenScratchLayer = (open?: boolean) =>
  openPenScratchEvent.dispatch({ ...(open === undefined ? {} : { open }) });
export const notifyPenScratchState = (open: boolean, writing = false) =>
  penScratchStateEvent.dispatch({ open, writing });
