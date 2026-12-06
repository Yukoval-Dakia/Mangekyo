// MAN-23 x MAN-24 5-handshake flywheel contracts (M3 §3.2). Pure TypeScript interfaces.
import type { FactId } from './primitives.ts';
import type { ConclusionTier } from './learner-context.ts';

// 1. One-way scheduling from MAN-24 -> MAN-23 (fast / medium / slow cadence beats)
export type CadenceBeat = 'fast' | 'medium' | 'slow';
export type FlywheelCadence = CadenceBeat;
export type FlywheelEntrypoint =
  | 'playbook-distiller'
  | 'corpus-compounder'
  | 'intervention-lift-batch'
  | 'prune-silent-retired';
export type FlywheelTriggerKind =
  | 'on_classroom_closed'
  | 'on_attempt_assessed'
  | 'on_turn_explicit_pedagogy_feedback'
  | 'on_school_paper_or_redpen_ingested'
  | 'on_standing_directive_external_source_delta'
  | 'on_entropy_sweep'
  | 'on_watch_triggered'
  | 'on_weekly_audit';

export type FlywheelScheduleRequest = {
  readonly beat: CadenceBeat;
  readonly entrypoint: FlywheelEntrypoint;
  readonly trigger: FlywheelTriggerKind;
  readonly subjectIds?: readonly FactId[];
  readonly budgetUsd: number;
  readonly signal: AbortSignal;
};

// 2. $0 deterministic SQL/vector debt probes feeding Overview Top-K
export type EntropyDebtCategory =
  | 'disputed_playbooks'
  | 'stale_verified_playbooks'
  | 'ready_for_lift_recompute'
  | 'stale_exam_specs'
  | 'expired_local_overlays';

export type DataEntropyProbeResult = {
  readonly disputedPlaybooks: readonly {
    readonly playbookId: FactId;
    readonly conflictIds: readonly FactId[];
    readonly ageDays: number;
  }[];
  readonly staleVerifiedPlaybooks: readonly {
    readonly playbookId: FactId;
    readonly daysSinceEvidence: number;
  }[];
  readonly readyForLiftRecompute: readonly {
    readonly playbookId: FactId;
    readonly newIndependentEpisodes: number;
  }[];
  readonly staleExamSpecs: readonly {
    readonly specId: FactId;
    readonly region: string;
    readonly subject: string;
    readonly daysSinceVerified: number;
  }[];
  readonly expiredLocalOverlays: readonly {
    readonly overlayId: FactId;
    readonly disciplineId: FactId;
    readonly ageDays: number;
  }[];
};

export type FlywheelEntropyProbeResult = DataEntropyProbeResult;

// 3. Now / Watch / Dismiss triad & unified step outcome envelope
export type FlywheelWatchSpec =
  | {
    readonly kind: 'on_concept_independent_attempt';
    readonly conceptIds: readonly FactId[];
    readonly playbookId: FactId;
    readonly expiresAtMs: number;
  }
  | {
    readonly kind: 'on_scheduled_reverify';
    readonly targetId: FactId;
    readonly targetKind: 'exam_spec' | 'playbook';
    readonly fireAtMs: number;
  };

export type OrchestratorDecisionKind = 'Now' | 'Watch' | 'Dismiss';

export type OrchestratorDecisionEnvelope = {
  readonly decision: OrchestratorDecisionKind;
  readonly dedupKey: string;
  readonly budgetUsd: number;
  readonly entrypoint?: FlywheelEntrypoint;
  readonly watchTrigger?: FlywheelWatchSpec;
  readonly dismissReason?: string;
  readonly coolDownDays?: number;
};

export type FlywheelStepOutcome = {
  readonly status: 'mutated' | 'watch_only' | 'dismissed' | 'no_op';
  readonly wroteFactRefs: readonly { readonly id: FactId; readonly rev: number; readonly type: string }[];
  readonly watchTriggers?: readonly FlywheelWatchSpec[];
  readonly dismissRecord?: { readonly dedupKey: string; readonly reason: string; readonly coolDownDays: number };
  readonly inquiryProposals?: readonly FlywheelInquiryProposal[];
};

// 4. Bounded Inquiry Backlog (advance with small_budget -> verified facts or explicit Dismiss)
export type FlywheelInquiryKind =
  | 'reverify_stale_exam_spec'
  | 'reconcile_school_vs_official_rubric'
  | 'investigate_repeatedly_failing_concept';

export type FlywheelInquiryProposal = {
  readonly dedupKey: string;
  readonly kind: FlywheelInquiryKind;
  readonly subjectIds: readonly FactId[];
  readonly rationale: string;
  readonly suggestedSmallBudget: number;
};

export type InquiryBacklogEntry = FlywheelInquiryProposal & {
  readonly id: string;
  readonly createdAt: string;
  readonly attempts: number;
  readonly status: 'queued' | 'advancing' | 'verified' | 'dismissed';
};

export type InquiryAdvanceResult =
  | {
    readonly outcome: 'verified';
    readonly wroteFactRefs: readonly { readonly id: FactId; readonly rev: number; readonly type: string }[];
    readonly spentUsd: number;
  }
  | {
    readonly outcome: 'dismiss';
    readonly dismissReason: string;
    readonly coolDownDays: number;
    readonly spentUsd: number;
  };

// 5. research_blackboard exclusive write leases, context-clean blind rehearsal & PlaybookV2Governance
export type BlackboardWriteLease = {
  readonly scopeKey: string;
  readonly ownerRunId: string;
  readonly expectedRev: number;
  readonly acquiredAtMs: number;
  readonly leaseTtlMs: number;
};

export type BlackboardResourceLock = BlackboardWriteLease;

export type PlaybookV2Governance = {
  readonly polarity: 'effective' | 'anti_pattern';
  readonly conclusionTier: ConclusionTier;
  readonly ttlUntil?: string;
  readonly sticky?: boolean;
};

export type BlindRehearsalInput = {
  readonly targetArtifactId: FactId;
  readonly targetKind: 'textbook_page' | 'lesson_pack' | 'worksheet' | 'cheatsheet';
  readonly stripPersona: true;
  readonly antiPatterns: readonly { readonly id: FactId; readonly summary: string }[];
  readonly localRubricOverlays: readonly { readonly id: FactId; readonly disciplineId: FactId; readonly rule: string }[];
};
