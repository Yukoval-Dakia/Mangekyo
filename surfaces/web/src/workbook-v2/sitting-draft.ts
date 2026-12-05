import { remember, remembered } from '../api';
import { bindDeletionWatermark, observedDeletionWatermark } from '../deletion-watermark';
import { forgetSubmission } from '../workbook-submission';
import type { Confidence, WorkbookV2Detail } from './types';

export type ItemState = { answer: string; confidence: Confidence | null; scratch?: string };
export type SittingDraft = {
  requestId: string;
  revision: number | null;
  items: Record<string, ItemState>;
  focusIds: string[];
  flaggedIds: string[];
  currentId: string | null;
  frozen: boolean;
  hadAttachments?: boolean;
  consentedIds?: string[];
};

export const emptyItem = (): ItemState => ({ answer: '', confidence: null });
const draftKey = (paperId: string) => `workbook-v2:${paperId}:draft`;
export const draftStorageKey = (paperId: string) => 'mangekyo:' + draftKey(paperId);
export const draftRaw = (paperId: string) => remembered(draftKey(paperId));

export function sameGeneration(id: string) {
  try { return bindDeletionWatermark(id) === observedDeletionWatermark(); }
  catch { return false; }
}

export function readDraft(raw: string | null, paper: WorkbookV2Detail): SittingDraft | null {
  if (!raw) return null;
  try {
    const ids = new Set(paper.questions.map(question => question.id));
    const draft = JSON.parse(raw) as SittingDraft;
    if (!draft || typeof draft.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(draft.requestId) ||
        draft.revision !== (paper.revision ?? null) || !sameGeneration(draft.requestId) ||
        typeof draft.frozen !== 'boolean' ||
        (draft.hadAttachments !== undefined && typeof draft.hadAttachments !== 'boolean') ||
        !Array.isArray(draft.focusIds) || !Array.isArray(draft.flaggedIds) ||
        (draft.consentedIds !== undefined && (!Array.isArray(draft.consentedIds) || draft.consentedIds.some(id => !ids.has(id)))) ||
        !draft.items || typeof draft.items !== 'object' || Array.isArray(draft.items)) return null;
    if (!draft.focusIds.every(id => ids.has(id)) || !draft.flaggedIds.every(id => ids.has(id)) ||
        (draft.currentId !== null && !ids.has(draft.currentId))) return null;
    for (const [id, value] of Object.entries(draft.items)) {
      if (!ids.has(id) || !value || typeof value.answer !== 'string' ||
          (value.scratch !== undefined && typeof value.scratch !== 'string') ||
          (value.confidence !== null && ![1, 2, 3, 4, 5].includes(value.confidence))) return null;
    }
    return draft;
  } catch { return null; }
}

export function assessmentConsentFor(
  requiresConsent: readonly string[], consented: ReadonlySet<string>,
): string[] | undefined {
  const ids = requiresConsent.filter(id => consented.has(id));
  return ids.length ? ids : undefined;
}

export function priorScratch(paperId: string, itemId: string) {
  if (observedDeletionWatermark() !== '0') return '';
  try { return localStorage.getItem(`wbv2-scratch:${paperId}:${itemId}`) ?? ''; }
  catch { return ''; }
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
      if (typeof value === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(value)) requestId = value;
    } catch { /* A malformed local draft carries no recoverable identity. */ }
  }
  if (requestId) void forgetSubmission(paperId, requestId).catch(() => {});
}
