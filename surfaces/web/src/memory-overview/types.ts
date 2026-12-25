import type { MasteryBeliefV2 } from '@mangekyo/contracts/wire';
import type { ReactNode } from 'react';
import type { Settings } from '../api';
import type { InterferenceKind } from '../shared/interference';

export type MemoryActionSpec = { method: 'POST'; path: string; body: Record<string, unknown> };
export type MemoryItemActions = {
  correct?: MemoryActionSpec; forget?: MemoryActionSpec; undo?: MemoryActionSpec;
  toggleSticky?: MemoryActionSpec; masteredMute?: MemoryActionSpec;
};

export type GlassBoxPlaybookItem = {
  id: string; rev: number; strategyId: string; steps: readonly string[]; counterexamples: readonly string[];
  status: 'verified' | 'anti_pattern' | 'candidate'; rationale: string; provenanceLabel: string;
  conclusionTier: 'explicit' | 'deductive' | 'inductive' | 'contradiction'; held: boolean;
};

export type CalibrationSummary = {
  status: 'available' | 'unknown'; totalReconciliations: number; confirmed: number; missed: number;
  recent: readonly { key: string; status: string; conceptId: string | null; occurredAt: string }[];
};

export type NetworkKeypoint = {
  lane: 'hard' | 'soft';
  topic: 'goal' | 'preference' | 'refusal' | 'misconception' | 'mastery' | 'confusion' | 'attempt' | 'context';
  text: string; state: string; why: string; path?: readonly string[];
  sourceRefs: readonly { id: string; rev: number }[]; factRef?: { id: string; rev: number }; truncated: boolean;
};

export type NetworkThread = {
  holdTargetId?: string | undefined; held?: boolean | undefined;
  conceptId: string; title: string; status: 'fragile' | 'shaky' | 'steady' | 'unknown'; statusText: string;
  companionHref?: string | undefined; history?: readonly string[]; studyMarks?: readonly { text: string; href: string }[];
  attempts: readonly {
    ordinal: number; itemId?: string; verdict: 'correct' | 'incorrect' | 'partial' | 'unknown';
    occurredAt: string | null; errorStage?: string; href?: string | undefined;
  }[];
  recoveryRhythm?: { fellOrdinal: number; recoveredOrdinal: number; text: string; windowTruncated?: boolean } | undefined;
  misconceptions: readonly {
    id: string; summary: string; status: string; supportCount: number; contradictCount: number;
    held: boolean; href?: string | undefined;
  }[];
  neighbors: readonly { id: string; title: string; relation: string; direction: 'in' | 'out'; href?: string | undefined }[];
  evidenceHrefs: readonly string[];
};

export type NetworkDirective = {
  origin?: 'learner' | 'turn' | 'onboarding'; mayTeach?: boolean; generatedOn?: string;
  feedback?: { at: number; surface: string; title?: string }; reopenAt?: string; expired?: boolean;
  id: string; rev: number; accessEpoch: string; kind: 'goal' | 'preference' | 'refusal'; text: string; held: boolean;
  correct?: MemoryActionSpec | undefined; forget?: MemoryActionSpec | undefined;
};

export type MemoryNetworkView = {
  heldIds: readonly string[]; keypoints: readonly NetworkKeypoint[];
  keypointOmissions: readonly { cause: string; count: number }[];
  graph: { nodeCount: number; edgeCount: number; capped: boolean };
  threads: readonly NetworkThread[]; manageActions: readonly { id: string; actions: MemoryItemActions }[];
  directives: { goal: { text: string; witnessId: string } | null; items: readonly NetworkDirective[] };
  unknowns: { count: number; items: readonly { conceptId: string; title: string; reason: string }[] };
  recentActivity: { corrections: number; forgotten: number };
};

export type GardeningRecentItem = {
  actionId: string; undoToken: string; title: string; recordedAt: string; undone: boolean; canUndo: boolean;
};
export type GardeningHealth = {
  hotCount: number; weeklyCount: number; pendingConflicts: number; recent: readonly GardeningRecentItem[];
  utilization?: { exposed: number; cited: number; correct: number; incorrect: number };
};

