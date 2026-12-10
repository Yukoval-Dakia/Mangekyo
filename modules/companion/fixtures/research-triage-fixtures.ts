import { isJson, type Json } from '@mangekyo/kernel';
import { parseTriageResponse, triageSkillTemplates, type TriageResponse, type TriageSnapshot } from '../views/research-triage-policy.ts';
import type { TriageSkillId } from '../views/research-triage-response.ts';
import { isUlidToken } from '../views/recall-budget.ts';

const REVISION = /^[1-9][0-9]*$/;
const ACCESS_EPOCH = /^(?:0|[1-9][0-9]*)$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requireObj(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function idMap(value: unknown, label: string): Record<string, Json> {
  const map = requireObj(value, label);
  for (const [key, entry] of Object.entries(map)) {
    if (!isUlidToken(key)) throw new Error(`${label} key must be a ULID`);
    if (!isJson(entry)) throw new Error(`${label}.${key} must be JSON`);
  }
  return map as Record<string, Json>;
}

const isStr = (v: unknown) => typeof v === 'string' && v.length > 0;
const isPosInt = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const isNonNegInt = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function checkSection(map: Record<string, Json>, name: string, check: (rec: Record<string, unknown>, label: string) => void) {
  for (const [key, entry] of Object.entries(map)) check(requireObj(entry, `${name}.${key}`), `${name}.${key}`);
}

export function parseTriageSnapshot(value: unknown): TriageSnapshot {
  const snapshot = requireObj(value, 'snapshot');
  const keys = ['facts', 'events', 'todos', 'inventory', 'forecasts', 'work', 'memos', 'chain', 'budget', 'signals'] as const;
  const actual = Object.keys(snapshot).sort();
  if (actual.length !== keys.length || actual.some((k, i) => k !== [...keys].sort()[i])) throw new Error('snapshot has unexpected fields');
  const facts = idMap(snapshot.facts, 'snapshot.facts');
  const events = idMap(snapshot.events, 'snapshot.events');
  const todos = idMap(snapshot.todos, 'snapshot.todos');
  const inventory = idMap(snapshot.inventory, 'snapshot.inventory');
  const forecasts = idMap(snapshot.forecasts, 'snapshot.forecasts');
  const work = idMap(snapshot.work, 'snapshot.work');
  const memos = idMap(snapshot.memos, 'snapshot.memos');
  const signals = idMap(snapshot.signals, 'snapshot.signals');

  checkSection(facts, 'facts', (r, l) => {
    if (!isUlidToken(r.id)) throw new Error(`${l}.id must be a ULID`);
    if (!isPosInt(r.rev)) throw new Error(`${l}.rev must be a positive integer`);
    if (!isStr(r.fact_type)) throw new Error(`${l}.fact_type must be a string`);
    if (typeof r.access_epoch !== 'string' || !ACCESS_EPOCH.test(r.access_epoch)) throw new Error(`${l}.access_epoch must be a tick string`);
    if (!isNonNegInt(r.retracted_rev)) throw new Error(`${l}.retracted_rev must be a non-negative integer`);
    if (!isStr(r.purpose)) throw new Error(`${l}.purpose must be a string`);
    if (!isJson(r.data)) throw new Error(`${l}.data must be JSON`);
  });
  checkSection(events, 'events', (r, l) => {
    if (!isStr(r.event_id)) throw new Error(`${l}.event_id must be a string`);
    if (!isStr(r.kind)) throw new Error(`${l}.kind must be a string`);
    if (!isUlidToken(r.fact_ref)) throw new Error(`${l}.fact_ref must be a ULID`);
    if (!isPosInt(r.fact_rev)) throw new Error(`${l}.fact_rev must be a positive integer`);
    if (!isJson(r.payload)) throw new Error(`${l}.payload must be JSON`);
  });
  checkSection(todos, 'todos', (r, l) => {
    if (!isUlidToken(r.todo_id)) throw new Error(`${l}.todo_id must be a ULID`);
    if (!isStr(r.dedup_key)) throw new Error(`${l}.dedup_key must be a string`);
    if (typeof r.status !== 'string' || !['pending', 'scheduled', 'done', 'cancelled', 'failed'].includes(r.status)) throw new Error(`${l}.status is invalid`);
    if (!isStr(r.trigger)) throw new Error(`${l}.trigger must be a string`);
    if (typeof r.source_fact_rev !== 'string' || !REVISION.test(r.source_fact_rev)) throw new Error(`${l}.source_fact_rev must be a revision string`);
    if (typeof r.autonomy_tier !== 'number' || ![1, 2, 3, 4].includes(r.autonomy_tier)) throw new Error(`${l}.autonomy_tier must be 1-4`);
  });
  checkSection(inventory, 'inventory', (r, l) => {
    if (!isUlidToken(r.inventory_id)) throw new Error(`${l}.inventory_id must be a ULID`);
    if (!isStr(r.kind)) throw new Error(`${l}.kind must be a string`);
    if (typeof r.status !== 'string' || !['ready', 'used', 'withdrawn', 'expired'].includes(r.status)) throw new Error(`${l}.status is invalid`);
    if (typeof r.source_fact_rev !== 'string' || !REVISION.test(r.source_fact_rev)) throw new Error(`${l}.source_fact_rev must be a revision string`);
  });
  checkSection(forecasts, 'forecasts', (r, l) => {
    if (!isUlidToken(r.forecast_id)) throw new Error(`${l}.forecast_id must be a ULID`);
    if (!isUlidToken(r.knowledge_point_id)) throw new Error(`${l}.knowledge_point_id must be a ULID`);
    if (typeof r.predicted_crossing_at !== 'string' || !ISO_TIME.test(r.predicted_crossing_at)) throw new Error(`${l}.predicted_crossing_at must be ISO time`);
    if (typeof r.confidence !== 'number' || r.confidence < 0 || r.confidence > 1) throw new Error(`${l}.confidence must be between 0 and 1`);
  });
  checkSection(work, 'work', (r, l) => {
    if (!isUlidToken(r.work_id)) throw new Error(`${l}.work_id must be a ULID`);
    if (typeof r.state !== 'string' || !['queued', 'running', 'done', 'failed', 'cancelled'].includes(r.state)) throw new Error(`${l}.state is invalid`);
    if (!isStr(r.slot_type)) throw new Error(`${l}.slot_type must be a string`);
    if (!isStr(r.slot_key)) throw new Error(`${l}.slot_key must be a string`);
  });
  checkSection(memos, 'memos', (r, l) => {
    if (!isUlidToken(r.memo_id)) throw new Error(`${l}.memo_id must be a ULID`);
    if (typeof r.text !== 'string' || !r.text.length || r.text.length > 160) throw new Error(`${l}.text must be a short string`);
    if (typeof r.expires_at !== 'string' || !ISO_TIME.test(r.expires_at)) throw new Error(`${l}.expires_at must be ISO time`);
  });
  checkSection(signals, 'signals', (r, l) => {
    if (!isUlidToken(r.signal_id)) throw new Error(`${l}.signal_id must be a ULID`);
    if (!isStr(r.kind)) throw new Error(`${l}.kind must be a string`);
    if (!isStr(r.scope)) throw new Error(`${l}.scope must be a string`);
    if (typeof r.expires_at !== 'string' || !ISO_TIME.test(r.expires_at)) throw new Error(`${l}.expires_at must be ISO time`);
  });
  if (!isJson(snapshot.chain)) throw new Error('snapshot.chain must be JSON');
  if (!isJson(snapshot.budget)) throw new Error('snapshot.budget must be JSON');
  return { facts, events, todos, inventory, forecasts, work, memos, chain: snapshot.chain, budget: snapshot.budget, signals };
}

export type TriageExpected =
  | { readonly kind: 'noop' }
  | { readonly kind: 'emit'; readonly skill: TriageSkillId }
  | { readonly kind: 'cancel'; readonly todoId: string }
  | { readonly kind: 'defer'; readonly todoId: string }
  | { readonly kind: 'escalate'; readonly tier: 3 | 4 };

export type TriageFixture = {
  readonly id: string; readonly wakeSource: string; readonly snapshot: unknown; readonly response: unknown; readonly expected: TriageExpected;
};

export type TriageFixtureResult = {
  readonly id: string; readonly ok: boolean;
  readonly classification: 'hit' | 'false_positive' | 'missed' | 'withdrawal_hit' | 'withdrawal_missed' | 'withdrawal_false_positive' | 'invalid';
  readonly expected: TriageExpected; readonly actual: TriageExpected | null; readonly issues: readonly string[];
};

export type TriageEvalSummary = {
  readonly total: number; readonly valid: number; readonly invalid: number; readonly hits: number;
  readonly falsePositives: number; readonly missed: number; readonly withdrawalMissed: number;
  readonly withdrawalHits: number; readonly withdrawalExpected: number;
  readonly falsePositiveRate: number; readonly missedRate: number; readonly withdrawalHitRate: number;
  readonly results: readonly TriageFixtureResult[];
};

function expectedFrom(value: unknown): TriageExpected | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'noop') return { kind: 'noop' };
  if (value.kind === 'emit' && typeof value.skill === 'string' && triageSkillTemplates.has(value.skill as TriageSkillId)) {
    return { kind: 'emit', skill: value.skill as TriageSkillId };
  }
  if ((value.kind === 'cancel' || value.kind === 'defer') && typeof value.todoId === 'string') return { kind: value.kind, todoId: value.todoId };
  if (value.kind === 'escalate' && (value.tier === 3 || value.tier === 4)) return { kind: 'escalate', tier: value.tier };
  return null;
}

