import type { FactId, Revision } from '@mangekyo/kernel';
import type {
  TargetedAction, TargetedActionKind, TargetedIssuance, TargetedSurfaceRef,
} from './targeted-action-values.ts';

export type TargetedAttemptEvidence = Readonly<{
  attemptId: FactId;
  attemptRev: Revision;
  submittedAt: string;
  outcomes: readonly Readonly<{ itemId: string; result: string }>[];
}>;

export type TargetedCorrectionEvidence = Readonly<{
  correctionId: FactId;
  attemptId: FactId;
  itemId: string;
  correctedAt: string;
}>;

export type TargetedClassroomProgress = Readonly<{
  exists: boolean;
  answeredCount: number;
  gradedCount: number;
}>;

export type TargetedAccountingStage =
  | 'withdrawn'
  | 'candidate'
  | 'issued'
  | 'answered'
  | 'graded'
  | 'corrected';

export type TargetedActionAccounting = Readonly<{
  candidateId: FactId;
  candidateRev: Revision;
  kind: TargetedActionKind;
  title: string;
  stage: TargetedAccountingStage;
  accounting: Readonly<{
    prepared: boolean;
    issued: boolean;
    answered: boolean;
    graded: boolean;
    corrected: boolean;
  }>;
  anchor: Readonly<{
    paperId: FactId;
    paperRev: Revision;
    attemptId: FactId;
    attemptRev: Revision;
    itemId: string;
    surface: TargetedSurfaceRef;
  }>;
  issuance: TargetedIssuance | null;
  itemCount: number;
  latestAttempt?: Readonly<{ id: FactId; rev: Revision; submittedAt: string }>;
  gradeSummary?: Readonly<{
    gradedCount: number;
    totalCount: number;
    outcomes: readonly Readonly<{ itemId: string; result: string }>[];
  }>;
  corrections: readonly TargetedCorrectionEvidence[];
}>;

export function projectTargetedActionLedger(input: Readonly<{
  candidateId: FactId;
  candidateRev: Revision;
  action: TargetedAction;
  issuedValid: boolean;
  attempts?: readonly TargetedAttemptEvidence[];
  corrections?: readonly TargetedCorrectionEvidence[];
  classroomProgress?: TargetedClassroomProgress;
}>): TargetedActionAccounting {
  const { candidateId, candidateRev, action, issuedValid } = input;
  const attempts = input.attempts ?? [];
  const corrections = input.corrections ?? [];
  const baseAnchor = {
    paperId: action.anchor.paperId,
    paperRev: action.anchor.paperRev,
    attemptId: action.anchor.attemptId,
    attemptRev: action.anchor.attemptRev,
    itemId: action.anchor.itemId,
    surface: action.anchor.surface,
  };
  const itemCount = action.items?.length ?? 0;
  if (action.stage === 'withdrawn') {
    return {
      candidateId,
      candidateRev,
      kind: action.kind,
      title: action.title,
      stage: 'withdrawn',
      accounting: { prepared: false, issued: false, answered: false, graded: false, corrected: false },
      anchor: baseAnchor,
      issuance: null,
      itemCount,
      corrections: [],
    };
  }
  const issued = action.stage === 'issued' && action.issuance !== null && issuedValid;
  let answered = false;
  let graded = false;
  let latestAttempt: TargetedActionAccounting['latestAttempt'];
  let gradeSummary: TargetedActionAccounting['gradeSummary'];
  if (issued && action.issuance?.kind === 'paper' && attempts.length > 0) {
    const sorted = [...attempts].sort((a, b) =>
      b.submittedAt.localeCompare(a.submittedAt) || b.attemptId.localeCompare(a.attemptId));
    const latest = sorted[0]!;
    answered = true;
    latestAttempt = { id: latest.attemptId, rev: latest.attemptRev, submittedAt: latest.submittedAt };
    const gradedCount = latest.outcomes.filter(
      o => o.result === 'correct' || o.result === 'incorrect' || o.result === 'partial' || o.result === 'self-check',
    ).length;
    graded = latest.outcomes.length > 0 && gradedCount > 0;
    gradeSummary = {
      gradedCount,
      totalCount: latest.outcomes.length,
      outcomes: latest.outcomes,
    };
  } else if (issued && action.issuance?.kind === 'classroom' && input.classroomProgress?.exists) {
    answered = input.classroomProgress.answeredCount > 0;
    graded = input.classroomProgress.gradedCount > 0;
  }
  const corrected = issued && answered && graded && corrections.length > 0;
  const stage: TargetedAccountingStage = corrected
    ? 'corrected'
    : graded
      ? 'graded'
      : answered
        ? 'answered'
        : issued
          ? 'issued'
          : 'candidate';
  return {
    candidateId,
    candidateRev,
    kind: action.kind,
    title: action.title,
    stage,
    accounting: {
      prepared: true,
      issued,
      answered,
      graded,
      corrected,
    },
    anchor: baseAnchor,
    issuance: issued ? action.issuance : null,
    itemCount,
    ...(latestAttempt ? { latestAttempt } : {}),
    ...(gradeSummary ? { gradeSummary } : {}),
    corrections: corrected ? corrections : [],
  };
}

export function projectSurfaceTargetedActions(
  ledgers: readonly TargetedActionAccounting[],
  surface: Readonly<{ kind: 'paper' | 'classroom' | 'material'; id: FactId; rev?: Revision; itemId?: string }>,
): readonly TargetedActionAccounting[] {
  return ledgers.filter(entry => {
    if (entry.stage === 'withdrawn') return false;
    const matchPrimary = entry.anchor.surface.kind === surface.kind
      && entry.anchor.surface.id === surface.id
      && (surface.rev === undefined || entry.anchor.surface.rev === surface.rev)
      && (surface.itemId === undefined || entry.anchor.itemId === surface.itemId);
    const matchPaperAnchor = surface.kind === 'paper'
      && entry.anchor.paperId === surface.id
      && (surface.rev === undefined || entry.anchor.paperRev === surface.rev)
      && (surface.itemId === undefined || entry.anchor.itemId === surface.itemId);
    const matchIssued =
      (surface.kind === 'paper' && entry.issuance?.kind === 'paper' && entry.issuance.paperId === surface.id)
      || (surface.kind === 'classroom' && entry.issuance?.kind === 'classroom'
        && (entry.issuance.classroomId === surface.id || entry.issuance.sessionId === surface.id));
    return matchPrimary || matchPaperAnchor || matchIssued;
  });
}