export type ConceptBeliefState = 'observed' | 'prior_belief' | 'unknown';
export type ConceptPriorBelief = { priorReason: string; probability?: number; interval?: readonly [number, number] };
export type ConceptBeliefProfile = {
  conceptId: string; title: string; beliefState: ConceptBeliefState; priorBelief: ConceptPriorBelief | null;
  readonly crammingRisk?: boolean;
  readonly interferenceKind?: InterferenceKind;
  stabilityDays: number | null; retrievability: number | null; crossingAt: string | null; independentCount: number;
  readonly fitStatus?: NonNullable<MasteryBeliefV2['parameter_fit']>['fit_status'];
  fireBadge: string | null; examProjectedRetrievability: number | null; examWillCrossBeforeTarget: boolean | null;
  evidenceRefs: readonly { id: string; rev: number; href?: string | undefined }[];
};
export type WeaknessEvidenceRefView = { id: string; rev: number; itemId?: string | undefined; href?: string | undefined };
export type WeaknessSummaryView = {
  asOf: string; status: 'insufficient_evidence' | 'ready'; sampleCount: number; neededCount: number; summary: string;
  topErrorStages: readonly {
    stage: string; label: string; count: number; advice: string; evidenceRefs: readonly WeaknessEvidenceRefView[];
  }[];
  priorityConcepts: readonly {
    conceptId: string; title: string; status: 'weak' | 'fading'; retrievability: number | null;
    uncorrectedErrorCount: number; nextAction: string; reason: string; evidenceRefs: readonly WeaknessEvidenceRefView[];
  }[];
};
export type MetacognitivePatternsView = {
  metacognitiveHabits: readonly {
    id: string; label: string; errorStage: string; errorStageLabel: string; preStartHint: string; confidenceNote: string;
    conceptIds?: readonly string[]; crossSubject?: boolean;
  }[];
  masteryIllusionAlerts: readonly {
    id: string; conceptId?: string; conceptTitle?: string; errorStage?: string; errorStageLabel?: string;
    promptExcerpt?: string; counterexampleTarget: string;
  }[];
  suppressedSingletonsCount: number;
};
export type ExamDecayNodeView = {
  id: string; title: string; currentRetrievability: number | null; projectedRetrievability: number | null;
  projectedStatus: string; crossingAt: string | null; willCrossBeforeTarget: boolean | null;
  daysUntilCrossing: number | null; suppressedByCalmShield: boolean; suppressedByStrategicBlank: boolean;
};
export type ExamDecayView = {
  source?: 'exam' | 'default' | 'manual'; targetDay?: string;
  targetDateIso: string; daysToTarget: number; calmShieldActive: boolean; calmShieldNotice: string | null;
  alertTone: 'calm' | 'watch' | 'attention'; crossingBeforeTargetCount: number | null; nodes: readonly ExamDecayNodeView[];
};
export type FireFreshnessEdgeView = {
  edgeId: string; kind: string; prereqConceptId: string; higherConceptId: string;
  appliedCredit: number; savedReviews: number; promotesToObserved: false; badgeLabel: string;
};
export type QuietMasteryMirrorCardView = {
  comparison?: 'same_question' | 'different_questions' | 'same_concept';
  id: string; conceptId: string; conceptTitle: string; generatedAt: string; weeksAgo: number;
  past: { workRefId: string; occurredAt: string; weeksAgoLabel: string; stuckExcerpt: string; imageUrl?: string; href?: string };
  present: { workRefId: string; occurredAt: string; independentStepExcerpt: string; href?: string };
  badges: readonly []; toneVerified: true;
};
export type QuietMasteryMirrorView =
  | { status: 'ready'; card: QuietMasteryMirrorCardView }
  | { status: 'cooldown'; nextEligibleAt: string; remainingDays: number }
  | { status: 'no_eligible_pair'; reason: 'missing_witness' | 'gap_too_short' | 'not_unprompted' };
export type ThresholdAnthologySideView = { workRefId: string; occurredAt: string; monthLabel: string; href?: string };
export type ThresholdAnthologyEntryView = {
  id: string; conceptId: string; conceptTitle: string; quarterKey: string; quarterLabel: string;
  past: ThresholdAnthologySideView & { stuckExcerpt: string };
  present: ThresholdAnthologySideView & { excerpt: string; kind: 'independent' | 'inhibited_under_load' };
  pin: { text: string; href?: string } | null;
  playbook: { id: string; strategyId: string } | null;
  note: string | null;
  toneVerified: true;
};
export type ThresholdAnthologyView = {
  asOf: string; totalEntries: number;
  quarters: readonly { key: string; label: string; entries: readonly ThresholdAnthologyEntryView[] }[];
};
export type CalibrationCurveBinView = {
  binIndex: number; from: number; through: number; label: string;
  recordedCount: number; recordedMeanPredicted: number | null; recordedObservedRate: number | null;
};
export type RetentionComparisonReport = {
  calibrationCurve: readonly CalibrationCurveBinView[];
  recorded: { eligible: number; scored: number; brier: number | null; calibrationError: number | null };
};
export type RebuttalKind = 'already_mastered' | 'guessed_downgrade' | 'careless_slip' | 'exclude_for_now' | 'feel_shaky' | 'feel_solid_verify';

export type MemoryOverviewResponse = {
  asOf: string; calibration: CalibrationSummary;
  readonly carePaused?: boolean | undefined;
  readonly calmShieldActive?: boolean | undefined;
  lanes?: { rules: readonly unknown[]; playbooks: readonly GlassBoxPlaybookItem[] } | undefined;
  memoryNetwork?: MemoryNetworkView | undefined; gardening?: GardeningHealth | undefined;
  conceptProfiles?: readonly ConceptBeliefProfile[] | undefined;
  beliefState?: Readonly<Record<string, ConceptBeliefState>> | undefined;
  stabilityDays?: Readonly<Record<string, number>> | undefined;
  weaknessSummary?: WeaknessSummaryView | undefined;
  metacognitivePatterns?: MetacognitivePatternsView | undefined;
  examDecay?: ExamDecayView | undefined; fireEdges?: readonly FireFreshnessEdgeView[] | undefined;
  quietMasteryMirror?: QuietMasteryMirrorView | undefined;
  thresholdAnthology?: ThresholdAnthologyView | undefined;
  shadowSources?: readonly {
    ref: { id: string; rev: number }; label: string; sentence: string; rating: string; recordedAt: string; href: string;
  }[];
};

export type MemoryOverviewState =
  | { status: 'loading' }
  | { status: 'ready'; data: MemoryOverviewResponse }
  | { status: 'error'; message: string; code: 'not-found' | 'network' | 'parse' };

export type MemoryOverviewPanelProps = {
  fetchJson?: (path: string) => Promise<MemoryOverviewResponse>;
  fetchComparisons?: () => Promise<RetentionComparisonReport | null>;
  initialOverview?: MemoryOverviewResponse; initialComparisons?: RetentionComparisonReport | null;
  hideHeading?: boolean; settings?: Settings | undefined;
  onNavigate?: ((href: string) => void) | undefined; renderHeaderExtra?: (() => ReactNode) | undefined;
};