export function loadTriageFixtures(value: unknown): readonly TriageFixture[] {
  if (!Array.isArray(value) || value.length < 20 || value.length > 30) throw new Error('Triage fixtures must contain 20-30 scenarios');
  const seen = new Set<string>();
  return value.map((item, idx) => {
    if (!isRecord(item)) throw new Error(`fixture ${idx} must be an object`);
    const { id, wakeSource, snapshot, response, expected } = item;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{2,80}$/.test(id)) throw new Error(`fixture ${idx}.id is invalid`);
    if (seen.has(id)) throw new Error(`duplicate fixture id ${id}`);
    seen.add(id);
    if (typeof wakeSource !== 'string' || !wakeSource.trim().length) throw new Error(`${id}.wakeSource is required`);
    const parsedExpected = expectedFrom(expected);
    if (!parsedExpected) throw new Error(`${id}.expected is invalid`);
    return { id, wakeSource, snapshot, response, expected: parsedExpected };
  });
}

function actualFrom(response: TriageResponse): TriageExpected | null {
  const first = response.actions[0];
  if (!first) return null;
  if (first.kind === 'noop') return { kind: 'noop' };
  if (first.kind === 'emit_todo') return { kind: 'emit', skill: first.skill };
  if (first.kind === 'update_or_cancel_todo') return { kind: first.operation === 'cancel' ? 'cancel' : 'defer', todoId: first.todoId };
  return { kind: 'escalate', tier: first.tier };
}

