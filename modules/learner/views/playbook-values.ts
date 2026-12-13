import type { FactId, Revision } from '@mangekyo/kernel';
import type { Witness } from './memory-evidence.ts';

export const playbookType = 'learner.playbook';
export const interventionLiftType = 'learner.interventionLift';
export const playbookLiftMethod = 'learner/intervention-lift@2';
export const proposePlaybookCommand = 'learner.proposePlaybook';
export const linkPlaybookCommand = 'learner.linkPlaybook';
export const governPlaybookCommand = 'learner.governPlaybook';
export const applyPlaybookLiftCommand = 'learner.applyPlaybookLift';
export const retirePlaybookCommand = 'learner.retirePlaybook';
export const understandingStatusType = 'learner.understandingStatus';
export const liftType = interventionLiftType;

export type PlaybookPolarity = 'effective' | 'anti_pattern';
export type PlaybookFactStatus = 'candidate' | 'provisional_effective' | 'verified' | 'disputed' | 'stale_review' | 'demoted';
export type PlaybookOrigin = 'system_distilled' | 'learner_explicit' | 'merged' | 'weekly_reflection' | 'weekly_audit';
export type PlaybookLiftVerdict = 'provisional_effective' | 'verified' | 'anti_verified' | 'demoted' | 'stale_review';
export type PlaybookDedupMeta = {
  readonly origin: PlaybookOrigin;
  readonly learnerAuthored?: true;
  readonly mergeCount: number;
  readonly conflictsWith: readonly FactId[];
};
export type PlaybookGovernance = {
  readonly sticky?: true;
  readonly learnerPin?: boolean;
  readonly ttlUntil?: string;
};
export type PlaybookLiftSummary = {
  readonly verdict: PlaybookLiftVerdict;
  readonly muHat: number;
  readonly probPositive: number;
  readonly nEff: number;
  readonly distinctDays: number;
  readonly lastEvidenceAt: string;
  readonly computedAt: string;
};
export type Playbook = {
  readonly version: number;
  readonly strategyId: string;
  readonly category: 'craft';
  readonly polarity: PlaybookPolarity;
  readonly status: PlaybookFactStatus;
  readonly scope: { readonly subject?: string; readonly context?: string; readonly triggerConcepts: readonly string[] };
  readonly preconditions: readonly string[];
  readonly trigger_when: readonly string[];
  readonly action_how: readonly string[];
  readonly strategy_steps: readonly string[];
  readonly counterexamples: readonly string[];
  readonly exit_conditions: readonly string[];
  readonly evidence_refs: readonly Witness[];
  readonly dedup_meta: PlaybookDedupMeta;
  readonly governance: PlaybookGovernance;
  readonly reflection: { readonly rationale: string; readonly metric: string; readonly evidence_refs: readonly Witness[] };
  readonly lift?: PlaybookLiftSummary;
};
export type LinkCandidate = {
  readonly id: FactId;
  readonly rev: Revision;
  readonly polarity: PlaybookPolarity;
  readonly learnerExplicit: boolean;
  readonly cosine: number;
  readonly protected?: boolean;
};
export type LinkDecision =
  | { readonly kind: 'create' }
  | { readonly kind: 'merge'; readonly targetId: FactId; readonly targetRev: Revision; readonly cosine: number }
  | { readonly kind: 'dispute'; readonly targetId: FactId; readonly targetRev: Revision; readonly cosine: number };
export type PlaybookStatus = {
  playbookId: string;
  version: number;
  strategyId: string;
  status: 'candidate' | 'provisional_effective' | 'verified' | 'demoted';
  reason: string;
  liftId: string | null;
  verificationRefs: Witness[];
  expiresAt?: string;
  process?: { preSubmitRevised: Witness[] };
};

const RAW_EXPERIENCE_SOURCES = new Set([
  'activity.studyTurn', 'activity.workbookAttempt', 'activity.workbookCorrection',
  'activity.retentionPosttestSubmission', 'activity.artifactAction', 'activity.organizerNote',
  'activity.intakeDocument', 'content.textbookPage', 'capture.source', 'companion.retentionReviewPermission',
]);
const ECHO_CHAMBER_SOURCES = new Set([
  playbookType, 'companion.memoryAssertion', 'companion.mistakeCrystal',
  'content.examSpec', 'content.corpusExcerpt', 'content.localRubricOverlay',
]);

export const isRawExperienceSource = (type: string) => RAW_EXPERIENCE_SOURCES.has(type) && !ECHO_CHAMBER_SOURCES.has(type);

export const playbookValidUntil = (entry: Playbook): string | undefined =>
  entry.governance.sticky === true || entry.governance.learnerPin === true ? undefined : entry.governance.ttlUntil;
