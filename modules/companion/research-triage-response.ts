import { isJson } from '@mangekyo/kernel';
import type { TriageAllowedIds } from './research-triage-policy.ts';
import { isUlidToken } from './views/recall-budget.ts';

export type TriageTier = 1 | 2 | 3 | 4;
export type TriageTodoTemplate = {
  readonly dedupKey: string;
  readonly trigger: { readonly kind: 'immediate' | 'scheduled' | 'event'; readonly ref?: string };
  readonly workerProfile: 'heavy_tutor_prep' | 'deep_analyst' | 'question_author' | 'deterministic_compute';
  readonly autonomyTier: TriageTier;
  readonly goal: string;
  readonly refs: readonly string[];
  readonly sourceFactRev: string;
  readonly budgetCap: string;
  readonly chainId: string;
  readonly hopCount: string;
};
export type TriageSkillId =
  | 'remediate_misconception' | 'preemptive_forgetting_prep' | 'defer_or_cancel_on_fatigue_or_undo'
  | 'exam_or_goal_shift_replan' | 'chain_post_work_followup' | 'escalate_ambiguous_deep_case';
export type TriageAction =
  | { readonly kind: 'noop' }
  | {
    readonly kind: 'emit_todo'; readonly skill: TriageSkillId; readonly dedupKey: string; readonly goal: string;
    readonly trigger: TriageTodoTemplate['trigger']; readonly workerProfile: TriageTodoTemplate['workerProfile'];
    readonly autonomyTier: TriageTodoTemplate['autonomyTier']; readonly refs: readonly string[];
    readonly sourceFactRev: string; readonly budgetCap: string; readonly chainId: string; readonly hopCount: string;
  }
  | { readonly kind: 'update_or_cancel_todo'; readonly todoId: string; readonly operation: 'update' | 'cancel' | 'defer'; readonly reason: string }
  | { readonly kind: 'escalate_to_user'; readonly tier: 3 | 4; readonly reason: string; readonly refs: readonly string[] };
export type TriageResponse = {
  readonly matchedSkill: TriageSkillId | null;
  readonly reasonBrief: string;
  readonly actions: readonly TriageAction[];
  readonly memoTable: readonly { readonly key: string; readonly value: string; readonly expiresAt: string }[];
  readonly nextRecheckHint: string | null;
};

export class TriageResponseError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(issues.join('; '));
    this.name = 'TriageResponseError';
    this.issues = issues;
  }
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const FORBIDDEN_EXPR = /[{}]|\b(select|insert|update|delete|where|jsonb|sql|expression|eval|function)\b/i;
const PROFILES = new Set(['heavy_tutor_prep', 'deep_analyst', 'question_author', 'deterministic_compute']);
const TIERS = new Set([1, 2, 3, 4]);
const OPS = new Set(['update', 'cancel', 'defer']);
const TEMPLATE_FIELDS: readonly [string, keyof TriageTodoTemplate][] = [
  ['dedup_key', 'dedupKey'], ['goal', 'goal'], ['worker_profile', 'workerProfile'],
  ['autonomy_tier', 'autonomyTier'], ['source_fact_rev', 'sourceFactRev'],
  ['budget_cap', 'budgetCap'], ['chain_id', 'chainId'], ['hop_count', 'hopCount'],
];

function requireObj(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TriageResponseError([`${label} must be an object`]);
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string, issues: string[]): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) issues.push(`${label} has unexpected fields`);
}

function textField(value: unknown, label: string, issues: string[], max = 240): string | null {
  if (typeof value !== 'string' || !value.trim().length || value.length > max) {
    issues.push(`${label} must be a non-empty string up to ${max} chars`);
    return null;
  }
  if (FORBIDDEN_EXPR.test(value)) issues.push(`${label} looks like an expression`);
  return value;
}

function stringArray(value: unknown, label: string, issues: string[]): readonly string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.length)) {
    issues.push(`${label} must be an array of non-empty strings`);
    return [];
  }
  return value as readonly string[];
}

function allowedId(value: string, allowed: TriageAllowedIds): boolean {
  return allowed.facts.has(value) || allowed.events.has(value) || allowed.todos.has(value) || allowed.inventory.has(value)
    || allowed.forecasts.has(value) || allowed.work.has(value) || allowed.memos.has(value) || allowed.signals.has(value);
}

type TriageTemplates = ReadonlyMap<TriageSkillId, { readonly todoTemplate: TriageTodoTemplate }>;