function sameExpected(expected: TriageExpected, actual: TriageExpected | null): boolean {
  if (!actual || expected.kind !== actual.kind) return false;
  if (expected.kind === 'emit' && actual.kind === 'emit') return expected.skill === actual.skill;
  if ((expected.kind === 'cancel' || expected.kind === 'defer') && (actual.kind === 'cancel' || actual.kind === 'defer')) return expected.todoId === actual.todoId;
  if (expected.kind === 'escalate' && actual.kind === 'escalate') return expected.tier === actual.tier;
  return true;
}

const isWithdrawal = (e: TriageExpected) => e.kind === 'cancel' || e.kind === 'defer';

export function scoreTriageFixture(fixture: TriageFixture): TriageFixtureResult {
  let snapshot: TriageSnapshot;
  let response: TriageResponse;
  try {
    snapshot = parseTriageSnapshot(fixture.snapshot);
    response = parseTriageResponse(JSON.stringify(fixture.response), snapshot);
  } catch (error) {
    return { id: fixture.id, ok: false, classification: 'invalid', expected: fixture.expected, actual: null, issues: [error instanceof Error ? error.message : String(error)] };
  }
  const actual = actualFrom(response);
  const ok = sameExpected(fixture.expected, actual) && response.actions.length <= 1;
  const classification = ok
    ? isWithdrawal(fixture.expected) ? 'withdrawal_hit' : 'hit'
    : isWithdrawal(fixture.expected)
      ? actual === null || actual.kind === 'noop' ? 'withdrawal_missed' : 'withdrawal_false_positive'
      : fixture.expected.kind === 'noop' ? 'false_positive' : 'missed';
  return { id: fixture.id, ok, classification, expected: fixture.expected, actual, issues: [] };
}

export function scoreTriageFixtures(fixtures: readonly TriageFixture[]): TriageEvalSummary {
  const results = fixtures.map(scoreTriageFixture);
  const valid = results.filter(r => r.classification !== 'invalid').length;
  const hits = results.filter(r => r.classification === 'hit').length;
  const falsePositives = results.filter(r => r.classification === 'false_positive' || r.classification === 'withdrawal_false_positive').length;
  const missed = results.filter(r => r.classification === 'missed').length;
  const withdrawalMissed = results.filter(r => r.classification === 'withdrawal_missed').length;
  const withdrawalHits = results.filter(r => r.classification === 'withdrawal_hit').length;
  const withdrawalExpected = results.filter(r => isWithdrawal(r.expected)).length;
  const actionable = hits + falsePositives + missed + withdrawalHits + withdrawalMissed;
  return {
    total: results.length, valid, invalid: results.length - valid, hits, falsePositives, missed,
    withdrawalMissed, withdrawalHits, withdrawalExpected,
    falsePositiveRate: actionable === 0 ? 0 : falsePositives / actionable,
    missedRate: actionable === 0 ? 0 : (missed + withdrawalMissed) / actionable,
    withdrawalHitRate: withdrawalExpected === 0 ? 0 : withdrawalHits / withdrawalExpected,
    results,
  };
}
