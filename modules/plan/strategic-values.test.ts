import { expect, it } from 'vitest';
import decision from './facts/alignment-decision.ts';
import campaign from './facts/campaign-arc.ts';
import posture from './facts/subject-posture.ts';
import triage from './facts/triage-policy.ts';
import rule from './facts/rule.ts';
import { extractStrategicStateFromFacts } from './views/strategic-alignment.ts';

it('历史单日例外归一为休息日，其他日节律仍各自生效', () => {
  const date = '2026-12-11';
  expect(rule.schema.parse({ kind: 'exception', date })).toEqual({ kind: 'rest', date });
  for (const kind of ['roam', 'standard_rhythm', 'rest']) expect(rule.schema.parse({ kind, date })).toEqual({ kind, date });
});

it('战略事实校验内容，兼容撤销后的未设置状态', () => {
  const declarations = [decision, campaign, posture, triage];
  for (const { schema } of declarations) {
    expect(schema.parse({})).toEqual({});
    expect(() => schema.parse({ unrelated: true })).toThrow();
  }
  const exam = { ref: '期末', date: '2026-12-30' };
  expect(campaign.schema.parse({ exams: [{ ...exam, extra: 1 }], extra: 1 })).toEqual({ exams: [exam] });
  expect(() => campaign.schema.parse({ exams: [{ ref: '期末', date: '2026-02-30' }] })).toThrow();
  expect(() => posture.schema.parse({ subjects: [{ subjectId: '数学', posture: 'unknown' }] })).toThrow();
  expect(() => triage.schema.parse({ entries: [null], maxFocusFronts: 3 })).toThrow();
  const rows = declarations.map(({ type }) => ({ id: type, type, data: {} }));
  expect(extractStrategicStateFromFacts(rows, [])).toMatchObject({ subjects: [], exams: [], dismissedInflectionIds: [] });
});
