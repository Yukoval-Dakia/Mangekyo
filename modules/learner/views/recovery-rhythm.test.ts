import { describe, expect, it } from 'vitest';
import {
  projectRecoveryFootnotes, projectRecoveryRhythms, recoveryRhythmCaption, type RecoveryObservation,
} from './recovery-rhythm.ts';

const now = '2026-12-13T10:00:00Z';
const daytime = { localHour: 10 };
const dates = ['2026-11-18T10:00:00Z', '2026-11-22T10:00:00Z', '2026-12-06T10:00:00Z'];
const disallowed = /[%％]|排名|连续|打卡|落后/u;

function observations(
  outcomes: readonly RecoveryObservation['outcome'][], conceptId = 'c1',
): RecoveryObservation[] {
  return outcomes.map((outcome, index) => ({
    conceptId, submission: { id: `${conceptId}-${index}`, rev: 1 }, itemId: 'item',
    occurredAt: dates[index]!, outcome, exposure: { kind: 'independent' },
  }));
}

describe('遗忘与复现节律', () => {
  it.each([
    ['两次都正确', observations(['correct', 'correct'])],
    ['只有跌落与复现', observations(['incorrect', 'correct'])],
    ['没有跌落', observations(['correct', 'correct', 'correct'])],
    ['中间无作答结果', observations(['correct', 'unknown', 'correct'])],
    ['中间有提示', observations(['correct', 'incorrect', 'correct']).map((row, i) =>
      i === 1 ? { ...row, exposure: { kind: 'exposed' as const } } : row)],
    ['复现有协助', observations(['correct', 'incorrect', 'correct']).map((row, i) =>
      i === 2 ? { ...row, exposure: { kind: 'exposed' as const } } : row)],
    ['无有效时间戳', observations(['correct', 'incorrect', 'correct']).map((row, i) =>
      i === 1 ? { ...row, occurredAt: '' } : row)],
    ['同一时刻得出正误', observations(['correct', 'incorrect', 'correct']).map((row, i) =>
      i === 1 ? { ...row, occurredAt: dates[0]! } : row)],
    ['复现在查询时间之后', observations(['correct', 'incorrect', 'correct']).map((row, i) =>
      i === 2 ? { ...row, occurredAt: '2026-12-14T10:00:00Z' } : row)],
  ] as const)('%s没有节律刻度与注脚', (_, attempts) => {
    const rhythms = projectRecoveryRhythms(attempts, [], now, daytime);
    expect(rhythms.size).toBe(0);
    expect(projectRecoveryFootnotes([{ id: 'a', conceptIds: ['c1'] }], rhythms, now)).toEqual({});
  });

  it.each([
    ['incorrect', '忘了'],
    ['partial', '卡住过'],
  ] as const)('按 %s 选用真实跌落文案', (kind, words) => {
    const attempts = observations(['correct', kind, 'correct']);
    const rhythms = projectRecoveryRhythms([...attempts].reverse(), [], now, daytime);
    const rhythm = rhythms.get('c1')!;
    expect(rhythm.pair).toEqual({
      fellAt: dates[1], recoveredAt: dates[2], gapDays: 14, fellKind: kind,
      fellOrdinal: 2, recoveredOrdinal: 3, attemptOrdinals: [1, 2, 3],
    });
    const caption = recoveryRhythmCaption(rhythm.pair);
    const footnote = projectRecoveryFootnotes([{ id: 'a', conceptIds: ['c1'] }], rhythms, now).a!;
    expect(caption).toContain('隔 14 天');
    expect(caption).toContain('第 3 次自己想起来了');
    expect(footnote).toContain('3 周前');
    expect(footnote).toContain('一周前自己想起来了');
    for (const text of [caption, footnote]) {
      expect(text).toContain(words);
      expect(text).not.toMatch(disallowed);
      if (kind === 'partial') expect(text).not.toContain('忘了');
    }
  });

  it.each([
    { localHour: 10, carePaused: true },
    { localHour: 21.5 },
    { localHour: 10, hoursToExam: 48 },
  ])('安全回退静默 %j', guard => {
    const rhythms = projectRecoveryRhythms(observations(['correct', 'incorrect', 'correct']), [], now, guard);
    expect(rhythms.size).toBe(0);
    expect(projectRecoveryFootnotes([{ id: 'a', conceptIds: ['c1'] }], rhythms, now)).toEqual({});
  });

  it('复用原位反驳的定向和默认匹配规则', () => {
    const attempts = observations(['correct', 'partial', 'correct']);
    const base = { conceptId: 'c1', declaredAt: now };
    for (const data of [
      { ...base, kind: 'execution_slip' as const },
      { ...base, kind: 'lucky_guess' as const, targetSubmissionId: 'c1-2#item' },
      { ...base, kind: 'lucky_guess' as const, targetSubmissionId: 'c1-1#item' },
    ]) {
      expect(projectRecoveryRhythms(attempts, [{ id: 'r1', rev: 1, data }], now, daytime).size).toBe(0);
    }
  });

  it('概念取最近一组，始终保留对应作答节点，今天按安排顺序最多两卡', () => {
    const attempts = ['c1', 'c2', 'c3'].flatMap(id => observations(['correct', 'incorrect', 'correct'], id));
    for (let day = 7; day <= 12; day++) {
      attempts.push({
        ...attempts[0]!, submission: { id: `repeat-${day}`, rev: 1 },
        occurredAt: `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`, outcome: day === 7 ? 'partial' : 'correct',
      });
    }
    const rhythms = projectRecoveryRhythms(attempts, [], now, daytime);
    expect(rhythms.get('c1')).toMatchObject({
      pair: { fellKind: 'partial', attemptOrdinals: [3, 4, 5] },
      attempts: [3, 4, 5, 6, 7, 8, 9].map(ordinal => ({ ordinal })),
    });
    const reviews = ['c3', 'c3', 'c1', 'c2'].map((id, i) => ({ id: `review-${i}`, conceptIds: [id] }));
    expect(Object.keys(projectRecoveryFootnotes(reviews, rhythms, now))).toEqual(['review-0', 'review-2']);
  });

  it('截断窗口内不把窗口索引表述为累计作答次数', () => {
    const rhythms = projectRecoveryRhythms(observations(['correct', 'incorrect', 'correct']), [], now, daytime, {
      windowTruncated: true,
    });
    const pair = rhythms.get('c1')!.pair;
    expect(pair.windowTruncated).toBe(true);
    const caption = recoveryRhythmCaption(pair);
    expect(caption).toBe('· 隔 14 天 · 这期间你忘了它一次 → 之后自己想起来了');
    expect(caption).not.toContain('第 3 次');
  });
});
