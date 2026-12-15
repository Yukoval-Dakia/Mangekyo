import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { latestKey, subscribeDeletionWatermark, validWatermark } from './deletion-watermark';

export type NoteDraft = { title: string; markdown: string; sourceId: string; base: number };
export type NoteDrafts = {
  active: NoteDraft | null;
  kept: readonly NoteDraft[];
  creation?: { request: string; digest: string } | undefined;
};

export function creationDigest({ base, title, markdown, sourceId }: NoteDraft) {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify([base, title, markdown, sourceId]))));
}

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

export const noteDraftPrefix = 'mangekyo:note-draft:';

function generation() {
  try { return localStorage.getItem(latestKey) ?? '0'; }
  catch { return null; }
}

// A deleted note may never mount again. Sweep every note slot, including new
// notes and material drafts, even when this tab is on a different page.
export function watchNoteDrafts() {
  function prune() {
    const current = generation();
    if (!validWatermark(current)) return;
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (!key?.startsWith(noteDraftPrefix)) continue;
        const raw = sessionStorage.getItem(key);
        if (!raw) continue;
        let saved = '0';
        try { saved = JSON.parse(raw)?.watermark ?? '0'; } catch { /* Legacy or unreadable. */ }
        if (saved !== current) sessionStorage.removeItem(key);
      }
    } catch { /* Each editor also checks its own generation before reading or writing. */ }
  }
  prune();
  window.addEventListener('pageshow', prune);
  const unsubscribe = subscribeDeletionWatermark(prune);
  return () => {
    window.removeEventListener('pageshow', prune);
    unsubscribe();
  };
}

// Keep the editor and its recoverable copies in one atomic, tab-local record.
// Never replace a snapshot we could not read or that another editor has changed.
export function openNoteDrafts(key: string) {
  const watermark = generation();
  let previous: string | null | undefined;
  function read(): NoteDrafts {
    const empty = { active: null, kept: [] };
    if (!validWatermark(watermark)) return empty;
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
        const drafts = { active: value.active, kept: value.kept };
        // Older records stored a request only for the unchanged active draft.
        const request = value.creation?.request ?? value.createRequest;
        if (typeof request !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request)) {
          return drafts;
        }
        const digest = value.creation ? value.creation.digest : value.active && creationDigest(value.active);
        return typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest)
          ? { ...drafts, creation: { request, digest } } : drafts;
      }
    } catch { /* Leave unreadable drafts untouched. */ }
    return empty;
  }

  function current() {
    return validWatermark(watermark) && watermark === generation();
  }

  function write({ active, kept, creation }: NoteDrafts) {
    try {
      if (!current() || previous === undefined || sessionStorage.getItem(key) !== previous) return false;
      const next = active || kept.length ? JSON.stringify({ active, kept, watermark, creation }) : null;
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
