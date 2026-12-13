import { expect, it } from 'vitest';
import { resolveCampaignArc } from './campaign-arc.ts';
import ruleFact from '../facts/rule.ts';

it('战略阶段按本地日择近，同日取首场，考后恢复优先于远期整合', () => {
  const input = {
    now: '2026-12-10T16:00:00Z', timeZone: 'Asia/Tokyo',
    exams: [
      { ref: 'major', date: '2027-01-03' },
      { ref: 'previous', date: '2026-12-09T15:00:00Z' },
      { ref: 'also-previous', date: '2026-12-10' },
      { ref: 'next', date: '2026-12-30', major: false },
      { ref: 'also-next', date: '2026-12-30', major: false },
    ],
  };
  expect(resolveCampaignArc(input)).toMatchObject({
    phase: 'reset', source: 'deadline', activeExamRef: 'previous', activeExamDate: '2026-12-10',
    daysToExam: 19, daysSinceExam: 1, daysToMajorExam: 23,
  });
  expect(resolveCampaignArc({ ...input, manualOverride: 'steady' })).toMatchObject({
    phase: 'sync', source: 'manual', activeExamRef: 'next',
  });
});

it('考试权重先校验全部字段，再检查主题范围、重复和总额', () => {
  const exam = { kind: 'exam', date: '2026-12-10', scope: ['甲', '甲', '乙'] };
  const first = { topic: '甲', weight: 60 };
  const parse = (topic: string, weight: number) => ruleFact.schema.parse({ ...exam, weights: [first, { topic, weight }] });
  expect(parse('乙', 40)).toEqual({ ...exam, weights: [first, { topic: '乙', weight: 40 }] });
  expect(() => parse('甲', 0)).toThrow('范围、权重不一致。');
  expect(() => parse('乙', 41)).toThrow('范围、权重不一致。');
  expect(() => parse('丙', 0)).toThrow('范围、权重不一致。');
  expect(() => ruleFact.schema.parse({ ...exam, scope: [], weights: [first, { topic: '乙', weight: -1 }] })).toThrow('数值超出范围。');
});
