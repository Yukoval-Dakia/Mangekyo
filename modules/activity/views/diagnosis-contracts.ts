import type { FactSnapshot } from '@mangekyo/kernel';

type DiagnosisTrack = (fact: FactSnapshot, mode?: 'pinned' | 'following', submissionOnly?: true) => void;
type DiagnosisMaySend = (fact: FactSnapshot) => boolean;
export type StudioDiagnosisAccess = {
  purpose?: string;
  ownerExternalRead?: true;
  maySend: DiagnosisMaySend;
  track: DiagnosisTrack;
  trackAssessment?: (basis: any) => void;
};
