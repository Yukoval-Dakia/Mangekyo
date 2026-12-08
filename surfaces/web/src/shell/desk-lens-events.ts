export type DeskLensSlot = 'companion' | 'reference' | 'backtrace';

export type BacktraceLensPayload = {
  title: string;
  conceptId?: string | undefined;
  conceptTitle?: string | undefined;
  prompt?: string | undefined;
  summary?: string | undefined;
  paperId?: string | undefined;
  itemId?: string | undefined;
  attemptId?: string | undefined;
  mistakeSummary?: string | undefined;
  anchorText?: string | undefined;
};

export type SpoilerShieldState = {
  active: boolean;
  label?: string | undefined;
  reason?: string | undefined;
};

export const OPEN_DESK_LENS_EVENT = 'mangekyo:open-desk-lens';
export const UPDATE_SPOILER_SHIELD_EVENT = 'mangekyo:spoiler-shield';
export const OPEN_PEN_SCRATCH_EVENT = 'mangekyo:open-pen-scratch';
export const PEN_SCRATCH_STATE_EVENT = 'mangekyo:pen-scratch-state';

export function openDeskLens(slot: DeskLensSlot, backtrace?: BacktraceLensPayload) {
  window.dispatchEvent(new CustomEvent<{ slot: DeskLensSlot; backtrace?: BacktraceLensPayload | undefined }>(
    OPEN_DESK_LENS_EVENT, { detail: { slot, ...(backtrace ? { backtrace } : {}) } },
  ));
}

export function setDeskLensSpoilerShield(state: SpoilerShieldState) {
  window.dispatchEvent(new CustomEvent<SpoilerShieldState>(UPDATE_SPOILER_SHIELD_EVENT, { detail: state }));
}

export function togglePenScratchLayer(open?: boolean) {
  window.dispatchEvent(new CustomEvent<{ open?: boolean | undefined }>(
    OPEN_PEN_SCRATCH_EVENT, { detail: { ...(open === undefined ? {} : { open }) } },
  ));
}

export function notifyPenScratchState(open: boolean) {
  window.dispatchEvent(new CustomEvent<{ open: boolean }>(PEN_SCRATCH_STATE_EVENT, { detail: { open } }));
}
