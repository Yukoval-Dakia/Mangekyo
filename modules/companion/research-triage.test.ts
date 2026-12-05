import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { noop, parseTriageResponse, response, TriageResponseError } from './research-triage-policy.ts';
import { loadTriageFixtures, scoreTriageFixture, scoreTriageFixtures } from './research-triage-fixtures.ts';
import { parseTriageSnapshot } from './research-triage-snapshot.ts';
import { detectTensionFork, formatTensionContrast, MAX_TENSION_CONTRAST_CHARS } from './tension-contrast.ts';

const fixtureUrl = new URL('./research-triage-fixtures.json', import.meta.url);
const validResponse = response(noop);
const firstTodo = '01K7TRJAGE0000000000000001';
const secondTodo = '01K7TRJAGE0000000000000002';
const todo = (id: string, goal: string) => ({ todo_id: id, dedup_key: 'todo:' + goal, status: 'pending', trigger: 'immediate', source_fact_rev: '1', autonomy_tier: 1, worker_profile: 'deterministic_compute', goal });
const snapshotWithTodos = (todos: Record<string, ReturnType<typeof todo>> = { [firstTodo]: todo(firstTodo, 'one') }) => ({
  facts: {}, events: {}, todos, inventory: {}, forecasts: {}, work: {}, memos: {}, signals: {},
  chain: { id: 'chain', hop_count: '0', budget_remaining: '1' }, budget: { remaining: '1', unit: 'usd' },
});

describe('single-companion tension contrast', () => {
  it('formats <=180-char dual-perspective contrast delivered by one companion', () => {
    expect(detectTensionFork('这题有没有巧解还是走通法？')).toBe('general_vs_clever');
    expect(detectTensionFork('快考试来不及了，先止损还是补基础？')).toBe('principle_vs_stoploss');
    for (const fork of ['general_vs_clever', 'principle_vs_stoploss'] as const) {
      const block = formatTensionContrast({ fork, topic: '受力分析' });
      expect(block.singleCompanion).toBe(true);
      expect(block.charLength).toBeLessThanOrEqual(MAX_TENSION_CONTRAST_CHARS);
      expect(block.text).toContain('双视角对照');
    }
  });
});

describe('research triage response validation', () => {
  it('accepts a strict noop with a real kernel initial access_epoch of 0', () => {
    const id = '01K7TRJAGE0000000000000009';
    const snapshot = parseTriageSnapshot({
      ...snapshotWithTodos(),
      facts: { [id]: { id, rev: 1, fact_type: 'activity.studyGoal', access_epoch: '0', purpose: 'storage', retracted_rev: 0, data: { text: 'initial' } } },
    });
    expect(Object.keys(snapshot.facts)).toEqual([id]);
    expect(parseTriageResponse(JSON.stringify(validResponse), snapshot).actions).toEqual([{ kind: 'noop' }]);
  });
  it('rejects IDs outside the snapshot and expression-like fields', () => {
    const snapshot = parseTriageSnapshot(snapshotWithTodos());
    for (const action of [
      { kind: 'update_or_cancel_todo', todo_id: '01K7TRJAGE00000000000000FF', operation: 'cancel', reason: 'x' },
      { kind: 'noop', expression: 'facts.current_rev = 2' },
    ]) expect(() => parseTriageResponse(JSON.stringify({ ...validResponse, actions: [action] }), snapshot)).toThrow(TriageResponseError);
  });
  it('scores a correct first action plus an extra wrong action as false positive', () => {
    const snapshot = snapshotWithTodos({ [firstTodo]: todo(firstTodo, 'one'), [secondTodo]: todo(secondTodo, 'two') });
    const result = scoreTriageFixture({
      id: 'extra-wrong-action', wakeSource: 'undo retract', snapshot,
      response: { ...validResponse, matched_skill: 'defer_or_cancel_on_fatigue_or_undo',
        actions: [firstTodo, secondTodo].map(todo_id => ({ kind: 'update_or_cancel_todo', todo_id, operation: 'cancel', reason: 'cancel' })) },
      expected: { kind: 'cancel', todoId: firstTodo },
    });
    expect(result).toMatchObject({ ok: false, classification: 'withdrawal_false_positive' });
  });
});

describe('research triage fixtures', () => {
  it('loads 20-30 scenarios and reports the bundled simulated eval', async () => {
    const fixtures = loadTriageFixtures(JSON.parse(await readFile(fixtureUrl, 'utf8')));
    const summary = scoreTriageFixtures(fixtures);
    expect(summary).toMatchObject({ total: fixtures.length, invalid: 2, falsePositives: 1, missed: 1, withdrawalHits: 3, withdrawalExpected: 4 });
    expect(summary.falsePositiveRate).toBeCloseTo(1 / 28);
    expect(summary.missedRate).toBeCloseTo(1 / 28);
    expect(summary.withdrawalHitRate).toBeCloseTo(3 / 4);
  });
});
