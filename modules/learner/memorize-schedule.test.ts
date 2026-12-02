import { expect, it } from 'vitest';
import vocabScheduleFact from './facts/vocab-schedule.ts';
import {
  advanceVocabSchedule, anchorFactor, applyImplicitFireReview, dualTrackRetention,
  type MemorizeOutcome, type MemorizeTaskMode, type VocabScheduleState,
} from './memorize-schedule.ts';

const now = '2026-01-01T10:00:00.000Z';
const base = { key: 'mitigate', lang: 'en' as const, day: '2026-01-01' };
const signal = (outcome: MemorizeOutcome, taskMode: MemorizeTaskMode, extra = {}) =>
  ({ outcome, hintUsed: false, latencyMs: 1200, taskMode, sourceOrigin: 'imported' as const, ...extra });
const at = (level: VocabScheduleState['level'], dueDay: string, updatedAt = '2025-12-30T10:00:00.000Z', lastOutcome: MemorizeOutcome = 'correct'): VocabScheduleState =>
  ({ key: 'mitigate', lang: 'en', level, dueDay, lastOutcome, updatedAt, encounters: 1 });

it('首次 S0(y) 区分、同日短期巩固与旧事实向后兼容', () => {
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'recognize'), now)).toMatchObject({ level: 2, dueDay: '2026-01-06', stabilityDays: 5, lapseStreak: 0 });
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'recognize', { hintUsed: true }), now)).toMatchObject({ level: 1, dueDay: '2026-01-03', stabilityDays: 2 });
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'cloze'), now)).toMatchObject({ level: 3, dueDay: '2026-01-15', stabilityDays: 14 });
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'transfer'), now)).toMatchObject({ level: 4, dueDay: '2026-01-31', stabilityDays: 30 });
  expect(advanceVocabSchedule(undefined, base, signal('correct', 'shadow'), now)).toMatchObject({ level: 2, dueDay: '2026-01-06' });
  expect(advanceVocabSchedule(at(4, '2026-02-01'), base, signal('correct', 'recognize', { latencyMs: 9000 }), now)).toMatchObject({ level: 1, dueDay: '2026-01-03' });
  const once = advanceVocabSchedule(undefined, base, signal('correct', 'recognize'), now);
  const twice = advanceVocabSchedule(once, base, signal('correct', 'transfer'), '2026-01-01T11:00:00.000Z');
  expect(twice.dueDay).toBe(once.dueDay);
  expect(twice.shortStabilityDays!).toBeGreaterThan(once.shortStabilityDays!);
  expect(vocabScheduleFact.schema.parse(at(2, '2026-01-06'))).toEqual(at(2, '2026-01-06'));
  expect(vocabScheduleFact.schema.parse(twice)).toEqual(twice);
});

it('FSRS-6 正交锚定衰减、跨日饱和增长、非线性遗忘跌落与 lapseStreak 累进', () => {
  expect(anchorFactor(0.45)).toBeCloseTo(Math.pow(0.9, -1 / 0.45) - 1, 10);
  expect(dualTrackRetention(14, 14)).toBeCloseTo(0.9, 6);
  expect(dualTrackRetention(30, 14)).toBeLessThan(dualTrackRetention(14, 14));
  const lowS = advanceVocabSchedule({ ...at(2, '2026-01-06', '2026-01-01T10:00:00.000Z'), stabilityDays: 5, difficulty: 0.45 }, { ...base, day: '2026-01-06' }, signal('correct', 'cloze'), '2026-01-06T10:00:00.000Z');
  const highS = advanceVocabSchedule({ ...at(4, '2026-04-11', '2026-01-01T10:00:00.000Z'), stabilityDays: 100, difficulty: 0.45 }, { ...base, day: '2026-04-11' }, signal('correct', 'cloze'), '2026-04-11T10:00:00.000Z');
  expect(lowS.stabilityDays! / 5).toBeGreaterThan(highS.stabilityDays! / 100);
  const strongLapse = advanceVocabSchedule({ ...at(4, '2026-01-31', '2026-01-01T10:00:00.000Z'), stabilityDays: 30, difficulty: 0.35 }, { ...base, day: '2026-01-31' }, signal('incorrect', 'cloze'), '2026-01-31T10:00:00.000Z');
  const weakLapse = advanceVocabSchedule({ ...at(1, '2026-01-03', '2026-01-01T10:00:00.000Z'), stabilityDays: 2, difficulty: 0.65 }, { ...base, day: '2026-01-03' }, signal('incorrect', 'recognize'), '2026-01-03T10:00:00.000Z');
  expect(strongLapse).toMatchObject({ level: 0, dueDay: '2026-02-01', lapseStreak: 1 });
  expect(strongLapse.stabilityDays!).toBeGreaterThan(1.5);
  expect(strongLapse.stabilityDays!).toBeLessThan(30);
  expect(strongLapse.stabilityDays!).toBeGreaterThan(weakLapse.stabilityDays!);
  const secondLapse = advanceVocabSchedule(strongLapse, { ...base, day: '2026-02-01' }, signal('revealed', 'recognize'), '2026-02-01T10:00:00.000Z');
  expect(secondLapse.lapseStreak).toBe(2);
  expect(advanceVocabSchedule(secondLapse, { ...base, day: '2026-02-02' }, signal('correct', 'cloze'), '2026-02-02T10:00:00.000Z').lapseStreak).toBe(0);
});

it('applyImplicitFireReview 按早到折扣压缩背诵间隔且不污染直接作答计数', () => {
  const start = advanceVocabSchedule(undefined, base, signal('correct', 'recognize'), now);
  expect(applyImplicitFireReview(start, { credit: 0.8, day: '2026-01-01', now })).toBe(start);
  const mid = applyImplicitFireReview(start, { credit: 0.8, day: '2026-01-04', now: '2026-01-04T10:00:00.000Z' });
  const onDue = applyImplicitFireReview(start, { credit: 0.8, day: '2026-01-06', now: '2026-01-06T10:00:00.000Z' });
  expect(mid.encounters).toBe(start.encounters);
  expect(mid.stabilityDays!).toBeGreaterThan(start.stabilityDays!);
  expect(onDue.stabilityDays!).toBeGreaterThan(mid.stabilityDays!);
  expect(mid.dueDay > start.dueDay).toBe(true);
  expect(onDue.dueDay > mid.dueDay).toBe(true);
  expect(mid).toMatchObject({ lastImplicitFireAt: '2026-01-04T10:00:00.000Z', implicitFireCount: 1 });
  expect(applyImplicitFireReview(mid, { credit: 0.8, day: '2026-01-04', now: '2026-01-04T10:00:00.000Z' })).toBe(mid);
  const lapsed = advanceVocabSchedule(start, { ...base, day: '2026-01-06' }, signal('incorrect', 'recognize'), '2026-01-06T10:00:00.000Z');
  expect(applyImplicitFireReview(lapsed, { credit: 0.9, day: '2026-01-07', now: '2026-01-07T10:00:00.000Z' })).toBe(lapsed);
});
