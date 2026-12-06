import type { FactId, FactSnapshot, ReadContext, ReadTransaction, Revision, Tick } from '@mangekyo/kernel';
import type { FactReadChecks } from './evidence-read.ts';
import type { WorkbookAttempt } from './views/workbook-values.ts';
import type { WorkbookDiagnosisContext } from './workbook-views.ts';

export type DiagnosisTrack = (fact: FactSnapshot, mode?: 'pinned' | 'following') => void;
export type DiagnosisMaySend = (fact: FactSnapshot) => boolean;
export type StudioDiagnosisAccess = {
  purpose?: string; ownerExternalRead?: true; maySend: DiagnosisMaySend; track: DiagnosisTrack;
  trackAssessment?: (basis: any) => void;
};
export type StudioDiagnosisDeps = FactReadChecks & {
  readonly purpose: string;
  readonly revisionsOnlyChangeGrants: (tx: ReadTransaction, id: FactSnapshot['ref']['id'], fromRev: number, toRev: number) => Promise<boolean>;
  readonly createAuthorizedFactReader: (tx: ReadTransaction, purpose: string, maySend: DiagnosisMaySend) => Pick<ReadContext, 'fact'>;
  readonly createCommandReadContext: (tx: ReadTransaction, purpose: string) => ReadContext;
  readonly resolveSource: (tx: ReadTransaction, input: unknown, access: unknown) => Promise<any>;
  readonly readSavedWorkbookAssessment: (tx: ReadTransaction, releaseRef: any, submission: FactSnapshot, paper: FactSnapshot, cutoff?: Tick) => Promise<any>;
  readonly readWorkspaceAttemptAssessments: (tx: ReadTransaction, attempt: FactSnapshot, maySend: DiagnosisMaySend, track: (basis: any) => void, trackFact: StudioDiagnosisAccess['track']) => Promise<any>;
  readonly diagnosisContext: (tx: ReadTransaction, input: { readonly attempt: WorkbookAttempt; readonly access: StudioDiagnosisAccess }) => Promise<WorkbookDiagnosisContext>;
};
export type OpenedWorkbookDiagnosisSource = {
  readonly source: any; readonly submission: FactSnapshot; readonly attempt: WorkbookAttempt;
  readonly birth: { readonly tick: Tick; readonly submittedAt: string | null; readonly unchanged: boolean };
  readonly paper: { readonly id: FactId; readonly rev: Revision };
  readonly sourceAccess: StudioDiagnosisAccess & { readonly recipient: 'workspace'; readonly purpose: string };
};
