import { factId, type FactId, type FactRevisionBasis, type Revision, type Tick } from '@mangekyo/kernel';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import goal from '@mangekyo/module-plan/facts/goal';
import organizerTask from '@mangekyo/module-plan/facts/organizer-task';
import { helpExposureType } from './help-exposure-values.ts';
import { materialType } from './library-values.ts';
import { organizerNoteType } from './organizer-note.ts';
import { ridingPracticeType } from './practice-values.ts';
import { ownWordsClaimType } from './takeaway-values.ts';
import { isPositiveRevision, optionalRecord } from './validation.ts';
import entry from '../facts/workspace-entry.ts';
import { turnResearchPurpose } from './turn-values.ts';
import { workbookCorrectionType } from './workbook-correction-values.ts';
import { workbookAttemptType, workbookPaperType } from './workbook-values.ts';

export { WorkspaceInputError } from './workspace-catalog.ts';
export const workspaceEntryType = entry.type;
export const workspaceEntry = entry.schema.parse;
export const saveWorkspaceEntryCommand = 'activity.saveWorkspaceEntry';
export const setWorkspaceTeachingCommand = 'activity.setWorkspaceTeaching';
export const workspaceQuestionBusRule = { type: workspaceEntryType, variant: 'question', kind: 'question' } as const;
export const workspaceEntryBusFallback = { type: workspaceEntryType, kind: 'note' } as const;

export type WorkspaceEntryBasis = FactRevisionBasis;
export type WorkspaceWitness = {
  readonly id: string; readonly rev: number; readonly epoch: string; readonly type: string;
  readonly mode?: 'pinned' | 'following'; readonly writeBasis?: true; readonly jitBasis?: true;
};
export type WorkspaceFactInput = {
  readonly kind: 'fact'; readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick;
  readonly mode: 'pinned' | 'following';
};
export const workspaceAttemptTypes = ['activity.studyRecord', ridingPracticeType, workbookAttemptType];
export const workspaceShareableTypes = [
  ...workspaceAttemptTypes, workbookPaperType, workbookCorrectionType, materialType, organizerNoteType, goal.type,
  organizerTask.type, workspaceEntryType, ownWordsClaimType, helpExposureType,
];
export const workspaceInput = (witness: WorkspaceWitness): WorkspaceFactInput => ({
  kind: 'fact', id: factId(witness.id), rev: witness.rev as Revision, accessEpoch: witness.epoch as Tick,
  mode: witness.mode ?? (witness.type === workspaceEntryType || witness.type === textbookPageType ? 'pinned' : 'following'),
});
export const workspaceProofKey = (witness: WorkspaceWitness) => `${witness.id}:${witness.rev}:${workspaceInput(witness).mode}`;

export function workspaceTeachingUse(value: unknown) {
  const input = optionalRecord(value);
  if (!input || typeof input.enabled !== 'boolean') return { ok: false as const, reason: 'settings' as const };
  const use = input.purpose === undefined ? 'teaching' : input.purpose;
  if (use !== 'teaching' && use !== turnResearchPurpose) return { ok: false as const, reason: 'purpose' as const };
  if (!isPositiveRevision(input.expectedRev)) return { ok: false as const, reason: 'revision' as const };
  return { ok: true as const, use: use as 'teaching' | typeof turnResearchPurpose, expectedRev: input.expectedRev, enabled: input.enabled };
}

export function validateWorkspaceTeachingRequest(input: {
  readonly row: { readonly id: string; readonly type: string; readonly rev: number; readonly purpose: unknown };
  readonly purposes: readonly string[]; readonly allowedType: boolean; readonly synthetic: boolean;
  readonly use: 'teaching' | typeof turnResearchPurpose; readonly expectedRev: Revision; readonly enabled: boolean;
  readonly link?: { readonly matches: boolean; readonly purpose: readonly string[] } | undefined;
}) {
  const { row, purposes, use, enabled, link } = input;
  if (!input.allowedType || input.synthetic) return { ok: false as const, reason: 'missing' as const };
  if (use === turnResearchPurpose && ![workspaceEntryType, workbookPaperType, textbookPageType].includes(row.type)) {
    return { ok: false as const, reason: 'source-type' as const };
  }
  if (row.rev !== input.expectedRev) return { ok: false as const, reason: 'conflict' as const };
  if (link && !link.matches) return { ok: false as const, reason: 'intake-mismatch' as const };
  if (purposes.includes('all')) return { ok: false as const, reason: 'all-purposes' as const };
  const flags = use === 'teaching' ? { teaching: enabled } : { teaching: purposes.includes('teaching'), research: enabled };
  if (purposes.includes(use) === enabled && (!link || link.purpose.includes(use) === enabled)) {
    return { ok: true as const, changed: false as const, id: row.id, rev: row.rev, ...flags };
  }
  return purposes[0]
    ? { ok: true as const, changed: true as const, purpose: purposes[0], flags, row }
    : { ok: false as const, reason: 'no-purpose' as const };
}
