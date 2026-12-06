import type { FactSnapshot, ReadTransaction } from '@mangekyo/kernel';
import type { WorkbookAttempt } from './views/workbook-values.ts';
import type { WorkbookDiagnosisContext } from './workbook-views.ts';

type DiagnosisTrack = (fact: FactSnapshot, mode?: 'pinned' | 'following') => void;
type DiagnosisMaySend = (fact: FactSnapshot) => boolean;
export type StudioDiagnosisAccess = {
  purpose?: string; ownerExternalRead?: true; maySend: DiagnosisMaySend; track: DiagnosisTrack;
  trackAssessment?: (basis: any) => void;
};
export type StudioDiagnosisDeps = {
  readonly purpose: string;
  readonly resolveSource: (tx: ReadTransaction, input: unknown, access: unknown) => Promise<any>;
  readonly diagnosisContext: (tx: ReadTransaction, input: { readonly attempt: WorkbookAttempt; readonly access: StudioDiagnosisAccess }) => Promise<WorkbookDiagnosisContext>;
};
