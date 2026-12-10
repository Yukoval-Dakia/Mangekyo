import { factId, type FactId, type Revision } from '@mangekyo/kernel';
import { integer, record, text, witnessList, type Witness } from './memory-evidence.ts';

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
export type PlaybookFactStatus = 'candidate' | 'verified' | 'disputed' | 'stale_review' | 'demoted';
export type PlaybookOrigin = 'system_distilled' | 'learner_explicit' | 'merged' | 'weekly_reflection' | 'weekly_audit';
export type PlaybookLiftVerdict = 'verified' | 'anti_verified' | 'demoted' | 'stale_review';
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
export type PlaybookGovernanceAction =
  | { readonly action: 'pin' | 'unpin' | 'lock' | 'unlock' | 'clear_ttl' }
  | { readonly action: 'set_ttl'; readonly ttlUntil: string }
  | { readonly action: 'edit'; readonly action_how: readonly string[]; readonly trigger_when?: readonly string[]; readonly counterexamples?: readonly string[] };
export type PlaybookStatus = {
  playbookId: string;
  version: number;
  strategyId: string;
  status: 'candidate' | 'verified' | 'demoted';
  reason: string;
  liftId: string | null;
  verificationRefs: Witness[];
  expiresAt?: string;
  process?: { preSubmitRevised: Witness[] };
};

const PLAYBOOK_FIELDS = new Set([
  'version', 'strategyId', 'category', 'polarity', 'status', 'scope', 'preconditions', 'trigger_when',
  'action_how', 'strategy_steps', 'counterexamples', 'exit_conditions', 'evidence_refs', 'dedup_meta',
  'governance', 'reflection', 'lift', 'valid_until', 'conclusion_tier',
]);
const RAW_EXPERIENCE_SOURCES = new Set([
  'activity.studyTurn', 'activity.workbookAttempt', 'activity.workbookCorrection',
  'activity.retentionPosttestSubmission', 'activity.artifactAction', 'activity.organizerNote',
  'activity.intakeDocument', 'content.textbookPage', 'capture.source', 'companion.retentionReviewPermission',
]);
const ECHO_CHAMBER_SOURCES = new Set([
  playbookType, 'companion.memoryAssertion', 'companion.mistakeCrystal',
  'content.examSpec', 'content.corpusExcerpt', 'content.localRubricOverlay',
]);

function oneOf<T extends string>(value: unknown, allowed: readonly T[], error: string): T {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(error);
}

function steps(value: unknown, empty = false): string[] {
  if (!Array.isArray(value) || value.length > 32 || (!empty && !value.length)) throw new Error('策略需要结构化步骤和条件。');
  return value.map(item => text(item));
}

function isoOrUndefined(value: unknown) {
  if (value === undefined) return undefined;
  const at = new Date(text(value, 24));
  if (!Number.isFinite(at.getTime()) || at.toISOString() !== value) throw new Error('时间须为规范 UTC。');
  return value as string;
}

function finiteNumber(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error('数值越界。');
  return value;
}

export function parseLiftVerdict(value: unknown): PlaybookLiftVerdict {
  return oneOf(value, ['verified', 'anti_verified', 'demoted', 'stale_review'], 'Lift 判定无效。');
}

