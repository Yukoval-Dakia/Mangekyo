import type { CurrentObject } from '../current-record';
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
export type OpenDeskLensDetail = { readonly slot: DeskLensSlot; readonly backtrace?: BacktraceLensPayload | undefined; readonly scratchAsk?: ScratchAskPayload | undefined };
export type SpoilerShieldState = { active: boolean; label?: string | undefined; reason?: string | undefined };
export const OPEN_DESK_LENS_EVENT = 'mangekyo:open-desk-lens';
export const UPDATE_SPOILER_SHIELD_EVENT = 'mangekyo:spoiler-shield';
export const OPEN_PEN_SCRATCH_EVENT = 'mangekyo:open-pen-scratch';
export const PEN_SCRATCH_STATE_EVENT = 'mangekyo:pen-scratch-state';
const openDeskLensEvent = defineWindowEvent<OpenDeskLensDetail>(OPEN_DESK_LENS_EVENT);
const updateSpoilerShieldEvent = defineWindowEvent<SpoilerShieldState>(UPDATE_SPOILER_SHIELD_EVENT);
const openPenScratchEvent = defineWindowEvent<{ open?: boolean | undefined }>(OPEN_PEN_SCRATCH_EVENT);
const penScratchStateEvent = defineWindowEvent<{ open: boolean; writing: boolean }>(PEN_SCRATCH_STATE_EVENT);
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
export const consumePendingScratchAsk = pendingScratchSlot.consume;
export const clearPendingScratchAsk = pendingScratchSlot.clear;
export const consumePendingCompanionBacktrace = pendingBacktraceSlot.consume;
export const clearPendingCompanionBacktrace = pendingBacktraceSlot.clear;
export function openDeskLens(
  slot: DeskLensSlot,
  payload?: BacktraceLensPayload | { readonly backtrace?: BacktraceLensPayload | undefined; readonly scratchAsk?: ScratchAskPayload | undefined },
) {
  const wrapped = payload && ('scratchAsk' in payload || 'backtrace' in payload)
    ? (payload as { backtrace?: BacktraceLensPayload; scratchAsk?: ScratchAskPayload })
    : undefined;
  const detail: OpenDeskLensDetail = wrapped
    ? { slot, ...(wrapped.backtrace ? { backtrace: wrapped.backtrace } : {}), ...(wrapped.scratchAsk ? { scratchAsk: wrapped.scratchAsk } : {}) }
    : { slot, ...(payload ? { backtrace: payload as BacktraceLensPayload } : {}) };
  if (detail.scratchAsk) pendingScratchSlot.set(detail.scratchAsk);
  if (slot === 'companion' && detail.backtrace) pendingBacktraceSlot.set(detail.backtrace);
  openDeskLensEvent.dispatch(detail);
}
export const setDeskLensSpoilerShield = (state: SpoilerShieldState) =>
  updateSpoilerShieldEvent.dispatch(state);
export const togglePenScratchLayer = (open?: boolean) =>
  openPenScratchEvent.dispatch({ ...(open === undefined ? {} : { open }) });
export const notifyPenScratchState = (open: boolean, writing = false) =>
  penScratchStateEvent.dispatch({ open, writing });
