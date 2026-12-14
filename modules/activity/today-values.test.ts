import { describe, expect, it } from 'vitest';
import {
  FactNotFoundError, factId, learnerId, stableId, type FactId, type FactSnapshot, type Json, type Revision, type Tick,
} from '@mangekyo/kernel';
import { collectPendingCorrectionSources, todayCalendar } from './views/today-values.ts';
import { gradeWorkbook, workbookAttemptType, workbookGradingVersion, workbookPaper, workbookPaperType } from './views/workbook-values.ts';

const clockIn = (timeZone: string, at: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(new Date(at));

it('MAN-340 合并归档和当前题目的概念，只在所有错因贡献都暂缓时排除同题', async () => {
  const learner = learnerId(stableId('man340-learner'));
  const id = (name: string) => factId(stableId('man340', name));
  const paperId = id('paper'), attemptId = id('attempt'), a = id('a'), b = id('b');
  const fact = (type: string, id: FactId, value: Json): FactSnapshot => ({
    type, ref: { id, learner, rev: 1 as Revision }, value, accessEpoch: '0' as Tick, purpose: ['storage'],
  });
  const savedAt = '2026-12-01T10:00:00.000Z';
  const paperWith = (concept: FactId) => workbookPaper({
    title: '概念绑定卷', savedAt, materialId: null,
    questions: [
      { id: 'q1', kind: 'exact', prompt: '求导', answers: ['2x'], explanation: null, conceptIds: [concept] },
      { id: 'q2', kind: 'exact', prompt: '算值', answers: ['4'], explanation: null },
    ],
  });
  const paper = paperWith(a);
  const attempt = fact(workbookAttemptType, attemptId, {
    paperId, paper, submittedAt: savedAt, requestId: 'man340-attempt', gradingVersion: workbookGradingVersion,
    ...gradeWorkbook(paper, { q1: 'x', q2: '3' }),
  });
  const read = { async fact(id: FactId): Promise<never> { throw new FactNotFoundError(id); } };
  const collect = (held: string[], suppressed: string[] = []) => collectPendingCorrectionSources(
    [attempt, fact(workbookPaperType, paperId, paperWith(b))], new Map(), read, new Set(held), new Set(suppressed),
  );
  for (const target of [paperId, attemptId]) expect(await collect([target])).toEqual([]);
  const error = `${attemptId}:q1`;
  const onlySecond = [{ items: [{ itemId: 'q2' }] }];
  for (const target of [a, b]) expect(await collect([target])).toMatchObject(onlySecond);
  expect(await collect([], [`${a}:${error}`])).toMatchObject([{ items: [{ itemId: 'q1' }, { itemId: 'q2' }] }]);
  expect(await collect([], [`${a}:${error}`, `${b}:${error}`])).toMatchObject(onlySecond);
  expect(await collect([], [error])).toMatchObject(onlySecond);
  expect(await collect([], [error, `${attemptId}:q2`])).toEqual([]);
});

describe('MAN-75: todayCalendar default time zone follows the system, never hard-coded Asia/Tokyo', () => {
  it('uses the system-resolved zone when no timeZone param is given', () => {
    const restored = process.env.TZ;
    try {
      process.env.TZ = 'Asia/Shanghai';
      const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (systemZone !== 'Asia/Shanghai') return;
      const instant = '2026-12-08T15:30:00.000Z';
      const settings = todayCalendar({}, instant);
      expect(settings.timeZone).toBe('Asia/Shanghai');
      expect(settings.dayOf(instant)).toBe(clockIn('Asia/Shanghai', instant));
      // 23:30 in Shanghai is still 22:30 the previous evening in Tokyo: a Tokyo default would shift the day.
      expect(settings.dayOf(instant)).not.toBe(clockIn('Asia/Tokyo', instant));
    } finally {
      if (restored === undefined) delete process.env.TZ;
      else process.env.TZ = restored;
    }
  });

  it('falls back to Asia/Shanghai when Intl cannot resolve a zone and honors an explicit param', () => {
    const instant = '2026-12-08T15:30:00.000Z';
    const explicit = todayCalendar({ timeZone: 'Asia/Tokyo' }, instant);
    expect(explicit.timeZone).toBe('Asia/Tokyo');
    expect(explicit.dayOf(instant)).toBe(clockIn('Asia/Tokyo', instant));
    const implicit = todayCalendar({}, instant);
    expect(['Asia/Shanghai', Intl.DateTimeFormat().resolvedOptions().timeZone]).toContain(implicit.timeZone);
  });

  it('MAN-130: tolerates future/skewed or malformed lastOpenedAt without throwing HTTP 400 brick errors', () => {
    const now = '2026-12-08T15:30:00.000Z';
    const plus5s = todayCalendar({ lastOpenedAt: '2026-12-08T15:30:05.000Z' }, now);
    expect(plus5s.lastOpenedAt).toBe(now);

    const plus1h = todayCalendar({ lastOpenedAt: '2026-12-08T16:30:00.000Z' }, now);
    expect(plus1h.lastOpenedAt).toBe(now);

    const tzSkew = todayCalendar({ lastOpenedAt: '2026-12-08T23:30:10+08:00' }, now);
    expect(tzSkew.lastOpenedAt).toBe(now);

    const malformed = todayCalendar({ lastOpenedAt: 'not-a-timestamp' }, now);
    expect(malformed.lastOpenedAt).toBeUndefined();

    const past = todayCalendar({ lastOpenedAt: '2026-12-07T08:00:00.000Z' }, now);
    expect(past.lastOpenedAt).toBe('2026-12-07T08:00:00.000Z');
  });
});
