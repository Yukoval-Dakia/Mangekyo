import { expect, it } from 'vitest';
import { advanceVocabSchedule, type MemorizeOutcome, type MemorizeTaskMode, type VocabScheduleState } from './memorize-schedule.ts';

const now = '2026-01-01T10:00:00.000Z';
const base = { key: 'mitigate', lang: 'en' as const, day: '2026-01-01' };
const signal = (outcome: MemorizeOutcome, taskMode: MemorizeTaskMode, extra = {}) =>
  ({ outcome, hintUsed: false, latencyMs: 1200, taskMode, sourceOrigin: 'imported' as const, ...extra });
const at = (level: VocabScheduleState['level'], dueDay: string, updatedAt = '2025-12-30T10:00:00.000Z', lastOutcome: MemorizeOutcome = 'correct'): VocabScheduleState =>
  ({ key: 'mitigate', lang: 'en', level, dueDay, lastOutcome, updatedAt, encounters: 1 });

it('排程转移表：归零、降级、升级、同日幂等', () => {
  for (const outcome of ['incorrect', 'revealed'] as const) {
    expect(advanceVocabSchedule(at(3, '2026-01-20'), base, signal(outcome, 'cloze'), now)).toMatchObject({ level: 0, dueDay: '2026-01-02', encounters: 2 });
  }
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'recognize'), now)).toMatchObject({ level: 2, dueDay: '2026-01-06', encounters: 1 });
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'recognize', { hintUsed: true }), now)).toMatchObject({ level: 1, dueDay: '2026-01-03' });
  expect(advanceVocabSchedule(at(4, '2026-02-01'), base, signal('correct', 'recognize', { latencyMs: 9000 }), now)).toMatchObject({ level: 1, dueDay: '2026-01-03' });
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'cloze'), now)).toMatchObject({ level: 3, dueDay: '2026-01-15' });
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'transfer'), now)).toMatchObject({ level: 4, dueDay: '2026-01-31' });
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'shadow'), now)).toMatchObject({ level: 2, dueDay: '2026-01-06' });
  const due = advanceVocabSchedule(at(3, '2026-01-20', '2025-12-15T10:00:00.000Z'), { ...base, day: '2026-01-01' }, signal('correct', 'recognize'), now);
  expect(due).toMatchObject({ level: 4, dueDay: '2026-01-31' });
  const once = advanceVocabSchedule(undefined, base, signal('correct', 'recognize'), now);
  const twice = advanceVocabSchedule(once, base, signal('correct', 'transfer'), '2026-01-01T11:00:00.000Z');
  expect(twice).toMatchObject({ level: 4, dueDay: once.dueDay, encounters: 2 });
  const tripped = advanceVocabSchedule(twice, base, signal('incorrect', 'recognize'), '2026-01-01T12:00:00.000Z');
  expect(tripped).toMatchObject({ level: 0, dueDay: '2026-01-02' });
  const recovered = advanceVocabSchedule(tripped, base, signal('correct', 'cloze'), '2026-01-01T13:00:00.000Z');
  expect(recovered).toMatchObject({ level: 3, dueDay: '2026-01-15' });
  const keep = advanceVocabSchedule(at(4, '2026-02-10', '2025-12-20T10:00:00.000Z'), base, signal('correct', 'recognize'), now);
  expect(keep.dueDay >= '2026-01-31').toBe(true);
});
