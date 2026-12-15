import { observedDeletionWatermark, validWatermark } from './deletion-watermark';

export type NoteDraft = { title: string; markdown: string; sourceId: string; base: number };
export type NoteDrafts = { active: NoteDraft | null; kept: readonly NoteDraft[] };

export function sameContent(a: NoteDraft, b: NoteDraft) {
  return a.title === b.title && a.markdown === b.markdown && a.sourceId === b.sourceId;
}

export function keepDraft(kept: readonly NoteDraft[], draft: NoteDraft | null) {
  if (!draft || kept.some(item => item.base === draft.base && sameContent(item, draft))) return kept;
  return [draft, ...kept];
}

function isDraft(value: unknown): value is NoteDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as Partial<NoteDraft>;
  return typeof draft.title === 'string' && typeof draft.markdown === 'string'
    && typeof draft.sourceId === 'string' && Number.isSafeInteger(draft.base);
}

// Keep the editor and its recoverable copies in one atomic, tab-local record.
// Never replace a snapshot we could not read or that another editor has changed.
export function openNoteDrafts(key: string) {
  const watermark = observedDeletionWatermark();
  let previous: string | null | undefined;
  function read(): NoteDrafts {
    const empty = { active: null, kept: [] };
    try {
      const raw = sessionStorage.getItem(key);
      const value = JSON.parse(raw ?? 'null');
      if (value === null) {
        previous = raw;
        return empty;
      }
      if ((value.watermark ?? '0') !== watermark) {
        sessionStorage.removeItem(key);
        previous = null;
        return empty;
      }
      if (isDraft(value)) {
        previous = raw;
        return { active: value, kept: [] };
      }
      if ((value.active === null || isDraft(value.active)) && Array.isArray(value.kept) && value.kept.every(isDraft)) {
        previous = raw;
        return { active: value.active, kept: value.kept };
      }
    } catch { /* Leave unreadable drafts untouched. */ }
    return empty;
  }

  function current() {
    return validWatermark(watermark) && watermark === observedDeletionWatermark();
  }

  function write({ active, kept }: NoteDrafts) {
    try {
      if (!current() || previous === undefined || sessionStorage.getItem(key) !== previous) return false;
      const next = active || kept.length ? JSON.stringify({ active, kept, watermark }) : null;
      if (next === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, next);
      if (sessionStorage.getItem(key) !== next) return false;
      previous = next;
      return true;
    } catch {
      return false;
    }
  }

  return { initial: read(), current, write };
}
