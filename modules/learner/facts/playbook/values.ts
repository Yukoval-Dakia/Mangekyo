import { factId } from '@mangekyo/kernel';
import { integer, record, text, witnessList } from '../../views/memory-evidence.ts';
import {
  playbookValidUntil, type Playbook, type PlaybookDedupMeta, type PlaybookLiftSummary,
  type PlaybookLiftVerdict, type PlaybookOrigin, type PlaybookPolarity,
} from '../../views/playbook-values.ts';

const PLAYBOOK_FIELDS = new Set([
  'version', 'strategyId', 'category', 'polarity', 'status', 'scope', 'preconditions', 'trigger_when',
  'action_how', 'strategy_steps', 'counterexamples', 'exit_conditions', 'evidence_refs', 'dedup_meta',
  'governance', 'reflection', 'lift', 'valid_until', 'conclusion_tier',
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
  return oneOf(value, ['provisional_effective', 'verified', 'anti_verified', 'demoted', 'stale_review'], 'Lift 判定无效。');
}

function playbookScope(value: unknown = {}): Playbook['scope'] {
  const { subject, context, triggerConcepts } = record(value);
  return {
    ...(typeof subject === 'string' && subject.trim() ? { subject: text(subject, 80) } : {}),
    ...(typeof context === 'string' && context.trim() ? { context: text(context, 120) } : {}),
    triggerConcepts: Array.isArray(triggerConcepts) ? triggerConcepts.map(i => text(i, 80)).slice(0, 16) : [],
  };
}

function dedupMetadata(value: unknown, legacy: boolean): PlaybookDedupMeta {
  if (value === undefined) return { origin: legacy ? 'weekly_reflection' : 'system_distilled', mergeCount: 0, conflictsWith: [] };
  const { origin: rawOrigin, conflictsWith: conflicts = [], learnerAuthored, mergeCount } = record(value);
  const origin = oneOf<PlaybookOrigin>(rawOrigin,
    ['system_distilled', 'learner_explicit', 'merged', 'weekly_reflection', 'weekly_audit'], '经验来源标记无效。');
  if (!Array.isArray(conflicts) || conflicts.length > 16) throw new Error('冲突标记列表无效。');
  const conflictsWith = conflicts.map(item => factId(text(item, 26)));
  if (new Set(conflictsWith).size !== conflictsWith.length) throw new Error('冲突标记重复。');
  return {
    origin,
    ...(origin === 'learner_explicit' || learnerAuthored === true ? { learnerAuthored: true } : {}),
    mergeCount: integer(mergeCount ?? 0, 0),
    conflictsWith,
  };
}

export function parsePlaybook(value: unknown): Playbook {
  const input = record(value);
  if (Object.keys(input).some(field => !PLAYBOOK_FIELDS.has(field))) throw new Error('反思提案含未知字段。');
  if (input.category !== undefined && input.category !== 'craft') throw new Error('经验类别必须统一为 craft。');

  const reflection = record(input.reflection);
  const legacy = input.polarity === undefined;
  const polarity: PlaybookPolarity = legacy ? 'effective'
    : oneOf(input.polarity, ['effective', 'anti_pattern'], '经验极性须为 effective 或 anti_pattern。');
  const { strategy_steps, action_how = strategy_steps, governance = {} } = input;
  const actionHow = steps(action_how);
  const mirroredSteps = strategy_steps === undefined ? actionHow
    : strategy_steps === action_how ? actionHow.slice() : steps(strategy_steps);
  const scope = playbookScope(input.scope);
  const evidenceRefs = witnessList(reflection.evidence_refs !== undefined ? reflection.evidence_refs : input.evidence_refs);
  const dedupMeta = dedupMetadata(input.dedup_meta, legacy);
  const { sticky, learnerPin, ttlUntil: rawTtl } = record(governance);
  const ttlUntil = isoOrUndefined(rawTtl);
  const liftInput = input.lift === undefined ? undefined : record(input.lift);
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
    status: input.status === undefined ? 'candidate'
      : oneOf(input.status, ['candidate', 'provisional_effective', 'verified', 'disputed', 'stale_review', 'demoted'], '经验状态无效。'),
    scope,
    preconditions: steps(input.preconditions),
    trigger_when: input.trigger_when === undefined ? [] : steps(input.trigger_when, true),
    action_how: actionHow,
    strategy_steps: mirroredSteps,
    counterexamples: steps(input.counterexamples, true),
    exit_conditions: steps(input.exit_conditions),
    evidence_refs: evidenceRefs,
    dedup_meta: dedupMeta,
    governance: {
      ...(sticky === true ? { sticky } : {}),
      ...(learnerPin === true ? { learnerPin } : {}),
      ...(ttlUntil ? { ttlUntil } : {}),
    },
    reflection: { rationale: text(reflection.rationale), metric: text(reflection.metric), evidence_refs: evidenceRefs },
    ...(lift ? { lift } : {}),
  };
}

export function withPlaybookExpiry(data: Playbook) {
  const validUntil = playbookValidUntil(data);
  return validUntil === undefined ? data : { ...data, valid_until: validUntil };
}