export function playbook(value: unknown, options?: { readonly allowStatus?: boolean }): Playbook {
  const input = record(value);
  if (Object.keys(input).some(field => !PLAYBOOK_FIELDS.has(field))) throw new Error('反思提案含未知字段。');
  const stripStatus = options?.allowStatus !== true;
  if (stripStatus && input.status !== undefined && input.status !== 'candidate') throw new Error('反思提案含未知字段。');
  if (input.category !== undefined && input.category !== 'craft') throw new Error('经验类别必须统一为 craft。');

  const reflection = record(input.reflection);
  const legacy = input.polarity === undefined;
  const polarity: PlaybookPolarity = legacy ? 'effective' : oneOf(input.polarity, ['effective', 'anti_pattern'], '经验极性须为 effective 或 anti_pattern。');
  const actionHow = input.action_how === undefined ? steps(input.strategy_steps) : steps(input.action_how);
  const mirroredSteps = input.strategy_steps === undefined ? actionHow : steps(input.strategy_steps);
  const scopeInput = input.scope === undefined ? {} : record(input.scope);
  const scope = {
    ...(typeof scopeInput.subject === 'string' && scopeInput.subject.trim() ? { subject: text(scopeInput.subject, 80) } : {}),
    ...(typeof scopeInput.context === 'string' && scopeInput.context.trim() ? { context: text(scopeInput.context, 120) } : {}),
    triggerConcepts: Array.isArray(scopeInput.triggerConcepts) ? scopeInput.triggerConcepts.map(i => text(i, 80)).slice(0, 16) : [],
  };
  const evidenceRefs = witnessList(reflection.evidence_refs !== undefined ? reflection.evidence_refs : input.evidence_refs);

  const dedupMeta: PlaybookDedupMeta = input.dedup_meta === undefined
    ? { origin: legacy ? 'weekly_reflection' : 'system_distilled', mergeCount: 0, conflictsWith: [] }
    : (() => {
        const d = record(input.dedup_meta);
        const origin = oneOf<PlaybookOrigin>(d.origin, ['system_distilled', 'learner_explicit', 'merged', 'weekly_reflection', 'weekly_audit'], '经验来源标记无效。');
        const rawConflicts = d.conflictsWith;
        let conflictsWith: FactId[] = [];
        if (rawConflicts !== undefined) {
          if (!Array.isArray(rawConflicts) || rawConflicts.length > 16) throw new Error('冲突标记列表无效。');
          conflictsWith = rawConflicts.map(item => factId(text(item, 26)));
          if (new Set(conflictsWith).size !== conflictsWith.length) throw new Error('冲突标记重复。');
        }
        return {
          origin,
          ...(origin === 'learner_explicit' || d.learnerAuthored === true ? { learnerAuthored: true } : {}),
          mergeCount: integer(d.mergeCount ?? 0, 0),
          conflictsWith,
        };
      })();

  const govInput = input.governance === undefined ? undefined : record(input.governance);
  const ttlUntil = govInput ? isoOrUndefined(govInput.ttlUntil) : undefined;
  const governance: PlaybookGovernance = govInput
    ? { ...(govInput.sticky === true ? { sticky: true } : {}), ...(govInput.learnerPin === true ? { learnerPin: true } : {}), ...(ttlUntil ? { ttlUntil } : {}) }
    : {};

  const liftInput = stripStatus || input.lift === undefined ? undefined : record(input.lift);
  const lift: PlaybookLiftSummary | undefined = liftInput
    ? {
        verdict: parseLiftVerdict(liftInput.verdict),
        muHat: finiteNumber(liftInput.muHat, -1, 1),
        probPositive: finiteNumber(liftInput.probPositive, 0, 1),
        nEff: finiteNumber(liftInput.nEff, 0, 10_000),
        distinctDays: integer(liftInput.distinctDays, 0),
        lastEvidenceAt: isoOrUndefined(liftInput.lastEvidenceAt)!,
        computedAt: isoOrUndefined(liftInput.computedAt)!,
      }
    : undefined;

  return {
    version: integer(input.version, 1),
    strategyId: text(input.strategyId, 160),
    category: 'craft',
    polarity,
    status: stripStatus || input.status === undefined ? 'candidate' : oneOf(input.status, ['candidate', 'verified', 'disputed', 'stale_review', 'demoted'], '经验状态无效。'),
    scope,
    preconditions: steps(input.preconditions),
    trigger_when: input.trigger_when === undefined ? [] : steps(input.trigger_when, true),
    action_how: actionHow,
    strategy_steps: mirroredSteps,
    counterexamples: steps(input.counterexamples, true),
    exit_conditions: steps(input.exit_conditions),
    evidence_refs: evidenceRefs,
    dedup_meta: dedupMeta,
    governance,
    reflection: { rationale: text(reflection.rationale), metric: text(reflection.metric), evidence_refs: evidenceRefs },
    ...(lift ? { lift } : {}),
  };
}

export const isRawExperienceSource = (type: string) => RAW_EXPERIENCE_SOURCES.has(type) && !ECHO_CHAMBER_SOURCES.has(type);

export const playbookValidUntil = (entry: Playbook): string | undefined =>
  entry.governance.sticky === true || entry.governance.learnerPin === true ? undefined : entry.governance.ttlUntil;