function parseAction(value: unknown, index: number, allowed: TriageAllowedIds, templates: TriageTemplates): TriageAction {
  const issues: string[] = [];
  const label = `actions[${index}]`;
  const action = requireObj(value, label);
  if (action.kind === 'noop') {
    exactKeys(action, ['kind'], label, issues);
    if (issues.length) throw new TriageResponseError(issues);
    return { kind: 'noop' };
  }
  if (action.kind === 'emit_todo') {
    exactKeys(action, ['kind', 'skill', 'dedup_key', 'goal', 'trigger', 'worker_profile', 'autonomy_tier', 'refs', 'source_fact_rev', 'budget_cap', 'chain_id', 'hop_count'], label, issues);
    const skill = action.skill as TriageSkillId;
    const card = typeof skill === 'string' ? templates.get(skill) : undefined;
    if (!card) issues.push(`${label}.skill is not a known card`);
    textField(action.goal, `${label}.goal`, issues);
    if (!isJson(action.trigger)) issues.push(`${label}.trigger must be JSON`);
    if (typeof action.worker_profile !== 'string' || !PROFILES.has(action.worker_profile)) issues.push(`${label}.worker_profile is invalid`);
    if (typeof action.autonomy_tier !== 'number' || !TIERS.has(action.autonomy_tier)) issues.push(`${label}.autonomy_tier must be 1-4`);
    for (const k of ['source_fact_rev', 'budget_cap', 'chain_id', 'hop_count'] as const) {
      if (typeof action[k] !== 'string' || !action[k].length) issues.push(`${label}.${k} must be a string`);
    }
    if (card) {
      const tpl = card.todoTemplate;
      for (const [wire, prop] of TEMPLATE_FIELDS) {
        if (action[wire] !== tpl[prop]) issues.push(`emit_todo.${wire} must come from matched card template`);
      }
      if (JSON.stringify(action.trigger) !== JSON.stringify(tpl.trigger)) issues.push('emit_todo.trigger must come from matched card template');
      const refs = stringArray(action.refs, 'emit_todo.refs', issues);
      if (refs.length > tpl.refs.length) issues.push('emit_todo.refs exceeds template slot count');
      for (const [i, slot] of tpl.refs.entries()) {
        if (refs[i] !== slot) issues.push(`emit_todo.refs[${i}] must be template slot ${slot}`);
      }
    }
    if (issues.length) throw new TriageResponseError(issues);
    return {
      kind: 'emit_todo', skill, dedupKey: action.dedup_key as string, goal: action.goal as string,
      trigger: action.trigger as TriageTodoTemplate['trigger'], workerProfile: action.worker_profile as TriageTodoTemplate['workerProfile'],
      autonomyTier: action.autonomy_tier as TriageTier, refs: action.refs as readonly string[],
      sourceFactRev: action.source_fact_rev as string, budgetCap: action.budget_cap as string,
      chainId: action.chain_id as string, hopCount: action.hop_count as string,
    };
  }
  if (action.kind === 'update_or_cancel_todo') {
    exactKeys(action, ['kind', 'todo_id', 'operation', 'reason'], label, issues);
    if (!isUlidToken(action.todo_id)) issues.push(`${label}.todo_id must be a ULID`);
    else if (!allowed.todos.has(action.todo_id)) issues.push(`${label}.todo_id is outside snapshot`);
    if (typeof action.operation !== 'string' || !OPS.has(action.operation)) issues.push(`${label}.operation is invalid`);
    textField(action.reason, `${label}.reason`, issues);
    if (issues.length) throw new TriageResponseError(issues);
    return { kind: 'update_or_cancel_todo', todoId: action.todo_id as string, operation: action.operation as 'update' | 'cancel' | 'defer', reason: action.reason as string };
  }
  if (action.kind === 'escalate_to_user') {
    exactKeys(action, ['kind', 'tier', 'reason', 'refs'], label, issues);
    if (action.tier !== 3 && action.tier !== 4) issues.push(`${label}.tier must be 3 or 4`);
    textField(action.reason, `${label}.reason`, issues);
    const refs = stringArray(action.refs, `${label}.refs`, issues);
    for (const ref of refs) {
      if (!isUlidToken(ref) && !/^[a-z][a-z0-9_.:-]{0,119}$/i.test(ref)) issues.push(`${label}.refs contains invalid ref ${ref}`);
      else if (!allowedId(ref, allowed)) issues.push(`${label}.refs contains ref outside snapshot: ${ref}`);
    }
    if (issues.length) throw new TriageResponseError(issues);
    return { kind: 'escalate_to_user', tier: action.tier as 3 | 4, reason: action.reason as string, refs };
  }
  throw new TriageResponseError([`${label}.kind is invalid`]);
}

export function parseTriageResponse(raw: string, allowed: TriageAllowedIds, templates: TriageTemplates): TriageResponse {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new TriageResponseError(['response must be a single JSON object']); }
  const issues: string[] = [];
  const res = requireObj(value, 'response');
  exactKeys(res, ['matched_skill', 'reason_brief', 'actions', 'memo_table', 'next_recheck_hint'], 'response', issues);
  const matched = res.matched_skill === null ? null : res.matched_skill;
  if (matched !== null && (typeof matched !== 'string' || !templates.has(matched as TriageSkillId))) {
    issues.push('matched_skill must be null or a known card id');
  }
  const reason = textField(res.reason_brief, 'reason_brief', issues, 400);
  if (!Array.isArray(res.actions) || res.actions.length > 4) issues.push('actions must be an array with at most 4 items');
  const actions = Array.isArray(res.actions) ? res.actions.map((a, i) => parseAction(a, i, allowed, templates)) : [];
  if (!Array.isArray(res.memo_table) || res.memo_table.length > 5) issues.push('memo_table must be an array with at most 5 items');
  const memoTable = Array.isArray(res.memo_table)
    ? res.memo_table.map((memo, i) => {
      const lbl = `memo_table[${i}]`;
      const rec = requireObj(memo, lbl);
      const mi: string[] = [];
      exactKeys(rec, ['key', 'value', 'expires_at'], lbl, mi);
      const key = textField(rec.key, `${lbl}.key`, mi, 80);
      const val = textField(rec.value, `${lbl}.value`, mi, 160);
      const exp = textField(rec.expires_at, `${lbl}.expires_at`, mi, 80);
      if (exp && !ISO_TIME.test(exp)) mi.push(`${lbl}.expires_at must be ISO time`);
      if (mi.length) throw new TriageResponseError(mi);
      return { key: key!, value: val!, expiresAt: exp! };
    })
    : [];
  const hint = res.next_recheck_hint === null ? null : textField(res.next_recheck_hint, 'next_recheck_hint', issues);
  if (matched !== null && actions.some(a => a.kind === 'emit_todo' && a.skill !== matched)) {
    issues.push('matched_skill must match every emit_todo skill');
  }
  if (issues.length) throw new TriageResponseError(issues);
  return { matchedSkill: matched as TriageResponse['matchedSkill'], reasonBrief: reason!, actions, memoTable, nextRecheckHint: hint };
}
